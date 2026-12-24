import { Diagnostics, observeBonsai, responseDiagnostics } from "../utils/response_diagnostics";
import { Request, Response } from "express";
import { AccountError, getAccountStore } from "../utils/accounts";
import { getAccountRouter, PoolUnavailableError } from "../utils/account_router";
import { createAnthropicClient, resolveAuth } from "../utils/auth";
import {
  CLAUDE_THINKING,
  HIGH_BUDGET,
  generationOptions,
  convertRequest,
  convertResponse,
  OpenAIChatRequest,
} from "../utils/convert";
import {
  initSSE,
  createStreamChunk,
  createInitialChunk,
  createFinalChunk,
  createUsageChunk,
  sendDone,
  createStreamContext,
  StreamContext,
} from "../utils/stream";
import { accumulateMessage } from "../utils/message_accumulator";
import {
  fetchWithoutRateLimitRetries,
  isRateLimitError,
  rateLimitErrorBody,
  rateLimitRetryAfter,
} from "../utils/rate_limit";
import {
  openaiToolsToAnthropic,
  openaiMessagesToAnthropic,
  extractSystemBlocks,
  convertResponseWithTools,
  OpenAITool,
  OpenAIMessage,
} from "../utils/tool_convert";
import { isCodexModel } from "../utils/codex_convert";
import { handleCodexChatCompletions } from "./codex_chat";

// --- Bonsai routing helpers ---

function isBonsaiModel(model: string): boolean {
  return model === "bonsai" || model === "bonsai-8b";
}

function getBonsaiUrl(): string {
  return process.env.BONSAI_URL || "http://localhost:8081";
}

async function handleBonsaiNonStreaming(
  req: Request,
  res: Response,
  diagnostics: Diagnostics
): Promise<void> {
  const url = `${getBonsaiUrl()}/v1/chat/completions`;
  let response: globalThis.Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...req.body, stream: false }),
    });
  } catch {
    res.status(503).json({
      error: {
        message: "Bonsai server is unavailable",
        type: "api_error",
        param: null,
        code: null,
      },
    });
    return;
  }
  const data = await response.json();
  if (response.ok) diagnostics.passthrough(data);
  res.status(response.status).json(data);
}

async function handleBonsaiStreaming(
  req: Request,
  res: Response,
  diagnostics: Diagnostics
): Promise<void> {
  const url = `${getBonsaiUrl()}/v1/chat/completions`;
  let response: globalThis.Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...req.body, stream: true }),
    });
  } catch {
    res.status(503).json({
      error: {
        message: "Bonsai server is unavailable",
        type: "api_error",
        param: null,
        code: null,
      },
    });
    return;
  }

  if (!response.ok) {
    const data = await response.json().catch(() => ({ error: { message: "Bonsai error" } }));
    res.status(response.status).json(data);
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const reader = response.body?.getReader();
  if (!reader) {
    res.status(503).json({
      error: {
        message: "Bonsai server returned no body",
        type: "api_error",
        param: null,
        code: null,
      },
    });
    return;
  }

  const { observe, eof } = observeBonsai(diagnostics);
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      res.write(chunk);
      observe(chunk);
    }
    eof();
  } catch {
    diagnostics.fields.failed = true;
  } finally {
    res.end();
  }

  res.on("close", () => {
    reader.cancel();
  });
}

/**
 * リクエスト内に cache_control が 1 つも無いとき、トップレベルの自動キャッシュ指定
 * （最後のキャッシュ可能ブロックに自動配置）を既定付与する（issue #4）。
 *
 * OpenAI 形式には cache_control の概念が無いため、素通し設計（クライアントが明示
 * マーカーを付けてくれば尊重する）だけでは「誰も付けない」状態になり、全リクエストが
 * 無キャッシュでフルプライスになっていた。明示マーカーがあれば従来どおり一切触らない。
 */
function ensureDefaultCacheControl(req: object): void {
  if (JSON.stringify(req).includes('"cache_control"')) {
    return; // クライアントの明示配置を尊重（素通し設計を壊さない）
  }
  (req as Record<string, unknown>).cache_control = { type: "ephemeral" };
}

// --- Claude client ---

let client: ReturnType<typeof createAnthropicClient> | null = null;

function getClient() {
  if (!client) {
    client = createAnthropicClient({ fetch: fetchWithoutRateLimitRetries });
  }
  return client;
}

