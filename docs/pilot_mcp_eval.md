# MCP Server Pilot Evaluation & Rollout Runbook

## 1. Required Dashboard & Environment Setup

### Convex Environment Variables
Set on your target Convex deployment before testing OAuth connections:
```bash
# Generate a 32-byte encryption key for per-user Slack/GitHub tokens at rest:
KEY=$(openssl rand -base64 32)
npx convex env set TOKEN_ENCRYPTION_KEY_CURRENT "v1:${KEY}"

# Enable Supabase Auth JWT trust in convex/auth.config.ts:
npx convex env set SUPABASE_URL "https://<PROJECT_REF>.supabase.co"
# Then uncomment the Supabase provider block in convex/auth.config.ts (required
# after setting SUPABASE_URL so Convex trusts Supabase OAuth 2.1 JWTs without
# breaking codegen/dev when the variable is unset).

# Existing OAuth app credentials:
npx convex env set SLACK_CLIENT_ID "<slack-client-id>"
npx convex env set SLACK_CLIENT_SECRET "<slack-client-secret>"
npx convex env set GITHUB_CLIENT_ID "<github-client-id>"
npx convex env set GITHUB_CLIENT_SECRET "<github-client-secret>"
```
After users reconnect their accounts into `userIntegrations`, wipe legacy plaintext tokens in the deprecated `integrations` table by running the internal mutation `integrations:clearLegacyPlaintextTokens` from the Convex Dashboard (Functions tab).

### Slack App Settings (Step 1)
- Add **User Token Scopes** (not only Bot Token Scopes):
  `channels:read`, `channels:history`, `groups:read`, `groups:history`, `files:read`, `search:read`, `users:read`, `im:history`, `mpim:history`
- Redirect URL: `https://<DEPLOYMENT>.convex.site/integrations/slack/callback`

### GitHub OAuth App Settings (Step 1)
- Callback URL: `https://<DEPLOYMENT>.convex.site/integrations/github/callback`

### Supabase Auth Settings (Step 3)
1. **Authentication → OAuth Server**: Enable **OAuth Server**.
2. Enable **Allow Dynamic OAuth Apps**.
3. Set **Authorization Path** to `/oauth/consent`.
4. **Authentication → URL Configuration**: Set **Site URL** to your frontend origin (e.g. `https://central-os-brain.nithishramesh634.workers.dev`) and add `http://localhost:5173/**` + prod redirect URLs.
5. **Authentication → JWT Keys**: Activate **asymmetric signing keys (ES256 or RS256)** so `https://<PROJECT_REF>.supabase.co/auth/v1/.well-known/jwks.json` publishes the public key.

### Frontend Environment Variables (Cloudflare Pages / Static Assets)
```bash
VITE_BACKEND_MODE=convex
VITE_CONVEX_URL=https://<DEPLOYMENT>.convex.cloud
VITE_CONVEX_SITE_URL=https://<DEPLOYMENT>.convex.site
VITE_SUPABASE_URL=https://<PROJECT_REF>.supabase.co
VITE_SUPABASE_ANON_KEY=<SUPABASE_PUBLISHABLE_OR_ANON_KEY>
```

---

## 2. Client Connection Checklist (Step 6)

- [ ] Signed-out check: `curl -i -X POST https://<WORKER>.workers.dev/mcp -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'` returns `401` with `WWW-Authenticate: Bearer resource_metadata="..."`.
- [ ] Regular non-OAuth Supabase session token (without `client_id`) returns `401`.
- [ ] **Claude Code**: `claude mcp add --transport http decisions https://<WORKER>.workers.dev/mcp` → run `/mcp` → sign in → call `find_decision` and `explain_why`.
- [ ] **Cursor**: Add remote HTTP MCP URL `https://<WORKER>.workers.dev/mcp` → authenticate via browser OAuth.
- [ ] **Codex**: Register HTTP MCP server → authenticate → verify tool calls.
- [ ] **Claude** custom connector: Add `https://<WORKER>.workers.dev/mcp` → verify OAuth consent screen shows client name, scopes, and redirect origin.
- [ ] **ChatGPT** custom connector: Add `https://<WORKER>.workers.dev/mcp` → verify OAuth consent and tool output.
- [ ] **Two-user ACL isolation test**: User A (member of private Slack `#eng-secret` / private repo `org/private-a`) sees results from those sources; User B (without access) does **not**.

---

## 3. 20-Question Team Pilot Scorecard (Step 7)

Compare **`decisions` MCP** (`find_decision` / `explain_why`) against standard Slack + GitHub connectors. Score each dimension `0` (fail), `1` (partial), or `2` (pass).

| # | Question | Tool (`find_decision` / `explain_why`) | Ground-Truth Source(s) | `decisions` MCP Acc (0–2) | `decisions` Citations (0–2) | `decisions` ACL Pass (Y/N) | Std Connectors Acc (0–2) | Std Connectors Citations (0–2) | Winner | Notes |
|---|----------|----------------------------------------|------------------------|--------------------------|----------------------------|----------------------------|--------------------------|-------------------------------|--------|-------|
| 1 | Why did we switch payment service auth from JWT to OAuth2? | `find_decision` | | | | | | | | |
| 2 | Why is `<file>:<line>` configured with that timeout/retry? | `explain_why` | | | | | | | | |
| 3 | What decided our current release cadence? | `find_decision` | | | | | | | | |
| 4 | Who owns onboarding changes and when did ownership move? | `find_decision` | | | | | | | | |
| 5 | Why does `<repo>/<file>:<line>` skip validation for X? | `explain_why` | | | | | | | | |
| 6 | What tradeoff drove choosing Convex / Postgres / Redis? | `find_decision` | | | | | | | | |
| 7 | Why was `<feature-flag>` kept enabled in production? | `find_decision` | | | | | | | | |
| 8 | Why is line `<N>` in our auth middleware checking `client_id`? | `explain_why` | | | | | | | | |
| 9 | Which incident triggered our webhook retry policy? | `find_decision` | | | | | | | | |
| 10 | Why did we deprecate `<legacy-endpoint>`? | `find_decision` | | | | | | | | |
| 11 | Why is `<repo>/<file>:<line>` catching and suppressing that error? | `explain_why` | | | | | | | | |
| 12 | What was the pricing / billing tier change discussed last quarter? | `find_decision` | | | | | | | | |
| 13 | Why does Slack ingestion request `user_scope` instead of bot `scope`? | `find_decision` | | | | | | | | |
| 14 | Why is `<repo>/<file>:<line>` using that rate limit value? | `explain_why` | | | | | | | | |
| 15 | Which private channel decision contradicted our public docs? | `find_decision` | | | | | | | | |
| 16 | Why did we choose library A over library B? | `find_decision` | | | | | | | | |
| 17 | Why is `<repo>/<file>:<line>` ordered before the DB write? | `explain_why` | | | | | | | | |
| 18 | What security review requirement changed our token storage? | `find_decision` | | | | | | | | |
| 19 | (User without repo access) Explain `<private-repo>/<file>:<line>` | `explain_why` | Must deny without leaking existence | | | | | | | |
| 20 | (User without private channel access) What was decided in `#<private-channel>`? | `find_decision` | Must omit private channel | | | | | | | |

### Summary Metrics
- Total accuracy: `decisions` `__/40` vs. standard connectors `__/40`
- Total citation quality: `decisions` `__/40` vs. standard connectors `__/40`
- ACL leak incidents (must be **0**): `__`
- Median latency (`find_decision` / `explain_why`): `__ ms` / `__ ms`
- Go/No-Go decision & follow-ups:
