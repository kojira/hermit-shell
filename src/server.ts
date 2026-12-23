import express from "express";
import { handleChatCompletions } from "./handlers/chat";
import { handleModels } from "./handlers/models";
import {
  handleCodexSetupFinish,
  handleCodexSetupStart,
  handleCodexSetupStatus,
} from "./handlers/codex_setup";
import {
  handleClaudeSetupTokenCancel,
  handleClaudeSetupTokenCode,
  handleClaudeSetupTokenStart,
  handleClaudeSetupTokenStatus,
  handleSetupPage,
  handleSetupAccounts,
  handleSetupToken,
} from "./handlers/setup";

const app = express();

// Anthropic's Messages API accepts request bodies up to 32 MB. Image-heavy
// conversations (base64 screenshots) routinely exceed the old 10 MB bound
// even though upstream would accept them.
export const REQUEST_BODY_LIMIT = "32mb";

app.use(express.json({ limit: REQUEST_BODY_LIMIT }));

app.get("/health", (_req, res) => {
  res.json({ status: "ok", version: "1.0.0" });
});

app.get("/v1/models", handleModels);
app.post("/v1/chat/completions", handleChatCompletions);

// 認証トークンの設定ページ（loopback と HERMIT_SETUP_ALLOW_CIDR のみ・setup.ts 内で 403 判定）
app.get("/setup", handleSetupPage);
app.get("/setup/accounts", handleSetupAccounts);
app.post("/setup/accounts", handleSetupAccounts);
app.post("/setup/token", handleSetupToken);
app.post("/setup/claude/start", handleClaudeSetupTokenStart);
app.post("/setup/claude/cancel", handleClaudeSetupTokenCancel);
app.post("/setup/claude/code", handleClaudeSetupTokenCode);
app.get("/setup/claude/status", handleClaudeSetupTokenStatus);

// OpenAI Codex (ChatGPT サブスク) の OAuth ログイン（localhost 限定・codex_setup.ts 内で 403 判定）
app.post("/setup/codex/start", handleCodexSetupStart);
app.post("/setup/codex/finish", handleCodexSetupFinish);
app.get("/setup/codex/status", handleCodexSetupStatus);

export default app;