/**
 * 共有クライアントのキャッシュを破棄する。次の getClient() が現在の env から
 * 作り直すため、設定ページでトークンを差し替えたあとに呼べば再起動なしで全経路
 * （streaming/non-streaming・tools 有無すべて getClient 経由）へ新トークンが効く。
 */
export function resetClient(): void {
  client = null;
}

/**
 * リクエストにtoolsが含まれているかチェックする。
 * tools対応パスと通常パスを分岐するために使用。
 */
function hasTools(body: any): boolean {
  return Array.isArray(body.tools) && body.tools.length > 0;
}

/**
 * tools付きリクエストをAnthropicフォーマットに変換する。
 * convertRequest (変更不可) はtoolsを扱わないため、このパスで補完。
 */
export function buildAnthropicRequestWithTools(
  body: any,
  authToken?: string
): Record<string, unknown> {
  const messages = body.messages as OpenAIMessage[];
  const tools = body.tools as OpenAITool[];

  // auth token: oat tokenの場合はClaudeCode system promptを追加
  const systemBlocks: Array<Record<string, unknown>> = [];
  if (authToken && authToken.includes("sk-ant-oat")) {
    systemBlocks.push({
      type: "text",
      text: "You are Claude Code, Anthropic's official CLI for Claude.",
    });
  }
  systemBlocks.push(...extractSystemBlocks(messages));

  // メッセージ変換（tool role含む）
  const anthropicMessages = openaiMessagesToAnthropic(messages);

  // tools変換
  const anthropicTools = openaiToolsToAnthropic(tools);

  const req: Record<string, unknown> = {
    model: body.model,
    ...generationOptions(body),
    messages: anthropicMessages,
    tools: anthropicTools,
  };

  if (systemBlocks.length > 0) {
    req.system = systemBlocks;
  }
  return req;
}

export async function handleChatCompletions(
  req: Request,
  res: Response
): Promise<void> {
  const bonsai = isBonsaiModel(req.body?.model);
  const diagnostics = responseDiagnostics(res, req.body, bonsai);
  try {
    const body = req.body as OpenAIChatRequest & { tools?: OpenAITool[] };

    if (!body.messages || !Array.isArray(body.messages)) {
      res.status(400).json({
        error: {
          message: "messages is required and must be an array",
          type: "invalid_request_error",
          param: "messages",
          code: null,
        },
      });
      return;
    }

    if (!body.model) {
      res.status(400).json({
        error: {
          message: "model is required",
          type: "invalid_request_error",
          param: "model",
          code: null,
        },
      });
      return;
    }

    // Bonsai モデルの場合はローカルサーバーに転送
    if (bonsai) {
      if (body.stream) {
        await handleBonsaiStreaming(req, res, diagnostics);
      } else {
        await handleBonsaiNonStreaming(req, res, diagnostics);
      }
      return;
    }

    // gpt-* は OpenAI Codex (ChatGPT サブスク) バックエンドへ（bonsai と同じモデル名分岐）
    if (isCodexModel(body.model)) {
      await handleCodexChatCompletions(req, res);
      return;
    }

    if (body.reasoning_effort !== undefined) {
      if (body.reasoning_effort === "high") {
        const mode = CLAUDE_THINKING.get(body.model);
        const limit = body.max_tokens ?? body.max_completion_tokens;
        if (!mode || (mode === "budgeted" && limit !== undefined &&
            (!Number.isSafeInteger(limit) || limit <= HIGH_BUDGET))) {
          res.status(400).json({ error: {
            message: !mode ? "High effort is unsupported for this model" : `High effort requires more than ${HIGH_BUDGET} total tokens`,
            type: "invalid_request_error",
            param: !mode ? "reasoning_effort" : body.max_tokens != null ? "max_tokens" : "max_completion_tokens",
            code: null,
          } });
          return;
        }
        // Clients can detect older fallback endpoints that silently ignore effort.
        res.setHeader("X-Hermit-Reasoning-Effort", "high");
      } else if (CLAUDE_THINKING.has(body.model) && body.reasoning_effort !== "off" && body.reasoning_effort !== "none") {
        res.status(400).json({ error: {
          message: "Expected high, off or none for reasoning_effort",
          type: "invalid_request_error", param: "reasoning_effort", code: null,
        } });
        return;
      }
    }

    const store = getAccountStore();
    const pool = store.isPool();
    diagnostics.fields.pool = pool;
    if (pool) {
      await handlePoolChat(res, diagnostics, body, getAccountRouter(store));
      return;
    }
    const auth = resolveAuth();
    const authToken =
      "apiKey" in auth
        ? auth.apiKey
        : "authToken" in auth
        ? auth.authToken
        : undefined;
    const requestedModel = body.model;

    const includeUsage = (body as any).stream_options?.include_usage === true;

    if (hasTools(body)) {
      // tools付きリクエスト: tool対応パスを使う
      const anthropicReq = buildAnthropicRequestWithTools(body, authToken);
      ensureDefaultCacheControl(anthropicReq);
      if (body.stream) {
        await handleStreamingWithTools(res, diagnostics, anthropicReq, requestedModel, includeUsage);
      } else {
        await handleNonStreamingWithTools(res, diagnostics, anthropicReq, requestedModel);
      }
    } else {
      // 通常パス: 既存のconvertRequestを使う
      const anthropicReq = convertRequest(body, authToken);
      ensureDefaultCacheControl(anthropicReq);
      if (body.stream) {
        await handleStreaming(res, diagnostics, anthropicReq, requestedModel, includeUsage);
      } else {
        await handleNonStreaming(res, diagnostics, anthropicReq, requestedModel);
      }
    }
  } catch (error: any) {
    if (!res.headersSent) res.removeHeader("X-Hermit-Reasoning-Effort");
    if (error instanceof AccountError) {
      res.status(error.status).json({ error: { message: error.code, code: error.code, type: "api_error" } });
      return;
    }
    diagnostics.fields.failed = true;

    if (sendRateLimitResponse(res, error)) return;
    const status = error.status || error.statusCode || 500;
    const message = error.message || "Internal server error";

    res.status(status).json({
      error: {
        message,
        type: "api_error",
        param: null,
        code: null,
      },
    });
  }
}

