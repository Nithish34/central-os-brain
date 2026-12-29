# C-Brain — Production Deployment Guide

Production deployment uses **Convex** for the backend and **Cloudflare Pages** for the frontend.

---

## Architecture Overview

- **Backend**: **Convex** (`convex/`) — serverless functions, database, vector search, auth (Better Auth), actions, and server-side PostHog capture.
- **Frontend**: **Cloudflare Pages** (`frontend/`) — React 19 + TypeScript + Vite static SPA build (`frontend/dist`).
- **Analytics & AI Observability**: **PostHog** (browser `posthog-js` + Convex server events).

---

## 1. Deploy Backend (Convex)

1. Configure environment variables on your production Convex deployment:
   ```bash
   npx convex env set --prod SITE_URL "https://<your-cloudflare-pages-domain>"
   npx convex env set --prod GEMINI_API_KEY "<your-gemini-key>"
   npx convex env set --prod TOKEN_ENCRYPTION_KEY_CURRENT "v1:$(openssl rand -base64 32)"
   npx convex env set --prod SUPABASE_URL "https://<project-ref>.supabase.co"
   npx convex env set --prod POSTHOG_PROJECT_TOKEN "<your-posthog-project-token>"
   npx convex env set --prod POSTHOG_HOST "https://us.i.posthog.com"
   npx convex env set --prod POSTHOG_PRIVACY_MODE "true"
   ```
   *(Set `POSTHOG_PRIVACY_MODE` to `"false"` only if you want full prompts and completions recorded in `$ai_input` / `$ai_output_choices`.)*
2. Deploy Convex functions and schema:
   ```bash
   npm run convex:deploy
   ```
3. Note the production deployment URLs printed by Convex (`https://<deployment>.convex.cloud` and `https://<deployment>.convex.site`).

---

## 2. Deploy Frontend (Cloudflare Pages)

1. Connect the repository in **Cloudflare Dashboard → Workers & Pages → Create → Pages**.
2. Configure build settings:
   - **Root directory**: `frontend`
   - **Build command**: `npm run build`
   - **Build output directory**: `dist`
3. Set build-time environment variables:
   - `VITE_BACKEND_MODE=convex`
   - `VITE_CONVEX_URL=https://<deployment>.convex.cloud`
   - `VITE_CONVEX_SITE_URL=https://<deployment>.convex.site`
   - `VITE_SUPABASE_URL=https://<project-ref>.supabase.co` *(enables Supabase Auth + `/oauth/consent` OAuth 2.1 flow)*
   - `VITE_SUPABASE_ANON_KEY=<supabase-anon-or-publishable-key>`
   - `VITE_POSTHOG_KEY=<your-posthog-project-token>`
   - `VITE_POSTHOG_HOST=https://us.i.posthog.com`
4. Trigger a deploy and verify the live site connects to Convex and emits events to PostHog.

---

## 3. Deploy MCP Worker (Optional — `mcp-worker/`)

See [`mcp-worker/README.md`](./mcp-worker/README.md) and [`docs/pilot_mcp_eval.md`](./docs/pilot_mcp_eval.md) for configuring Supabase OAuth 2.1 Server, deploying the Cloudflare Worker (`/mcp` with `find_decision` and `explain_why`), and running the 20-question team pilot.

---

## Production Checklist

- [ ] `SITE_URL` in Convex matches the live Cloudflare Pages domain (including `https://`).
- [ ] `VITE_BACKEND_MODE=convex`, `VITE_CONVEX_URL`, and `VITE_CONVEX_SITE_URL` are set in Cloudflare Pages.
- [ ] `POSTHOG_PROJECT_TOKEN` and `POSTHOG_HOST` are set in Convex prod env, and `VITE_POSTHOG_KEY` / `VITE_POSTHOG_HOST` are set in Cloudflare Pages.
- [ ] Confirm `POSTHOG_PRIVACY_MODE` matches your data policy (`true` = metadata only; `false` = include prompts & completions).
- [ ] Integration secrets (e.g., Slack, GitHub, Gemini) are stored in Convex environment variables — never committed to git.
