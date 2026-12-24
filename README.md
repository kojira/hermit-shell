# hermit-shell 🦀

> ヤドカリは自分の殻を持たない。外の殻を借りて生きる。  
> hermit-shell も同じ — 外の LLM を借りて動く OpenAI 互換プロキシ。

**hermit-shell** は OpenAI 互換の API を提供するプロキシサーバーです。
モデル名でバックエンドを振り分けます:

| モデル名 | バックエンド |
|---|---|
| `claude-*`（その他すべて） | Anthropic Claude API（モデル名はそのまま転送） |
| `gpt-*` | OpenAI Codex — ChatGPT サブスクリプションの `chatgpt.com/backend-api/codex/responses` |
| `bonsai` / `bonsai-8b` | ローカルの Bonsai サーバー（`BONSAI_URL`、既定 `http://localhost:8081`） |

---

## 機能

- **OpenAI 互換 API** — `/v1/chat/completions` で OpenAI クライアントをそのまま接続可能
- **Tool calling 対応** — OpenAI の `tool_calls` ↔ 各バックエンドのツール形式を相互変換
- **ストリーミング対応** — `stream: true` で SSE レスポンスを転送
- **ブラウザからの認証設定** — `/setup`（localhost 限定）で Claude トークンの検証・適用と
  OpenAI Codex の OAuth ログインができる
- **プロンプトキャッシュ既定付与** — Claude 経路はリクエストに `cache_control` が無ければ
  自動キャッシュ指定を付ける

---

## セットアップ

[mise](https://mise.jdx.dev/) をインストールしてから、固定 Node **22.23.4** を使います。
既存の pnpm と lockfile は変更しません。

```bash
mise trust
mise install
mise exec -- pnpm install --frozen-lockfile --ignore-scripts
mise exec -- node --test scripts/node.integration.mjs
```

## 起動

```bash
# 開発（ts-node）
mise exec -- pnpm run dev

# ビルド後に実行
mise exec -- pnpm run build
mise exec -- pnpm start

# 常駐（nohup・.hermit.pid / .hermit.log を使う）
./start.sh
./stop.sh
```

バックグラウンド起動は `./start.sh`。認証・HOST/PORT・ログ/PID の扱いは従来のままです。
`start.sh` と `pnpm start` は `scripts/node.sh` でリポジトリの Node を選択し、子プロセスの
PATH にも適用します。`mise` はサービスの明示 PATH に必要です。先に `mise install` を行い、
未導入時は環境内の別 Node にフォールバックしません。

pin の変更だけでは既存プロセスは更新されません。稼働環境の切替は別途承認された停止可能な
時間帯に実施し、設定・認証・待受 HOST/PORT と検証済み JS を保持してください。
この変更のためにアプリケーションの版まで同時更新する必要はありません。
起動設定・旧 Node・旧成果物を退避し、処理を drain した後に切替え、実際にロードされた
実行ファイルと `/health` を確認します。rollback は退避した設定・成果物へ戻しますが、
脆弱な旧 Node への復帰は一時復旧でありセキュリティ更新の完了ではありません。

デフォルトポートは `8765`。`PORT` 環境変数で変更可能。

> ⚠️ サーバーは全インターフェースで listen する。`/setup` 系だけは接続元アドレスで
> 制限しているが（`/setup/codex/*` は localhost 限定）、`/v1/chat/completions` には認証が無いので、
> 信頼できないネットワークに露出させないこと。

## テスト

```bash
pnpm test   # node:test + ts-node。外部 API へは一切アクセスしない
```

---

## 認証

### Claude（Anthropic）

以下の順で解決する（`src/utils/auth.ts` `resolveAuth()`）:

1. `ANTHROPIC_API_KEY` 環境変数 → `x-api-key` ヘッダー
2. `ANTHROPIC_AUTH_TOKEN` 環境変数 → `Bearer` ヘッダー
3. どちらも無ければ認証なし（API 呼び出しは失敗する）

`./start.sh` はリポジトリ直下の `.hermit-auth`（トークン 1 行・chmod 600・git 管理外）を
読んで `ANTHROPIC_AUTH_TOKEN` に入れる。このファイルは `/setup` ページから
「検証して適用」した時に書き込まれる。

### OpenAI Codex（ChatGPT サブスクリプション）

`gpt-*` モデルは ChatGPT アカウントの OAuth（PKCE）でログインする。

1. プロキシと同じホストで `http://127.0.0.1:8765/setup` を開く
   （リモートなら `ssh -L 8765:127.0.0.1:8765 <host>`）
2. 「ログイン URL を発行」→ 表示された URL をブラウザで開いて ChatGPT にログイン
3. リダイレクト先 `http://localhost:1455/auth/callback` は通常「接続できません」になる
   （それで正常）。アドレスバーの URL 全体をページに貼り付けて「完了する」
   - `ssh -L 1455:127.0.0.1:1455` も張っている場合は貼り付け不要で自動完了する
4. トークンはリポジトリ直下の `.hermit-codex-auth.json`（chmod 600・git 管理外）に保存され、
   失効前に自動リフレッシュされる

> ⚠️ `.hermit-codex-auth.json` はこのプロキシ専用。codex CLI や pi の auth.json を
> 流用してはいけない（refresh_token が使用ごとにローテーションされるため、
> 共有すると双方のログインが壊れる）。

環境変数（すべて任意）:

| 変数 | 既定 | 説明 |
|---|---|---|
| `HERMIT_CODEX_AUTH_FILE` | `./.hermit-codex-auth.json` | 認証状態の保存先 |
| `HERMIT_CODEX_BASE_URL` | `https://chatgpt.com/backend-api` | バックエンド URL（テスト用） |
| `HERMIT_CODEX_REASONING_EFFORT` | `low` | `reasoning.effort`。`none` で送らない。リクエストの `reasoning_effort` が優先 |
| `HERMIT_CODEX_VERBOSITY` | `medium` | `text.verbosity` |
| `HERMIT_CODEX_FORWARD_TEMPERATURE` | (無効) | `1` で temperature を素通し（既定は除去） |

Codex 経路の変換仕様: `max_tokens` / `stop` / `temperature`（既定）はバックエンドが
受け付けないため送らない。`stop` は非ストリーミング応答の集約後にプロキシ側で切り詰める。
非ストリーミング要求もバックエンドへは常にストリーミングで送り、プロキシが集約する。

プロンプトキャッシュ: リクエストの `prompt_cache_key`（英数字と `._:-`、64 文字まで）を
バックエンドへ渡す。会話ごとに同じ値を送ると、前と同じ先頭部分が使い回されやすくなる。
使われた量は `usage.prompt_tokens_details.cached_tokens` で返す（ストリーミングでは
`stream_options.include_usage: true` が必要）。`system` はどの位置にあっても先頭の
`instructions` にまとめるので、毎回変わる内容は `system` に入れないこと。

---

## エンドポイント

| エンドポイント | メソッド | 説明 |
|---|---|---|
| `/health` | GET | ヘルスチェック |
| `/v1/models` | GET | モデル一覧（静的。`gpt-*` は前方一致ルーティングなので未掲載 id も通る） |
| `/v1/chat/completions` | POST | チャット補完（ストリーミング対応） |
| `/setup` | GET | 認証設定ページ（下記のアクセス制限あり） |
| `/setup/token` | POST | Claude トークンの検証・適用（同じ制限） |
| `/setup/codex/start` | POST | Codex OAuth 開始（localhost 限定） |
| `/setup/codex/finish` | POST | Codex OAuth 完了・貼り付け経路（localhost 限定） |
| `/setup/codex/status` | GET | Codex 認証状態（localhost 限定） |

### 複数契約の優先切替

`/setup` の「契約の優先切替」で現在の単一Bearerを取り込み、追加先の名前を指定してブラウザ認証または手動トークン入力で登録します。検証要求は利用枠を消費する場合があります。一覧の上下移動で優先順を変え、「優先切替を有効にする」で適用します。登録数は可変です。

明確な枠切れだけ次の契約へ切り替え、期限後の通常要求で回復を確認します。曖昧な429や応答開始後の失敗は切り替えません。「次回確認可能時刻」は復旧予定ではありません。環境APIキーは優先され、設定中はpoolの有効化を拒否します。

構成は `.hermit-auth` と同じディレクトリの `.hermit-accounts.json`（0600）へ保存します。保存先は絶対パスの `HERMIT_ACCOUNTS_FILE` で変更できます。元の単一認証は保持され、「従来の単一認証へ戻す」で明示的に復帰できます。最後の契約を削除しても自動復帰しません。構成ファイル破損時は設定エラーとなり、復旧にはファイルを退避して従来の起動設定で再起動してください。

### 認証設定ページ（`/setup`）へのアクセス

`/setup` と配下の `/setup/*` は、ソケットの実接続元アドレスで制限します
（`X-Forwarded-For` / `req.ip` は詐称できるため使いません）。

- loopback（`127.0.0.1` / `::1`）は常に許可 — ローカル復旧経路を壊さないため。
- それ以外は `HERMIT_SETUP_ALLOW_CIDR` に入っている場合だけ許可。既定値は
  `100.64.0.0/10`（Tailscale の CGNAT 範囲）。IPv4 CIDR のみ解釈し、
  解釈できない値や範囲外は 403（`{"error":"forbidden"}`）で拒否します。

```bash
# tailnet からそのまま開ける（コードやトークンは不要）
open http://100.120.122.33:8765/setup

# 許可範囲を変える（IPv4 CIDR）
HERMIT_SETUP_ALLOW_CIDR=192.168.0.0/16 ./start.sh
```

トレードオフ: 許可 CIDR 内のピアは誰でも設定ページに到達できます。ページが出すのは
**マスク済み**のトークンだけで、トークンの置き換えには Claude の認可完了
（または Anthropic での検証成功）が必要です。Tailscale の端末には SSH 鍵も置かれて
いるため、tailnet 内の侵害はホスト侵害と同等であり、この公開範囲は既存の tailnet の
信頼境界を広げません。CIDR を tailnet より広げる場合はその前提が崩れる点に注意してください。

---

## Claude の `reasoning_effort`

省略時は上流の既定値を使います。明示した値は `X-Hermit-Reasoning-Effort` で確認できます。
未対応値は HTTP 400 です。`off`（別名 `none`）は 4.x のみです。

- 4.5: `minimal` / `low` / `medium` / `high` は Pi の予算 1024 / 2048 / 8192 / 16384。
  上限は既定で予算 + 4096。`max_tokens`（優先）または `max_completion_tokens` は予算を超える必要があります。
  Opus のみ `minimal` 以外は `output_config.effort` も送ります。Sonnet 4.5 は旧仕様です。
- 4.6: adaptive + `low` / `medium` / `high` / `max`。
- 5.x: adaptive + `low` / `medium` / `high` / `xhigh` / `max`。完全な無効化はできません。
- モデル一覧は静的で、上流での利用可否は保証されません。別モデルや低い effort に切り替えず、
  上流のモデル未提供エラー（404 など）を返します。

## 使用例

```bash
# Claude
curl http://localhost:8765/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-4-5",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'

# OpenAI Codex（要 /setup でのログイン）
curl http://localhost:8765/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-5.6-luna",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'
```

モデル名は変換されず、そのまま各バックエンドに渡る。

---

## opencrab との連携

[opencrab](https://github.com/kojira/opencrab) などの OpenAI 互換クライアントから hermit-shell に向けることで、Claude / Codex を OpenAI API として利用できる。

`config/default.toml` の例:

```toml
[api]
base_url = "http://localhost:8765/v1"
api_key = "dummy"  # /v1 側にはクライアント認証が無いので何でも可

[model]
default = "claude-sonnet-4-5"
```

---

## 開発メモ

- `src/utils/auth.ts` — Claude 認証解決・`/setup` 用のトークン検証と適用
- `src/utils/codex_auth.ts` — Codex OAuth（PKCE・リフレッシュ・状態保存）
- `src/utils/codex_convert.ts` — OpenAI ⇄ Codex Responses API の変換
- `src/handlers/` — リクエストハンドラ（`chat.ts` がモデル名でバックエンドに振り分ける）
- `test/` — `pnpm test`（偽バックエンドのみ。外部 API・実トークン不要）