function sendRateLimitResponse(res: Response, error: unknown): boolean {
  if (!isRateLimitError(error)) return false;
  if (res.headersSent) {
    res.write(`data: ${JSON.stringify({ error: { ...rateLimitErrorBody(), status: 429 } })}\n\n`);
    sendDone(res);
  } else {
    const retryAfter = rateLimitRetryAfter(error);
    if (retryAfter !== undefined) res.setHeader("Retry-After", retryAfter);
    res.status(429).json({ error: rateLimitErrorBody() });
  }
  return true;
}

/**
 * Anthropic へストリーミングで要求し、生イベントから最終メッセージを組み立てる。
 * SDK の MessageStream は tool 引数を受信中に逐次 parse し、生の制御文字で例外を
 * 出して応答全体を失うため使わない（accumulateMessage はブロック完了時に一度だけ解釈）。
 * 非ストリーミング応答も同じ経路で集約する（SDK 0.80 の10分ガード回避も兼ねる）。
 */
async function streamMessage(
  diagnostics: Diagnostics,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  onText?: (text: string) => void,
  onOpen?: () => void,
  selectedClient = getClient()
): Promise<any> {
  const { stream: _stream, ...rest } = params;
  const events = await selectedClient.messages.create(
    { ...(rest as any), stream: true },
    signal ? { signal } : undefined
  );
  onOpen?.();
  const message = await accumulateMessage(events as any, onText, diagnostics.upstream);
  diagnostics.anthropicEOF();
  // Both JSON responses and final SSE chunks can include raw Anthropic blocks.
  if (params.thinking) {
    message.content = message.content.filter((block: any) =>
      block.type !== "thinking" && block.type !== "redacted_thinking");
  }
  return message;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "APIUserAbortError" || error.name === "AbortError")
  );
}

const refusalError = {
  message: "Claudeが応答を拒否しました。",
  type: "invalid_request_error",
  code: "refusal",
  param: null,
  retryable: false,
};

function sendConverted(res: Response, diagnostics: Diagnostics, message: any, model: string, tools: boolean) {
  // Refusal takes precedence over tool_use blocks, even in a mixed response.
  if (message.stop_reason === "refusal") {
    diagnostics.fields.failed = true;
    const partialText = message.content
      .map((block: any) => block.type === "text" && typeof block.text === "string" ? block.text : "")
      .join("");
    diagnostics.fields.convertedTextLength = partialText.length;
    res.removeHeader("X-Hermit-Reasoning-Effort");
    res.status(400).json({ error: { ...refusalError, partial_text: partialText } });
    return;
  }
  const convert = tools ? convertResponseWithTools : convertResponse;
  const response = convert(message, model);
  diagnostics.converted(response.choices[0]);
  res.json(response);
}

