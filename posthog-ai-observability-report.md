# PostHog AI Observability setup

## What changed

- Selected the **manual-capture** integration because the production application calls the Gemini REST API directly through `httpx`; no vendor LLM SDK wraps the production generation path.
- Added `posthog~=8.0` to `requirements.txt` without changing any existing dependency versions.
- Added optional `POSTHOG_PROJECT_TOKEN` and `POSTHOG_HOST` settings to the FastAPI configuration and configured both in the project `.env`.
- Instrumented `fast_api_server/app/services/layer2_intelligence/nlp_chat_engine.py` to send a `$ai_generation` event after each successful Gemini REST response via `capture_ai()`.
- Propagated the existing chat `session_id` as `$ai_session_id`, creates one UUID trace per chat turn as `$ai_trace_id`, and uses the authenticated application's existing user ID as the PostHog distinct ID when one is available. Unauthenticated requests remain anonymous.
- Captured Gemini model, provider, input and output messages, token counts when returned by Gemini, latency, HTTP status, temperature, maximum output tokens, and finish reason. The existing autonomous action path is not registered as an LLM tool with Gemini, so no `$ai_span` events were added.
- Added `.posthog-wizard-cache/.posthog-ai.json` for downstream Wizard handoff.

## How to verify

1. Install the newly declared Python dependency in the deployment/runtime environment from `requirements.txt`.
2. With a configured Gemini key, send a chat message to `POST /api/v1/chat` (or the compatibility route `POST /api/chat`). Send a second message with the returned `session_id`.
3. In PostHog, open **AI Observability → Traces** and inspect the newest trace.
4. Confirm that each request produces one Gemini generation, each request has a unique trace ID, and both turns share the same AI session ID. For authenticated requests, confirm the generation is attributed to the application's user ID.

## Verification status

- Python compilation passed for the changed FastAPI settings, chat endpoint, and Gemini service modules.
- The local virtual environment does not yet contain the newly declared `posthog` package, so an import/runtime verification could not be run without installing dependencies. No Gemini request was made by the Wizard. The integration is **wired but not runtime-verified**.

## Privacy mode

`privacy_mode=False` is set on the PostHog client in `fast_api_server/app/services/layer2_intelligence/nlp_chat_engine.py`. The manual capture payload therefore includes the Gemini system prompt, conversation messages, and completion text in `$ai_input` and `$ai_output_choices`.

Before sending prompts or completions that must not be stored in PostHog, change this application path to omit those content properties from the manual `capture_ai()` payload (and review any custom payload fields). Manual capture sends the supplied properties directly; changing the SDK privacy setting alone should not be treated as retroactively removing custom payload data or historical events.

See [AI Observability privacy mode](https://posthog.com/docs/ai-observability/privacy-mode) for the behavior of SDK-supported privacy controls.
