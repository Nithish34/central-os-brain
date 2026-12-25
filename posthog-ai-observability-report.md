# PostHog Complete Integration Report

## Summary of Changes

### 1. Python SDK & FastAPI (`fast_api_server/`)
- Installed `posthog==8.20.1` (matching `posthog~=8.0` in `requirements.txt`) into `.venv`.
- Added `POSTHOG_PRIVACY_MODE: bool = True` and defaulted `POSTHOG_HOST` to `https://us.i.posthog.com` in `fast_api_server/app/core/config.py`.
- Created shared helper `fast_api_server/app/core/posthog.py` providing:
  - Lazily initialized singleton `get_posthog_client()`
  - `capture_ai_generation(...)` helper that explicitly omits `$ai_input` and `$ai_output_choices` when `POSTHOG_PRIVACY_MODE` is `true`
  - `shutdown_posthog()` to flush queued events cleanly
- Wired `shutdown_posthog()` into the FastAPI `lifespan` teardown in `fast_api_server/app/main.py`.
- Refactored `NLPChatEngine._call_gemini` (`fast_api_server/app/services/layer2_intelligence/nlp_chat_engine.py`) to use `capture_ai_generation(...)` (`span_name="chat_completion"`).
- Instrumented `ConflictDetectorService._call_llm_arbiter` (`fast_api_server/app/services/layer2_intelligence/conflict_detector.py`) to emit `$ai_generation` events (`span_name="conflict_arbitration"`).

### 2. Frontend (`frontend/`)
- Created `frontend/.env` (gitignored) with `VITE_POSTHOG_KEY` and `VITE_POSTHOG_HOST` so Vite loads PostHog config.
- Added `ImportMetaEnv` declarations in `frontend/src/vite-env.d.ts`.
- Hardened `frontend/src/lib/posthog.ts` with a dev-mode warning when `VITE_POSTHOG_KEY` is missing, duplicate-`identify` prevention, `trackViewChange()` dedup, and proper reset on sign-out.
- Updated `frontend/src/App.tsx`:
  - Added a `useEffect` synced to `userProfile` to identify users across password login, OAuth token/code callbacks, FastAPI reload restore, and Convex session restore.
  - Emitted `auth_success` on OAuth callbacks (`oauth_token`, `oauth_google`).
  - Tracked `view_changed` on browser `hashchange` events via `trackViewChange()`.
- Added consistent `chat_query` tracking (`backend: 'fastapi' | 'convex'`, `surface: 'command_center' | 'floating_widget'`) in `CommandCenterView.tsx` and `FloatingChatWidget.tsx`.
- Tagged UI conflict events with `source: 'ui'` in `ConflictInboxView.tsx`.

### 3. Convex (`convex/`)
- Updated `convex/lib/posthog.ts` to read `POSTHOG_PROJECT_TOKEN ?? POSTHOG_API_KEY`, default `POSTHOG_PRIVACY_MODE` to `true`, and expose `captureAIGeneration(...)`.
- Instrumented `generateChatCompletionGemini` in `convex/lib/gemini.ts` and wired observability context from `convex/chat.ts`.
- Tagged server-side `conflict_approved` in `convex/execution.ts` with `source: "convex_server"`.
- Set `POSTHOG_PROJECT_TOKEN`, `POSTHOG_HOST`, and `POSTHOG_PRIVACY_MODE=true` on the local Convex dev deployment.

### 4. Templates & Deploy Configs
- Documented `POSTHOG_PROJECT_TOKEN`, `POSTHOG_HOST`, `POSTHOG_PRIVACY_MODE`, `VITE_POSTHOG_KEY`, and `VITE_POSTHOG_HOST` in `.env.example` and `DEPLOYMENT.md` (Convex backend + Cloudflare Pages frontend).

## Privacy Mode

`POSTHOG_PRIVACY_MODE` defaults to `true` across FastAPI and Convex, so only metadata (`$ai_model`, `$ai_provider`, `$ai_trace_id`, `$ai_session_id`, `$ai_span_name`, token counts, latency, HTTP status, stop reason) is sent. To capture full prompts and completions in `$ai_input` and `$ai_output_choices`, explicitly set `POSTHOG_PRIVACY_MODE=false`.

See [AI Observability privacy mode](https://posthog.com/docs/ai-observability/privacy-mode) for SDK privacy behavior.

## Verification Status

- `.venv` import, config loading, lifespan import, `capture_ai_generation()` privacy/non-privacy payload assertions, and real SDK (`disabled=True`) smoke test passed (`posthog==8.20.1`).
- Convex TypeScript check passed (`npx tsc --noEmit`).
- Frontend production build (`tsc -b && vite build`) passed (exit code 0, 1971 modules transformed).
- Live Gemini requests against PostHog Cloud were not sent automatically during setup; trigger a chat message in your running app and inspect **PostHog → AI Observability → Traces** and **Activity → Live Events** to confirm end-to-end delivery.
