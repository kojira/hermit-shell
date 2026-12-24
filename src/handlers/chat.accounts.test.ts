import assert from "node:assert/strict";
import test from "node:test";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import app from "../server";

async function listen(server: Server) {
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
function event(data: any) { return `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`; }
const success = event({ type: "message_start", message: { id: "fixture", role: "assistant", model: "claude-fixture", content: [], usage: { input_tokens: 1, output_tokens: 0 } } }) +
  event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
  event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } }) +
  event({ type: "content_block_stop", index: 0 }) +
  event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }) + event({ type: "message_stop" });

test("setup registration, saved variable list and all four real HTTP forwarding paths", async t => {
  const dir = mkdtempSync(join(tmpdir(), "hermit-accounts-"));
  const keys = ["HERMIT_ACCOUNTS_FILE", "HERMIT_AUTH_FILE", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
  const saved = keys.map(k => process.env[k]);
  process.env.HERMIT_ACCOUNTS_FILE = join(dir, "accounts.json");
  process.env.HERMIT_AUTH_FILE = join(dir, "auth");
  delete process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_AUTH_TOKEN = "sk-ant-oat01-original";
  const attempts: { token: string; body: any }[] = [];
  const upstream = createServer((req, res) => {
    let raw = ""; req.on("data", c => raw += c); req.on("end", () => {
      const body = JSON.parse(raw);
      if (body.max_tokens === 1) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ id: "verify", content: [], usage: {} })); return; }
      attempts.push({ token: req.headers.authorization!, body });
      res.setHeader("content-type", "text/event-stream"); res.end(success);
    });
  });
  process.env.ANTHROPIC_BASE_URL = await listen(upstream);
  const downstream = createServer(app);
  const url = await listen(downstream);
  t.after(async () => {
    for (const s of [downstream, upstream]) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
    keys.forEach((k, i) => saved[i] === undefined ? delete process.env[k] : process.env[k] = saved[i]);
    rmSync(dir, { recursive: true, force: true });
  });
  const post = (path: string, body: any) => fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const initial = await fetch(url + "/setup/accounts");
  assert.equal(initial.status, 200, "existing setup must provide account management");
  let view = await initial.json() as any;
  assert.equal(view.mode, "legacy", "account setup must expose legacy mode before explicit activation");
  for (let i = 1; i <= 4; i++) {
    const r = await post("/setup/token", { token: `sk-ant-oat01-fixture-${i}`, name: `Contract ${i}`, expectedRevision: view.revision });
    assert.equal(r.status, 200); view = await (await fetch(url + "/setup/accounts")).json();
    assert.equal(view.accounts.length, i);
  }
  const activate = await post("/setup/accounts", { action: "mode", mode: "pool", expectedRevision: view.revision });
  assert.equal(activate.status, 200);
  for (const stream of [false, true]) for (const tools of [false, true]) {
    const r = await post("/v1/chat/completions", { model: "claude-fixture", messages: [{ role: "user", content: "hello" }], stream,
      ...(tools ? { tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }] } : {}) });
    assert.equal(r.status, 200); assert.match(await r.text(), /hello/);
    assert.equal(attempts[attempts.length - 1].token, "Bearer sk-ant-oat01-fixture-1");
    assert.match(JSON.stringify(attempts[attempts.length - 1].body.system), /Claude Code/);
    assert.deepEqual(attempts[attempts.length - 1].body.cache_control, { type: "ephemeral" });
  }
});

