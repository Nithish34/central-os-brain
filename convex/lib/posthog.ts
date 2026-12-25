function getPostHogConfig(): { apiKey: string; host: string; privacyMode: boolean } | null {
  const apiKey = process.env.POSTHOG_PROJECT_TOKEN ?? process.env.POSTHOG_API_KEY;
  if (!apiKey) return null;
  const host = (process.env.POSTHOG_HOST ?? "https://us.i.posthog.com").replace(/\/$/, "");
  const privacyMode = (process.env.POSTHOG_PRIVACY_MODE ?? "true").toLowerCase() !== "false";
  return { apiKey, host, privacyMode };
}

export async function captureServerEvent(
  distinctId: string,
  event: string,
  properties: Record<string, unknown> = {},
): Promise<void> {
  const cfg = getPostHogConfig();
  if (!cfg) return;

  try {
    await fetch(`${cfg.host}/capture/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: cfg.apiKey,
        event,
        distinct_id: distinctId,
        properties,
        timestamp: new Date().toISOString(),
      }),
    });
  } catch (err) {
    console.warn("[PostHog] captureServerEvent failed:", err);
  }
}

export interface AIGenerationPayload {
  traceId: string;
  model: string;
  provider?: string;
  distinctId?: string;
  sessionId?: string;
  spanName?: string;
  latencySeconds?: number;
  httpStatus?: number;
  inputTokens?: number;
  outputTokens?: number;
  stopReason?: string;
  aiInput?: Array<{ role: string; content: string }>;
  aiOutputChoices?: Array<{ role: string; content: string }>;
}

export async function captureAIGeneration(payload: AIGenerationPayload): Promise<void> {
  const cfg = getPostHogConfig();
  if (!cfg) return;

  const properties: Record<string, unknown> = {
    $ai_trace_id: payload.traceId,
    $ai_model: payload.model,
    $ai_provider: payload.provider ?? "gemini",
  };
  if (payload.sessionId) properties.$ai_session_id = payload.sessionId;
  if (payload.spanName) properties.$ai_span_name = payload.spanName;
  if (payload.latencySeconds !== undefined) properties.$ai_latency = payload.latencySeconds;
  if (payload.httpStatus !== undefined) properties.$ai_http_status = payload.httpStatus;
  if (payload.inputTokens !== undefined) properties.$ai_input_tokens = payload.inputTokens;
  if (payload.outputTokens !== undefined) properties.$ai_output_tokens = payload.outputTokens;
  if (payload.stopReason !== undefined) properties.$ai_stop_reason = payload.stopReason;

  // Omit prompt and completion text unless POSTHOG_PRIVACY_MODE is explicitly set to "false".
  if (!cfg.privacyMode) {
    if (payload.aiInput) properties.$ai_input = payload.aiInput;
    if (payload.aiOutputChoices) properties.$ai_output_choices = payload.aiOutputChoices;
  }

  const distinctId =
    payload.distinctId ?? `anon-${typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : Date.now()}`;

  await captureServerEvent(distinctId, "$ai_generation", properties);
}
