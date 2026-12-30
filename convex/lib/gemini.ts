import { captureAIGeneration } from "./posthog";

export async function embedTextGemini(text: string, dimensions = 768): Promise<number[]> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (apiKey) {
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "models/gemini-embedding-001",
            content: { parts: [{ text: text.slice(0, 8000) }] },
            outputDimensionality: dimensions,
          }),
        },
      );
      if (resp.ok) {
        const data = (await resp.json()) as { embedding?: { values?: number[] } };
        const values = data.embedding?.values;
        if (Array.isArray(values) && values.length > 0) {
          return normalizeVector(values);
        }
      }
    } catch (err) {
      console.warn("[Gemini] embedContent failed, using deterministic hash fallback:", err);
    }
  }
  return deterministicHashEmbed(text, dimensions);
}

export interface GeminiObservabilityContext {
  distinctId?: string;
  sessionId?: string;
  spanName?: string;
}

export async function generateChatCompletionGemini(
  systemPrompt: string,
  userMessage: string,
  observability?: GeminiObservabilityContext,
): Promise<string | null> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const traceId =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : `trace-${Date.now()}`;
  const startedAt = Date.now();
  const TOTAL_BUDGET_MS = 12_000;
  const PER_MODEL_TIMEOUT_MS = 6_000;

  for (const model of ["gemini-3.1-flash-lite-preview", "gemini-2.5-flash", "gemini-2.0-flash"]) {
    const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt);
    if (remaining <= 500) break;

    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      Math.min(PER_MODEL_TIMEOUT_MS, remaining),
    );
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: "user", parts: [{ text: userMessage }] }],
          }),
        },
      );
      clearTimeout(timeoutId);
      if (resp.ok) {
        const data = (await resp.json()) as {
          candidates?: Array<{
            content?: { parts?: Array<{ text?: string }> };
            finishReason?: string;
          }>;
          usageMetadata?: {
            promptTokenCount?: number;
            candidatesTokenCount?: number;
          };
        };
        const candidate = data.candidates?.[0];
        const text = candidate?.content?.parts?.[0]?.text;
        if (text) {
          await captureAIGeneration({
            traceId,
            model,
            provider: "gemini",
            distinctId: observability?.distinctId,
            sessionId: observability?.sessionId,
            spanName: observability?.spanName ?? "convex_chat_completion",
            latencySeconds: (Date.now() - startedAt) / 1000,
            httpStatus: resp.status,
            inputTokens: data.usageMetadata?.promptTokenCount,
            outputTokens: data.usageMetadata?.candidatesTokenCount,
            stopReason: candidate?.finishReason,
            aiInput: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userMessage },
            ],
            aiOutputChoices: [{ role: "assistant", content: text }],
          });
          return text;
        }
      }
    } catch {
      clearTimeout(timeoutId);
      // try next model in cascade
    }
  }
  return null;
}

function normalizeVector(vec: number[]): number[] {
  const norm = Math.sqrt(vec.reduce((acc, x) => acc + x * x, 0));
  if (norm <= 0) return vec;
  return vec.map((x) => Math.round((x / norm) * 1e6) / 1e6);
}

function deterministicHashEmbed(text: string, dims: number): number[] {
  const vec = new Array<number>(dims).fill(0);
  const tokens = text.toLowerCase().match(/\w+/g) ?? [];
  for (const token of tokens) {
    let h = 2166136261;
    for (let i = 0; i < token.length; i++) {
      h ^= token.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    vec[Math.abs(h) % dims] += 1 + token.length / 10;
  }
  return normalizeVector(vec);
}