import type { TestContext } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { AccountStore, getAccountStore } from "../utils/accounts";
import { resetClient } from "./chat";
const rejection = { type: "error", error: { type: "rate_limit_error", message: "fixture" } };
const quotaHeaders = { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-representative-claim": "five_hour" };
function reject(res: ServerResponse, headers: Record<string, string> = quotaHeaders, status = 429) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(status === 429 ? rejection : { type: "error", error: { type: "api_error", message: "fixture" } }));
}
async function poolHarness(t: TestContext, respond: (req: IncomingMessage, res: ServerResponse, body: any) => void) {
  const dir = mkdtempSync(join(tmpdir(), "hermit-pool-http-"));
  const keys = ["HERMIT_ACCOUNTS_FILE", "HERMIT_AUTH_FILE", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
  const saved = keys.map(k => process.env[k]);
  process.env.HERMIT_ACCOUNTS_FILE = join(dir, "accounts.json");
  process.env.HERMIT_AUTH_FILE = join(dir, "auth");
  delete process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_AUTH_TOKEN = "sk-ant-oat01-original";
  const attempts: { token: string; body: any }[] = [];
  let verifyStatus = 200;
  let verifyHold: (() => Promise<void>) | undefined;
  const upstream = createServer((req, res) => {
    let raw = ""; req.on("data", c => raw += c); req.on("end", async () => {
      const body = JSON.parse(raw);
      if (body.max_tokens === 1) {
        if (verifyHold) await verifyHold();
        res.writeHead(verifyStatus, { "content-type": "application/json", "x-should-retry": "false" });
        res.end(JSON.stringify(verifyStatus === 200 ? { id: "verify", content: [], usage: {} } : rejection)); return;
      }
      attempts.push({ token: req.headers.authorization!, body }); respond(req, res, body);
    });
  });
  process.env.ANTHROPIC_BASE_URL = await listen(upstream);
  const downstream = createServer(app), url = await listen(downstream);
  resetClient();
  t.after(async () => {
    for (const s of [downstream, upstream]) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
    keys.forEach((k, i) => saved[i] === undefined ? delete process.env[k] : process.env[k] = saved[i]);
    resetClient(); rmSync(dir, { recursive: true, force: true });
  });
  const post = (path: string, body: any, signal?: AbortSignal) => fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  const store = getAccountStore();
  const mutate = (body: any) => post("/setup/accounts", { expectedRevision: store.view().revision, ...body });
  const add = (name: string) => post("/setup/token", { name, token: `sk-ant-oat01-${name}`, expectedRevision: store.view().revision });
  for (const name of ["first", "second"]) assert.equal((await add(name)).status, 200);
  assert.equal((await mutate({ action: "mode", mode: "pool" })).status, 200);
  return { store, url, attempts, post, mutate, add,
    setVerification: (status: number, hold?: () => Promise<void>) => { verifyStatus = status; verifyHold = hold; },
    chat: (stream = false, tools = false, signal?: AbortSignal) => post("/v1/chat/completions", { model: "claude-fixture", messages: [{ role: "user", content: "hello" }], stream,
      ...(tools ? { tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }] } : {}), stream_options: { include_usage: true } }, signal),
  };
}
const ok = (res: ServerResponse) => { res.setHeader("content-type", "text/event-stream"); res.end(success); };

