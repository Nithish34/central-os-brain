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
- [x] **Two-user ACL isolation test**: Verified live on 2026-12-30 with two distinct Supabase users — **User A** (`Nithish34` / Slack `vold`) vs **User B** (`nithish14-timed` / Slack `Axiom OS`). **0** User A private markers (`D0BQA3E3TR7`, `p1786711275710359`, `U0BQ84DQMJN`, `vold-group.slack.com`, `nithishramesh634`, `IAE1 QB.docx`, `Remo19s2/PILOT-TRAINING`) appeared in any User B response.

---

## 3. 20-Question Team Pilot Scorecard (Step 7)

> **User A Live Run Recorded (2026-12-29):** All 20 queries returned `HTTP 200`, `warnings: 0`, and `connectedSources: { slack: true, github: true }` on `find_decision` against `https://central-os-brain-mcp.nithishramesh634.workers.dev/mcp`. **Standard Connectors** columns and **User B (no-access) ACL test** remain `PENDING` until run with a second account and standard connectors.

| # | Question / Arguments | Tool | Latency (ms) | Sources | `decisions` MCP Result Summary (User A) | `decisions` ACL | Std Connectors | Notes |
|---|----------------------|------|--------------|---------|------------------------------------------|-----------------|----------------|-------|
| 1 | `payment service auth JWT OAuth2` | `find_decision` | 4864 | 7 | Found real Slack DM (`#U0BQ84DQMJN`, permalink `p1786711275710359`) + `Nithish34/central-os-brain` README | User A OK (User B pending) | PENDING | Noisy extra chunks (`PILOT-TRAINING` ×4, `IAE1 QB.docx`) |
| 2 | `Nithish34/central-os-brain` `convex/integrations.ts:12` | `explain_why` | 3807 | 1 | Exact blame commit `784cc7f` (`Nithish34`, PR: none, Slack: 0) | User A OK (User B pending) | PENDING | Accurate line provenance |
| 3 | `release cadence` | `find_decision` | 4097 | 6 | Fallback: `"Found 6 user-accessible source(s)..."` | User A OK | PENDING | Gemini returned null (no synthesis) |
| 4 | `onboarding ownership` | `find_decision` | 10374 | 6 | Fallback: `"Found 6 user-accessible source(s)..."` | User A OK | PENDING | Gemini returned null |
| 5 | `Nithish34/central-os-brain` `convex/http.ts:40` | `explain_why` | 3196 | 1 | Exact blame commit `a24070a` (`Nithish34`, OAuth flows) | User A OK | PENDING | Accurate line provenance |
| 6 | `Convex Postgres Redis database choice` | `find_decision` | 3632 | 6 | Correctly reported no decision rationale recorded in accessible sources | User A OK | PENDING | Good abstention |
| 7 | `feature flag production` | `find_decision` | 3160 | 6 | Correctly reported no decision recorded | User A OK | PENDING | Good abstention |
| 8 | `Nithish34/central-os-brain` `convex/auth.ts:17` | `explain_why` | 2982 | 1 | Exact blame commit `6f7ecef` (`return betterAuth({`) | User A OK | PENDING | Accurate line provenance |
| 9 | `webhook retry policy incident` | `find_decision` | 4763 | 6 | Correctly reported no incident decision recorded | User A OK | PENDING | Good abstention |
| 10 | `deprecate legacy endpoint` | `find_decision` | 4251 | 6 | Correctly reported no deprecation decision recorded | User A OK | PENDING | Good abstention |
| 11 | `Nithish34/central-os-brain` `convex/lib/gemini.ts:22` | `explain_why` | 4910 | 1 | Exact blame commit `6f7ecef` (`if (Array.isArray(values)...`) | User A OK | PENDING | Accurate line provenance |
| 12 | `pricing billing tier change` | `find_decision` | 5943 | 6 | Correctly reported no pricing decision recorded | User A OK | PENDING | Good abstention |
| 13 | `Slack user_scope bot scope ingestion` | `find_decision` | 3066 | 6 | Correctly reported no decision recorded (changes not yet pushed to GitHub) | User A OK | PENDING | Expected until pushed |
| 14 | `Nithish34/central-os-brain` `fast_api_server/app/core/security.py:1` | `explain_why` | 4921 | 1 | Exact blame commit `a754346` (`import hmac`) | User A OK | PENDING | Accurate line provenance |
| 15 | `private channel contradiction official docs` | `find_decision` | 21970 | 6 | Fallback: `"Found 6 user-accessible source(s)..."` | User A OK | PENDING | Slow (22s) + Gemini fallback |
| 16 | `library framework choice` | `find_decision` | 8948 | 6 | Mixed in another repo (`PRISM Procurement`) from User A's GitHub | User A OK | PENDING | Shows need for optional `repo` filter |
| 17 | `Nithish34/central-os-brain` `README.md:1` | `explain_why` | 3582 | 1 | Exact blame commit `b5435c0` (`docs: align README...`) | User A OK | PENDING | Accurate line provenance |
| 18 | `security token encryption storage` | `find_decision` | 3805 | 6 | Cited critical auth conflict context | User A OK | PENDING | Relevant |
| 19 | `no-such-org-eval/private-secret-repo` `src/secret.ts:1` | `explain_why` | 992 | 0 | `accessible: false` — `"not found or is not accessible with this user's GitHub token."` | **PASS (denied cleanly)** | PENDING | Zero existence leak |
| 20 | `nonexistent-private-channel-eval-999` | `find_decision` | 5766 | 6 | Fallback returned 6 unrelated docs (`#team-projects`, `#general`, etc.) | No private leak, **noisy** | PENDING | Needs min cosine score cutoff |

### Summary Metrics (User A Live Run)
- HTTP success rate: **20/20 (100%)**, warnings: **0**
- Connected sources verified: `slack: true`, `github: true`
- Median latency (`find_decision` / `explain_why` accessible / `explain_why` denied): **`4763 ms`** / **`3694.5 ms`** / **`992 ms`**
- ACL leaks observed: **0** (**Two-user ACL test PASS** on 2026-12-30: User A `Nithish34`/`vold` vs User B `nithish14-timed`/`Axiom OS` received strictly disjoint Slack & GitHub results across all 4 `find_decision` tests; `explain_why` returned `accessible: true` for both on public `Nithish34/central-os-brain` and `accessible: false` on denied repo Q19)
- Gemini synthesis fallback rows: **4/13** (`Q03`, `Q04`, `Q15`, `Q20`)

### Actionable Quality Improvements Found by Pilot
1. **Add minimum vector similarity score threshold** in `convex/retrieval.ts` (`findDecisionForUser`) so unrelated queries like Q20 return `0` sources instead of 6 noisy chunks.
2. **Deduplicate / cap chunks per `documentId`** (max 1–2 chunks per doc) so Q01 doesn't spend 4 of 6 slots on `PILOT-TRAINING`.
3. **Add optional `repo` parameter to `find_decision`** so multi-repo users don't get cross-repo noise (Q16).
4. **Broaden Slack keyword fallback in `explain_why`** when a commit has no PR (direct-to-`main` pushes returned `0` Slack threads).
5. **Tighten Gemini retry/timeout budget** to eliminate the 22s fallback spike seen on Q15.