async function handleNonStreaming(
  res: Response,
  diagnostics: Diagnostics,
  anthropicReq: any,
  requestedModel: string
): Promise<void> {
  // 集約中のエラーは呼び出し側の try/catch が 500 として正直に返す（部分応答を返さない）。
  const finalMsg = await streamMessage(diagnostics, anthropicReq);
  sendConverted(res, diagnostics, finalMsg, requestedModel, false);
}

/** tools付き非ストリーミング。tool_use を OpenAI tool_calls 形式に変換して返す。 */
async function handleNonStreamingWithTools(
  res: Response,
  diagnostics: Diagnostics,
  anthropicReq: Record<string, unknown>,
  requestedModel: string
): Promise<void> {
  const finalMsg = await streamMessage(diagnostics, anthropicReq);
  sendConverted(res, diagnostics, finalMsg, requestedModel, true);
}

/**
 * SSE 応答の共通処理。text はリアルタイムで流し、最終メッセージで finish を送る。
 * クライアント切断時は上流を abort し、その abort は正常系として静かに終える（issue #3）。
 */
type MessageExecution = (signal?: AbortSignal, onText?: (text: string) => void, onOpen?: () => void) => Promise<any>;

async function runSseStream(
  res: Response,
  diagnostics: Diagnostics,
  anthropicReq: Record<string, unknown>,
  requestedModel: string,
  includeUsage: boolean,
  writeFinal: (ctx: StreamContext, finalMsg: any) => void,
  execute?: MessageExecution
): Promise<void> {
  const ctx = createStreamContext(requestedModel);
  const openSSE = () => {
    if (res.destroyed || res.writableEnded) return;
    initSSE(res);
    res.write(createInitialChunk(ctx.id, ctx.model, ctx.created));
  };

  const controller = new AbortController();
  res.on("close", () => controller.abort());

  try {
    const finalMsg = await (execute ?? ((signal, onText, onOpen) => streamMessage(diagnostics, anthropicReq, signal, onText, onOpen)))(controller.signal, (text) => {
      if (!res.writableEnded) {
        res.write(createStreamChunk(ctx.id, ctx.model, ctx.created, text));
        if (typeof text === "string") diagnostics.fields.convertedTextLength += text.length;
      }
    }, openSSE);
    // 切断時 SDK の反復は静かに終わり部分メッセージが返るため、書き込まずに終える。
    if (controller.signal.aborted || res.writableEnded) return;
    if (finalMsg.stop_reason === "refusal") {
      // Text deltas have already been delivered; never flush buffered tool calls.
      diagnostics.fields.failed = true;
      res.write(`data: ${JSON.stringify({ error: { ...refusalError, status: 400 } })}\n\n`);
      sendDone(res);
      return;
    }
    writeFinal(ctx, finalMsg);
    if (includeUsage && finalMsg.usage) {
      res.write(createUsageChunk(ctx.id, ctx.model, ctx.created, finalMsg.usage));
    }
    sendDone(res);
  } catch (error: unknown) {
    if (controller.signal.aborted || isAbortError(error)) return;
    diagnostics.fields.failed = true;
    if (!res.headersSent && (execute || anthropicReq.thinking)) {
      sendUpstreamError(res, error);
      return;
    }

    if (res.writableEnded) return;
    if (sendRateLimitResponse(res, error)) return;
    // Keep the existing HTTP200/generic SSE error contract for non-rate-limit failures.
    if (!res.headersSent) openSSE();
    const message = execute ? "Upstream request failed" : error instanceof Error ? error.message : String(error);
    res.write(`data: ${JSON.stringify({ error: { message, type: "api_error" } })}\n\n`);
    sendDone(res);
  }
}

async function handleStreaming(
  res: Response,
  diagnostics: Diagnostics,
  anthropicReq: any,
  requestedModel: string,
  includeUsage: boolean = false,
  execute?: MessageExecution
): Promise<void> {
  await runSseStream(res, diagnostics, anthropicReq, requestedModel, includeUsage, (ctx, finalMsg) => {
    const finishReason = finalMsg.stop_reason === "max_tokens" ? "length" : "stop";
    res.write(createFinalChunk(ctx.id, ctx.model, ctx.created, finishReason, finalMsg));
    diagnostics.fields.finishReason = finishReason;
  }, execute);
}

/**
 * tools付きストリーミング処理。
 * tool_useはストリームで受け取り、最終的にtool_callsとして送信する。
 * (ストリーム中にtool_useは断片化されるため、最終メッセージで一括変換)
 */
async function handleStreamingWithTools(
  res: Response,
  diagnostics: Diagnostics,
  anthropicReq: Record<string, unknown>,
  requestedModel: string,
  includeUsage: boolean = false,
  execute?: MessageExecution
): Promise<void> {
  await runSseStream(res, diagnostics, anthropicReq, requestedModel, includeUsage, (ctx, finalMsg) => {
    const toolCalls = (finalMsg.content ?? []).filter((c: any) => c.type === "tool_use");
    if (toolCalls.length > 0) {
      const toolCallsFormatted = toolCalls.map((tc: any, idx: number) => ({
        index: idx,
        id: tc.id,
        type: "function" as const,
        function: {
          name: tc.name,
          arguments: typeof tc.input === "string" ? tc.input : JSON.stringify(tc.input),
        },
      }));
      const delta = JSON.stringify({
        id: ctx.id,
        object: "chat.completion.chunk",
        created: ctx.created,
        model: ctx.model,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: null, tool_calls: toolCallsFormatted },
            finish_reason: "tool_calls",
          },
        ],
      });
      res.write(`data: ${delta}\n\n`);
      diagnostics.fields.convertedToolCount = toolCallsFormatted.length;
    }
    const finishReason =
      toolCalls.length > 0 || finalMsg.stop_reason === "tool_use"
        ? "tool_calls"
        : finalMsg.stop_reason === "max_tokens"
        ? "length"
        : "stop";
    res.write(createFinalChunk(ctx.id, ctx.model, ctx.created, finishReason, finalMsg));
    diagnostics.fields.finishReason = finishReason;
  }, execute);
}


function sendUpstreamError(res: Response, error: any): void {
  res.removeHeader("X-Hermit-Reasoning-Effort");
  if (error instanceof PoolUnavailableError || error instanceof AccountError) {
    if (error instanceof PoolUnavailableError && error.retryAfter) res.setHeader("Retry-After", error.retryAfter);
    const exhausted = error.code === "all_accounts_exhausted";
    res.status(error.status).json({ error: { message: error.code, type: exhausted ? "rate_limit_error" : "api_error", code: exhausted ? "rate_limit_exceeded" : error.code, reason: error.code, param: null } });
    return;
  }
  if (sendRateLimitResponse(res, error)) return;
  const upstreamStatus = error?.status;
  const timeout = error?.name === "APIConnectionTimeoutError";
  const status = timeout ? 504 : !upstreamStatus || upstreamStatus === 401 || upstreamStatus >= 500 ? 503 : upstreamStatus;
  // A request error (4xx other than auth) is about the request, not the account: pass Anthropic's
  // message through so the client can act on it (e.g. "prompt is too long" triggers compaction).
  const requestError = status >= 400 && status < 500 && upstreamStatus !== 401 && !timeout;
  const upstreamMessage = requestError ? error?.error?.error?.message : undefined;
  res.status(status).json({
    error: {
      message: typeof upstreamMessage === "string" && upstreamMessage ? upstreamMessage : "Upstream request failed",
      type: requestError ? (error?.error?.error?.type ?? "invalid_request_error") : "api_error",
      code: upstreamStatus === 401 ? "credentials_unavailable" : "upstream_error",
      param: null,
    },
  });
}

async function handlePoolChat(res: Response, diagnostics: Diagnostics, body: OpenAIChatRequest & { tools?: OpenAITool[] }, router: ReturnType<typeof getAccountRouter>) {
  const execute: MessageExecution = (signal, onText, onOpen) => router.run(signal, async (client, token, opened) => {
    const params = hasTools(body) ? buildAnthropicRequestWithTools(body, token) : convertRequest(body, token);
    ensureDefaultCacheControl(params);
    return streamMessage(diagnostics, { ...params }, signal, onText, () => { opened(); onOpen?.(); }, client);
  });
  if (body.stream) {
    const handler = hasTools(body) ? handleStreamingWithTools : handleStreaming;
    await handler(res, diagnostics, {}, body.model, (body as any).stream_options?.include_usage === true, execute);
    return;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.on("close", abort);
  try {
    const message = await execute(controller.signal);
    if (!controller.signal.aborted && !res.writableEnded) {
      sendConverted(res, diagnostics, message, body.model, hasTools(body));
    }
  } catch (error) {
    if (!controller.signal.aborted && !res.writableEnded) sendUpstreamError(res, error);
  } finally { res.off("close", abort); }
}