for (const stream of [false, true]) for (const tools of [false, true]) {
  test(`pool quota switches once before open and preserves request: stream=${stream}, tools=${tools}`, async t => {
    const h = await poolHarness(t, (req, res) => req.headers.authorization?.endsWith("first") ? reject(res) : ok(res));
    const read = captureDiagnostics(t);
    const r = await h.chat(stream, tools); assert.equal(r.status, 200); assert.match(await r.text(), /hello/);
    assert.equal(read().outcome, "completed");
    assert.deepEqual(h.attempts.map(a => a.token), ["Bearer sk-ant-oat01-first", "Bearer sk-ant-oat01-second"]);
    assert.deepEqual(h.attempts[0].body, h.attempts[1].body);
    assert.equal(h.store.view().accounts[0].observed.state, "exhausted");
    await (await h.chat(stream, tools)).text();
    assert.equal(read().upstreamTextLength, 5);
    assert.deepEqual(h.attempts.map(a => a.token), ["Bearer sk-ant-oat01-first", "Bearer sk-ant-oat01-second", "Bearer sk-ant-oat01-first", "Bearer sk-ant-oat01-second"]);
  });
}
test("each request retries A then B despite persisted future quota observations", async t => {
  let secondAvailable = false;
  const h = await poolHarness(t, (req, res) => {
    if (secondAvailable && req.headers.authorization?.endsWith("second")) return ok(res);
    reject(res, { ...quotaHeaders, "retry-after": "3600" });
  });
  // Reload a schema-v1 observation written by the old cooldown implementation.
  const persisted = JSON.parse(readFileSync(h.store.filePath, "utf8"));
  for (const account of persisted.accounts) account.observed = {
    state: "exhausted", reason: "weekly", retryAt: Date.now() + 86400000,
    retryBasis: "local_probe", failureCount: 3,
  };
  const file = join(tmpdir(), `hermit-reloaded-${persisted.accounts[0].id}.json`);
  writeFileSync(file, JSON.stringify(persisted));
  t.after(() => rmSync(file, { force: true }));
  process.env.HERMIT_ACCOUNTS_FILE = file;
  const store = getAccountStore();
  const r = await h.chat(true);
  assert.equal(r.status, 429); assert.equal(r.headers.get("retry-after"), "3600");
  const data = await r.json() as any; assert.equal(data.error.reason, "all_accounts_exhausted");
  assert.deepEqual(h.attempts.map(a => a.token), ["Bearer sk-ant-oat01-first", "Bearer sk-ant-oat01-second"]);
  assert.ok(store.view().accounts.every(a => a.observed.retryAt! > Date.now()));
  secondAvailable = true;
  const next = await h.chat();
  assert.equal(next.status, 200); assert.match(await next.text(), /hello/);
  assert.deepEqual(h.attempts.map(a => a.token), [
    "Bearer sk-ant-oat01-first", "Bearer sk-ant-oat01-second",
    "Bearer sk-ant-oat01-first", "Bearer sk-ant-oat01-second",
  ]);
});

