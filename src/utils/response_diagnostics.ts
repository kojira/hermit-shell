import type { Response } from "express";

const reasons = new Set([
  "end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal",
  "model_context_window_exceeded", "stop", "length", "tool_calls", "content_filter", "function_call",
]);

function reason(value: unknown) {
  if (value == null) return null;
  return typeof value === "string" && reasons.has(value) ? value : "unknown";
}

function safeModel(value: unknown) {
  return typeof value === "string" && /^(?:bonsai(?:-8b)?|claude-(?:haiku|sonnet|opus|fable)-\d(?:-\d)?(?:-\d{8})?)$/.test(value)
    ? value : "unknown";
}

function length(text: unknown) {
  return typeof text === "string" ? text.length : 0;
}

function history(messages: any[]) {
  let priorMixedAssistant = false;
  let userAfterToolResults = false;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const content = msg.content;
      if (length(content) || (Array.isArray(content) && content.some(p => p?.type === "text" && length(p.text)))) {
        priorMixedAssistant = true;
      }
    }
    if (msg?.role === "user" && messages[i - 1]?.role === "tool") userAfterToolResults = true;
  }
  return { priorMixedAssistant, userAfterToolResults };
}

/** One record per downstream response, never per upstream attempt. Lengths are JS string lengths. */
export function responseDiagnostics(res: Response, body: any) {
  const fields = {
    event: "chat_response", model: safeModel(body?.model), stream: Boolean(body?.stream), pool: false,
    ...history(Array.isArray(body?.messages) ? body.messages : []),
    upstreamTextLength: 0, upstreamToolCount: 0, convertedTextLength: 0, convertedToolCount: 0,
    stopReason: null as string | null, finishReason: null as string | null, outputTokens: null as number | null,
    failed: false,
  };
  function log() {
    res.off("finish", log);
    res.off("close", log);
    const outcome = !res.writableFinished ? "disconnected" : fields.failed || res.statusCode >= 400 ? "error" : "completed";
    console.info(JSON.stringify({ timestamp: new Date().toISOString(), ...fields, outcome }));
  }
  res.once("finish", log);
  res.once("close", log);

  function tokens(value: unknown) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) fields.outputTokens = value;
  }
  function block(part: any) {
    if (part?.type === "text") fields.upstreamTextLength += length(part.text);
    if (part?.type === "tool_use") fields.upstreamToolCount++;
  }
  function upstream(event: Record<string, any>) {
    switch (event.type) {
      case "message_start":
        if (Array.isArray(event.message?.content)) event.message.content.forEach(block);
        fields.stopReason = reason(event.message?.stop_reason);
        tokens(event.message?.usage?.output_tokens);
        break;
      case "content_block_start": block(event.content_block); break;
      case "content_block_delta":
        if (event.delta?.type === "text_delta") fields.upstreamTextLength += length(event.delta.text);
        break;
      case "message_delta":
        fields.stopReason = reason(event.delta?.stop_reason) ?? fields.stopReason;
        tokens(event.usage?.output_tokens);
    }
  }
  function converted(choice: any) {
    const message = choice?.message ?? choice?.delta;
    fields.convertedTextLength += length(message?.content);
    if (Array.isArray(message?.tool_calls)) {
      // Bonsai may split a single call over multiple deltas.
      fields.convertedToolCount += message.tool_calls.filter((call: any) => choice.message || call?.id).length;
    }
    fields.finishReason = reason(choice?.finish_reason) ?? fields.finishReason;
  }
  function passthrough(data: any) {
    if (data?.error) fields.failed = true;
    converted(data?.choices?.[0]);
    tokens(data?.usage?.completion_tokens);
    fields.upstreamTextLength = fields.convertedTextLength;
    fields.upstreamToolCount = fields.convertedToolCount;
    fields.stopReason = fields.finishReason;
  }
  return { fields, upstream, converted, passthrough };
}

export type Diagnostics = ReturnType<typeof responseDiagnostics>;

/** Observe OpenAI SSE without changing the forwarded bytes or buffering unbounded lines. */
export function observeBonsai(diagnostics: Diagnostics) {
  let pending = "";
  let skipping = false;
  return (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    for (const line of lines) {
      if (!skipping && line.startsWith("data:")) {
        try { diagnostics.passthrough(JSON.parse(line.slice(5))); } catch { /* [DONE] or non-JSON */ }
      }
      skipping = false;
    }
    if (pending.length > 65536) skipping = true;
    if (skipping) pending = "";
  };
}
