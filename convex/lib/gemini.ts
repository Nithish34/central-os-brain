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

export async function generateChatCompletionGemini(
  systemPrompt: string,
  userMessage: string,
): Promise<string | null> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  for (const model of ["gemini-3.1-flash-lite-preview", "gemini-2.5-flash", "gemini-2.0-flash"]) {
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: "user", parts: [{ text: userMessage }] }],
          }),
        },
      );
      if (resp.ok) {
        const data = (await resp.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) return text;
      }
    } catch {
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