for (const [status, headers, expected] of [
  [429, { "retry-after": "2" }, 429], [401, {}, 503], [403, {}, 403], [400, {}, 400], [503, {}, 503],
] as [number, Record<string, string>, number][]) test(`pool pre-open ${status} does not switch/retry`, async t => {
  const h = await poolHarness(t, (_req, res) => reject(res, headers, status));
  const r = await h.chat(true); assert.equal(r.status, expected);
  assert.match(r.headers.get("content-type")!, /application\/json/); await r.text();
  assert.equal(h.attempts.length, 1);
  if (status === 429) { assert.equal(r.headers.get("retry-after"), "2"); assert.notEqual(h.store.view().accounts[0].observed.state, "exhausted"); }
  if (status === 401) {
    assert.equal(h.store.view().accounts[0].observed.state, "reauth");
    await (await h.chat()).text(); assert.equal(h.attempts[1].token, "Bearer sk-ant-oat01-second");
  }
});
for (const stream of [false, true]) test(`pool upstream open is terminal even before output: stream=${stream}`, async t => {
  const h = await poolHarness(t, (_req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(event(rejection)); });
  const r = await h.chat(stream); assert.equal(r.status, stream ? 200 : 429);
  const text = await r.text(); assert.equal(h.attempts.length, 1);
  if (stream) { assert.equal(text.split("data: [DONE]").length - 1, 1); assert.equal(text.split('"error":').length - 1, 1); }
});
test("setup reorder/update/failure/conflict/delete/legacy return affect subsequent forwarding only", async t => {
  const h = await poolHarness(t, (_req, res) => ok(res));
  const [first, second] = h.store.view().accounts;
  assert.equal((await h.mutate({ action: "reorder", ids: [second.id, first.id] })).status, 200);
  await (await h.chat()).text(); assert.equal(h.attempts[0].token, "Bearer sk-ant-oat01-second");
  const target = () => ({ id: second.id, generation: h.store.view().accounts[0].generation, expectedRevision: h.store.view().revision });
  h.setVerification(429);
  const failed = await h.post("/setup/token", { ...target(), token: "sk-ant-oat01-new" });
  assert.equal(failed.status, 429); assert.match(await failed.text(), /現在検証できません/);
  await (await h.chat()).text(); assert.equal(h.attempts[1].token, "Bearer sk-ant-oat01-second");
  h.setVerification(200);
  assert.equal((await h.post("/setup/token", { ...target(), token: "sk-ant-oat01-new" })).status, 200);
  await (await h.chat()).text(); assert.equal(h.attempts[2].token, "Bearer sk-ant-oat01-new");
  assert.equal((await h.add("first")).status, 409);
  let release!: () => void, entered!: () => void;
  const verifying = new Promise<void>(r => entered = r);
  h.setVerification(200, () => { entered(); return new Promise<void>(r => release = r); });
  const pending = h.post("/setup/token", { ...target(), token: "sk-ant-oat01-stale" });
  await verifying;
  assert.equal((await h.mutate({ action: "delete", id: second.id })).status, 200);
  release(); assert.equal((await pending).status, 409);
  await (await h.chat()).text(); assert.equal(h.attempts[3].token, "Bearer sk-ant-oat01-first");
  assert.equal((await h.mutate({ action: "delete", id: first.id })).status, 200);
  const empty = await h.chat(); assert.equal(empty.status, 503); assert.match(await empty.text(), /credentials_unavailable/);
  assert.equal(h.store.view().mode, "pool");
  assert.equal((await h.mutate({ action: "mode", mode: "legacy" })).status, 200);
  await (await h.chat()).text(); assert.equal(h.attempts[4].token, "Bearer sk-ant-oat01-original");
});
for (const stream of [false, true]) test(`pool disconnect aborts pre-open without switching, stream=${stream}`, async t => {
  let entered!: () => void, closed!: () => void;
  const started = new Promise<void>(r => entered = r), ended = new Promise<void>(r => closed = r);
  const h = await poolHarness(t, (_req, res) => { res.on("close", closed); entered(); });
  const controller = new AbortController();
  const read = captureDiagnostics(t);
  const pending = h.chat(stream, false, controller.signal);
  const aborted = assert.rejects(pending, { name: "AbortError" });
  await started; controller.abort(); await aborted;
  await Promise.race([ended, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("upstream not aborted")), 2000); ended.then(() => clearTimeout(timer)); })]);
  assert.equal(read().outcome, "disconnected");
  assert.equal(h.attempts.length, 1);
});
test("pool API key precedence is explicit and prevents activation without changing stored pool", async t => {
  const h = await poolHarness(t, (req, res) => { assert.equal(req.headers["x-api-key"], "fake-api-key"); ok(res); });
  process.env.ANTHROPIC_API_KEY = "fake-api-key";
  const view = await (await fetch(h.url + "/setup/accounts")).json() as any;
  assert.equal(view.effectiveSource, "env-api-key");
  assert.equal((await h.mutate({ action: "mode", mode: "pool" })).status, 409);
  const r = await h.chat(); assert.equal(r.status, 200); await r.text();
  assert.equal(h.store.view().mode, "pool");
});

