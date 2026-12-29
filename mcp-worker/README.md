# `central-os-brain-mcp` Worker

Stateless Cloudflare Worker exposing the OAuth 2.1 protected **MCP** server for Company Brain OS (`find_decision` and `explain_why`).

## Endpoints

- `GET /.well-known/oauth-protected-resource/mcp` — RFC 9728 Protected Resource Metadata pointing to Supabase Auth (`${SUPABASE_URL}/auth/v1`).
- `GET /.well-known/oauth-protected-resource` — Alias for MCP clients that omit the `/mcp` suffix.
- `POST|GET|DELETE /mcp` — Streamable HTTP MCP endpoint. Verifies Supabase OAuth 2.1 JWT (`issuer`, `audience: "authenticated"`, required `sub` and `client_id` claims) using cached JWKS, then forwards the verified JWT to Convex (`/mcp/find-decision`, `/mcp/explain-why`) so Convex independently enforces `ctx.auth.getUserIdentity()`.

## Setup

1. Install dependencies:
   ```bash
   cd mcp-worker
   npm install
   ```
2. Update `vars` in `wrangler.jsonc` (or override per environment):
   - `SUPABASE_URL`: `https://<PROJECT_REF>.supabase.co`
   - `CONVEX_SITE_URL`: `https://<DEPLOYMENT>.convex.site`
3. Regenerate types and verify:
   ```bash
   npm run types
   npm run typecheck
   npm test
   ```
4. Local dev:
   ```bash
   npm run dev
   ```
5. Deploy:
   ```bash
   npm run deploy
   ```

## Connect Clients (Step 6)

### Claude Code
```bash
claude mcp add --transport http decisions https://<YOUR-WORKER>.workers.dev/mcp
```
Open Claude Code, type `/mcp`, and complete browser sign-in.

### Verify Unauthenticated Rejection
```bash
curl -i -X POST https://<YOUR-WORKER>.workers.dev/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'
```
Expect `HTTP 401` with `WWW-Authenticate: Bearer resource_metadata="https://<YOUR-WORKER>.workers.dev/.well-known/oauth-protected-resource/mcp"`.
