import { v4 as uuidv4 } from "uuid";
import { convertUsage } from "./usage";

export function mapModel(model: string): string {
  return model;
}

// temperature パラメータを受け付けないモデル。ここが唯一の定義箇所。
// Opus 5 系は temperature を送ると Anthropic が 400
// "`temperature` is deprecated for this model." を返す（実測: claude-opus-5）。
// dated variant (claude-opus-5-YYYYMMDD 等) も同じ family なので前方一致で判定する。
// Sonnet 5.5 と Fable 5.2 も非デフォルトの temperature / top_p / top_k で 400 を返す（公式 docs）。
// Opus 5.6 / Sonnet 5.6 は既定値でも 400 を返す（公式 migration guide）。Sonnet 5 系は
// 5.5 以降すべて対象なので、5.5 より後の版も前方一致で拾う。
// haiku と Sonnet 5.5 より前の sonnet では temperature は有効なので対象にしない。
const TEMPERATURE_UNSUPPORTED_PREFIXES = [
  "claude-opus-5",
  "claude-sonnet-5-5",
  "claude-sonnet-5-6",
  "claude-fable-5",
];

export function modelSupportsTemperature(model: string): boolean {
  return !TEMPERATURE_UNSUPPORTED_PREFIXES.some((p) => model.startsWith(p));
}

export function resolveTemperature(
  model: string,
  temperature: number | undefined
): number | undefined {
  if (temperature === undefined) return undefined;
  if (!modelSupportsTemperature(model)) {
    return undefined;
  }
  return temperature;
}

interface OpenAIMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface AnthropicMessage {
  role: "user" | "assistant";
  content: string;
}

export interface OpenAIChatRequest {
  reasoning_effort?: string;
  model: string;
  messages: OpenAIMessage[];
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  stream?: boolean;
}

// Keep /v1/models and the exact IDs eligible for high in sync.
export const CLAUDE_THINKING: ReadonlyMap<string, "adaptive" | "budgeted"> = new Map([
  ["claude-haiku-4-5", "budgeted"],
  ["claude-sonnet-4-5", "budgeted"],
  ["claude-sonnet-4-6", "adaptive"],
  ["claude-opus-4-5", "budgeted"],
  ["claude-opus-4-6", "adaptive"],
  ["claude-opus-5-5", "adaptive"],
  ["claude-sonnet-5-5", "adaptive"],
  ["claude-opus-5-6", "adaptive"],
  ["claude-sonnet-5-6", "adaptive"],
  ["claude-fable-5-2", "adaptive"],
]);

// Pi's high budget shares the total token ceiling with the answer.
export const HIGH_BUDGET = 16384;
const DEFAULT_MAX_TOKENS = 4096;

export function generationOptions(req: OpenAIChatRequest) {
  const mode = req.reasoning_effort === "high" && CLAUDE_THINKING.get(req.model);
  const max_tokens = resolveMaxTokens(req, mode === "budgeted" ? HIGH_BUDGET + DEFAULT_MAX_TOKENS : DEFAULT_MAX_TOKENS);
  if (mode === "budgeted") {
    return {
      max_tokens,
      thinking: { type: "enabled", budget_tokens: HIGH_BUDGET },
    } as const;
  }
  if (mode === "adaptive") {
    return { max_tokens, thinking: { type: "adaptive" }, output_config: { effort: "high" } } as const;
  }
  const temperature = resolveTemperature(req.model, req.temperature);
  return temperature === undefined ? { max_tokens } : { max_tokens, temperature };
}

export interface AnthropicRequest {
  model: string;
  system?: Array<{type: string; text: string}>;
  messages: AnthropicMessage[];
  max_tokens: number;
  temperature?: number;
  stream?: boolean;
}

// Honor the legacy field when both are supplied, preserving existing callers.
// Pi sends max_completion_tokens for OpenAI-compatible models by default.
export function resolveMaxTokens(req: Pick<OpenAIChatRequest, "max_tokens" | "max_completion_tokens">, fallback = DEFAULT_MAX_TOKENS): number {
  return req.max_tokens ?? req.max_completion_tokens ?? fallback;
}

export function convertRequest(req: OpenAIChatRequest, apiKey?: string): AnthropicRequest {
  const systemMessages = req.messages.filter((m) => m.role === "system");
  const nonSystemMessages = req.messages.filter((m) => m.role !== "system");

  const result: AnthropicRequest = {
    model: mapModel(req.model),
    ...generationOptions(req),
    messages: nonSystemMessages.map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    })),
  };

  const systemBlocks: Array<{type: string; text: string}> = [];
  if (apiKey && apiKey.includes("sk-ant-oat")) {
    systemBlocks.push({type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude."});
  }
  for (const m of systemMessages) {
    systemBlocks.push({type: "text", text: m.content});
  }
  if (systemBlocks.length > 0) {
    result.system = systemBlocks;
  }

  if (req.stream !== undefined) {
    result.stream = req.stream;
  }

  return result;
}

export function convertResponse(
  anthropicResponse: any,
  requestedModel: string
) {
  const textContent = (anthropicResponse.content ?? [])
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("");

  return {
    // 1. まずAnthropicレスポンス全フィールドをスプレッド
    ...anthropicResponse,
    // 2. OpenAI互換フィールドで上書き
    id: `chatcmpl-${uuidv4()}`,
    anthropic_id: anthropicResponse.id,
    anthropic_model: anthropicResponse.model,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: textContent,
        },
        logprobs: null,
        finish_reason: mapStopReason(anthropicResponse.stop_reason),
        stop_sequence: anthropicResponse.stop_sequence ?? null,
      },
    ],
    usage: convertUsage(anthropicResponse.usage),
  };
}

function mapStopReason(
  stopReason: string | null
): "stop" | "length" | "content_filter" | null {
  switch (stopReason) {
    case "end_turn":
      return "stop";
    case "max_tokens":
      return "length";
    case "stop_sequence":
      return "stop";
    default:
      return "stop";
  }
}