for (const stream of [false, true]) {
  test(`pool passes an upstream request error message through (prompt too long): stream=${stream}`, async t => {
    const h = await poolHarness(t, (_req, res) => {
      res.writeHead(400, { "content-type": "application/json", "x-should-retry": "false" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 1099120 tokens > 1000000 maximum" } }));
    });
    const r = await h.chat(stream);
    assert.equal(r.status, 400);
    const body = await r.json() as any;
    assert.match(body.error.message, /prompt is too long/);
    assert.equal(body.error.type, "invalid_request_error");
  });
}

function captureDiagnostics(t: TestContext) {
  const lines: string[] = [];
  for (const method of ["info", "error", "log", "warn"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => lines.push(JSON.stringify(args)));
  }
  return () => {
    assert.equal(lines.length, 1);
    const line = lines.pop()!;
    assert.doesNotMatch(line, /SECRET|sk-ant|Bearer|arguments|tool_call_id|fixture/);
    const args = JSON.parse(line);
    assert.equal(args.length, 1);
    assert.doesNotMatch(args[0], /[\r\n]/);
    const record = JSON.parse(args[0]);
    assert.equal(record.event, "chat_response");
    assert.equal(record.failed, record.outcome === "error");
    assert.equal(new Date(record.timestamp).toISOString(), record.timestamp);
    return record;
  };
}

for (const pool of [true, false]) test(`chat response metadata only, pool=${pool}`, async t => {
  let fixture = "";
  const h = await poolHarness(t, (_req, res) => {
    if (!fixture) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "SECRET raw error" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(fixture);
  });
  if (!pool) assert.equal((await h.mutate({ action: "mode", mode: "legacy" })).status, 200);
  const read = captureDiagnostics(t);
  const fn = { name: "SECRET_tool", arguments: '{"key":"SECRET"}' };
  const prior = [
    { role: "assistant", content: "SECRET prior", tool_calls: [{ id: "SECRET_id", type: "function", function: fn }] },
    { role: "tool", tool_call_id: "SECRET_id", content: "SECRET result" },
  ];
  const user = { role: "user", content: "SECRET prompt" };
  for (const stream of [false, true]) {
    for (const scenario of ["empty", "text", "tool", "mixed", "followup", "unconverted"]) {
      const mixed = scenario === "mixed" || scenario === "followup";
      const text = mixed || scenario === "text" ? "SECRET text" : "";
      const tool = mixed || scenario === "tool" || scenario === "unconverted";
      const tools = tool && scenario !== "unconverted";
      const stop = tool ? "tool_use" : text ? "max_tokens" : "SECRET_stop";
      fixture = event({ type: "message_start", message: { content: [], usage: { output_tokens: 0 } } }) +
        (text ? event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
          event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }) +
          event({ type: "content_block_stop", index: 0 }) : "") +
        (tool ? event({ type: "content_block_start", index: text ? 1 : 0, content_block: {
          type: "tool_use", name: fn.name, id: "SECRET_call", input: { key: "SECRET" },
        } }) + event({ type: "content_block_stop", index: text ? 1 : 0 }) : "") +
        event({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: "SECRET" }, usage: { output_tokens: 7 } }) +
        event({ type: "message_stop" });
      const model = text ? "claude-sonnet-4-6" : "claude-opus-5-SECRET\n";
      const response = await h.post("/v1/chat/completions", {
        model, stream, temperature: 0.2,
        messages: [user, ...(mixed ? prior : []), ...(scenario === "followup" ? [user] : [])],
        ...(tools ? { tools: [{ type: "function", function: { name: fn.name, parameters: { type: "object" } } }] } : {}),
      });
      const body = await response.text();
      assert.equal(response.status, 200);
      if (stream) assert.match(body, /\[DONE\]/);
      if (text) assert.match(body, /SECRET text/);
      if (tools) assert.match(body, /SECRET_call/);
      const { timestamp, ...record } = read();
      assert.deepEqual(record, {
        event: "chat_response", model: text ? model : "unknown", stream, pool,
        priorMixedAssistant: mixed, userAfterToolResults: scenario === "followup",
        upstreamTextLength: text.length, convertedTextLength: text.length,
        upstreamToolCount: Number(tool), convertedToolCount: Number(tools),
        stopReason: scenario === "empty" ? "unknown" : stop,
        finishReason: tools ? "tool_calls" : text ? "length" : "stop",
        outputTokens: 7, failed: false, outcome: "completed",
      });
    }
    fixture = "";
    await (await h.chat(stream)).text();
    assert.equal(read().outcome, "error");
  }
});

test("Bonsai passthrough observes OpenAI metadata without changing JSON or SSE", async t => {
  const content = "SECRET text";
  const message = { content, tool_calls: [{ id: "SECRET_id", function: { arguments: "SECRET" } }] };
  const usage = { completion_tokens: 3 };
  const json = { choices: [{ message, finish_reason: "tool_calls" }], usage };
  const chunk = { choices: [{ delta: message, finish_reason: "tool_calls" }], usage };
  const partial = `data: ${JSON.stringify(chunk)}\n\n`;
  let sse = partial + "data: [DONE]\n\n";
  const h = await poolHarness(t, (_req, res, body) => {
    res.writeHead(200, { "content-type": body.stream ? "text/event-stream" : "application/json" });
    res.end(body.stream ? sse : JSON.stringify(json));
  });
  const saved = process.env.BONSAI_URL;
  process.env.BONSAI_URL = process.env.ANTHROPIC_BASE_URL;
  t.after(() => { if (saved === undefined) delete process.env.BONSAI_URL; else process.env.BONSAI_URL = saved; });
  const read = captureDiagnostics(t);
  for (const stream of [false, true]) {
    const response = await h.post("/v1/chat/completions", { model: "bonsai", messages: [], stream });
    assert.equal(await response.text(), stream ? sse : JSON.stringify(json));
    const record = read();
    assert.equal(record.upstreamTextLength, content.length);
    assert.equal(record.convertedToolCount, 1);
    assert.equal(record.outputTokens, 3);
    assert.equal(record.finishReason, "tool_calls");
    assert.equal(record.outcome, "completed");
  }
  sse = partial;
  const response = await h.post("/v1/chat/completions", { model: "bonsai", messages: [], stream: true });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), partial);
  assert.equal(read().outcome, "error");
});

test("history flags use only the latest assistant and its following tool results", async t => {
  const h = await poolHarness(t, (_req, res) => ok(res));
  const read = captureDiagnostics(t);
  const user = { role: "user", content: "SECRET prompt" };
  const assistant = { role: "assistant", content: "SECRET reply" };
  const fn = { name: "SECRET_tool", arguments: "{}" };
  const mixed = { ...assistant, tool_calls: [{ id: "SECRET_id", type: "function", function: fn }] };
  const tool = { role: "tool", tool_call_id: "SECRET_id", content: "SECRET result" };
  const system = { role: "system", content: "SECRET system" };
  const stale = [user, mixed, tool, user];
  for (const [tail, priorMixedAssistant, userAfterToolResults] of [
    [[assistant, user], false, false],
    [[mixed, tool], true, false],
    [[{ ...mixed, content: null }, tool, user], false, true],
    [[mixed, tool, system, user], true, true],
  ] as const) {
    const response = await h.post("/v1/chat/completions", {
      model: "claude-sonnet-4-6", messages: [...stale, ...tail],
      tools: [{ type: "function", function: { name: fn.name, parameters: { type: "object" } } }],
    });
    assert.equal(response.status, 200);
    await response.text();
    const record = read();
    assert.equal(record.priorMixedAssistant, priorMixedAssistant);
    assert.equal(record.userAfterToolResults, userAfterToolResults);
  }
});

for (const pool of [true, false]) test(`clean EOF without message_stop is an error for SSE and aggregation, pool=${pool}`, async t => {
  const h = await poolHarness(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(success.replace(event({ type: "message_stop" }), ""));
  });
  if (!pool) assert.equal((await h.mutate({ action: "mode", mode: "legacy" })).status, 200);
  const read = captureDiagnostics(t);
  for (const stream of [false, true]) {
    const response = await h.chat(stream);
    assert.equal(response.status, 200);
    const body = await response.text();
    if (stream) assert.match(body, /hello[\s\S]*\[DONE\]/);
    else assert.equal(JSON.parse(body).choices[0].message.content, "hello");
    const record = read();
    assert.equal(record.outcome, "error");
    assert.equal(record.stopReason, "end_turn");
    assert.equal(record.convertedTextLength, 5);
  }
});

for (const pool of [true, false]) test(`explicit refusal is terminal before tool conversion, pool=${pool}`, async t => {
  let fixture = "";
  const h = await poolHarness(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(fixture);
  });
  if (!pool) assert.equal((await h.mutate({ action: "mode", mode: "legacy" })).status, 200);
  const read = captureDiagnostics(t);
  const error = {
    message: "Claudeが応答を拒否しました。", type: "invalid_request_error", code: "refusal", param: null, retryable: false,
  };
  for (const stream of [false, true]) for (const tools of [false, true]) for (const text of ["", "SECRET partial"]) {
    const index = text ? 1 : 0;
    fixture = event({ type: "message_start", message: { content: [] } }) +
      (text ? event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
        event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }) +
        event({ type: "content_block_stop", index: 0 }) : "") +
      (tools ? event({ type: "content_block_start", index, content_block: {
        type: "tool_use", name: "lookup", id: "SECRET_call", input: { key: "SECRET" },
      } }) + event({ type: "content_block_stop", index }) : "") +
      event({ type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 7 } }) +
      event({ type: "message_stop" });
    const attempts = h.attempts.length;
    const response = await h.chat(stream, tools);
    assert.equal(response.status, stream ? 200 : 400);
    if (stream) {
      const frames = (await response.text()).split("\n\n").filter(Boolean).map(s => s.slice(6));
      assert.equal(frames.pop(), "[DONE]");
      assert.deepEqual(JSON.parse(frames.pop()!), { error: { ...error, status: 400 } });
      const chunks = frames.map(s => JSON.parse(s));
      assert.ok(chunks.every(c => c.choices[0].finish_reason === null && !c.choices[0].delta.tool_calls && !c.usage));
      assert.equal(chunks.map(c => c.choices[0].delta.content).join(""), text);
    } else {
      assert.deepEqual(await response.json(), { error: { ...error, partial_text: text } });
    }
    assert.equal(h.attempts.length, attempts + 1);
    const record = read();
    assert.equal(record.outcome, "error");
    assert.equal(record.stopReason, "refusal");
    assert.equal(record.finishReason, null);
    assert.equal(record.convertedToolCount, 0);
    assert.equal(record.convertedTextLength, text.length);
    assert.doesNotMatch(JSON.stringify(record), /SECRET/);
  }
});

for (const mode of ["pool", "legacy"]) {
  test(`${mode}: catalog Claude high is opt-in and private across chat paths`, async t => {
    const h = await poolHarness(t, (_, res, body) => {
      res.setHeader("content-type", "text/event-stream");
      const hidden = ["thinking", "redacted_thinking"].map((type, i) =>
        event({ type: "content_block_start", index: i + 1, content_block: { type, data: "private-fixture" } }) +
        event({ type: "content_block_stop", index: i + 1 })).join("");
      const tool = body.tools?.length ?
        event({ type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "call1", name: "lookup", input: {} } }) +
        event({ type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: '{"key":42}' } }) +
        event({ type: "content_block_stop", index: 3 }) : "";
      const reply = tool ? success.replace("end_turn", "tool_use") : success;
      res.end(body.thinking ? reply.replace("event: message_delta", hidden + tool + "event: message_delta") : reply);
    });
    if (mode === "legacy") assert.equal((await h.mutate({ action: "mode", mode })).status, 200);
    const path = "/v1/chat/completions";
    const base = { model: "claude-opus-5-5", messages: [{ role: "user", content: "hello" }] };
    const budget = { ...base, model: "claude-haiku-4-5", reasoning_effort: "high" };
    for (const request of [
      { ...base, reasoning_effort: "minimal" }, { ...budget, model: "claude-unknown" },
      { ...budget, max_tokens: 16384, max_completion_tokens: 32000 }, { ...budget, max_completion_tokens: 1024 },
    ]) {
      const r = await h.post(path, request);
      assert.equal(r.status, 400);
      assert.equal(r.headers.has("x-hermit-reasoning-effort"), false);
    }
    assert.equal(h.attempts.length, 0);
    const catalog = await (await fetch(h.url + "/v1/models")).json() as { data: { id: string }[] };
    const models = catalog.data.filter(m => m.id.startsWith("claude-"));
    assert.equal(models.length, 10);
    for (const { id: model } of models) {
      const budgeted = model.endsWith("-4-5");
      for (const stream of [false, true]) for (const tools of [false, true]) {
        const r = await h.post(path, { ...base, model, stream, reasoning_effort: "high", temperature: 0.4,
          ...(tools ? { max_completion_tokens: 32000 } : {}),
          tools: tools ? [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }] : [] });
        assert.equal(r.status, 200);
        assert.equal(r.headers.get("x-hermit-reasoning-effort"), "high");
        const text = await r.text();
        assert.match(text, /hello/);
        assert.doesNotMatch(text, /private-fixture|thinking/);
        if (tools) assert.match(text, /tool_calls.*lookup.*42/);
        if (stream) assert.match(text, /data: \[DONE\]/);
        const body = h.attempts.at(-1)!.body;
        assert.equal(body.model, model);
        assert.equal(body.max_tokens, tools ? 32000 : budgeted ? 20480 : 4096);
        assert.deepEqual(body.thinking, budgeted ? { type: "enabled", budget_tokens: 16384 } : { type: "adaptive" });
        assert.deepEqual(body.output_config, budgeted && model !== "claude-opus-4-5" ? undefined : { effort: "high" });
        assert.equal(body.reasoning_effort, undefined);
        assert.equal(body.temperature, undefined);
        assert.equal(body.tools?.[0].name, tools ? "lookup" : undefined);
      }
      const budgets = new Map([["minimal", 1024], ["low", 2048], ["medium", 8192], ["high", 16384]]);
      for (const level of [undefined, "off", "none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
        const off = level === "off" || level === "none";
        const allowed = !level || (off ? model.includes("-4-") : budgeted ? budgets.has(level) :
          level !== "minimal" && !(level === "xhigh" && model.endsWith("-4-6")));
        const before: number = h.attempts.length;
        const r = await h.post(path, { ...base, model, temperature: 0.4, reasoning_effort: level });
        assert.equal(r.status, allowed ? 200 : 400, `${model}/${level}`);
        assert.equal(h.attempts.length, before + Number(allowed));
        assert.equal(r.headers.get("x-hermit-reasoning-effort"), allowed && level || null);
        if (!allowed) continue;
        const body = h.attempts.at(-1)!.body;
        const tokens = budgeted && level ? budgets.get(level) : undefined;
        assert.equal(body.max_tokens, 4096 + (tokens ?? 0));
        if (budgeted && (!level || off)) assert.equal(body.temperature, 0.4);
        assert.deepEqual(body.thinking, !level ? undefined : off ? { type: "disabled" } : tokens ?
          { type: "enabled", budget_tokens: tokens } : { type: "adaptive" });
        assert.deepEqual(body.output_config, level && !off && (!budgeted ||
          (model === "claude-opus-4-5" && level !== "minimal")) ? { effort: level } : undefined);
      }
    }
  });

  test(`${mode}: unavailable Claude high propagates 404 without substitution`, async t => {
    const h = await poolHarness(t, (_, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "not_found_error", message: "model unavailable" } }));
    });
    if (mode === "legacy") await h.mutate({ action: "mode", mode });
    const model = "claude-sonnet-4-5";
    for (const stream of [false, true]) {
      const r = await h.post("/v1/chat/completions", { model, stream, reasoning_effort: "high",
        messages: [{ role: "user", content: "hello" }] });
      assert.equal(r.status, 404);
      assert.equal(r.headers.has("x-hermit-reasoning-effort"), false);
    }
    assert.deepEqual(h.attempts.map(a => a.body.model), [model, model]);
  });
}
