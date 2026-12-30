export interface WorkerEnv {
  SUPABASE_URL: string;
  CONVEX_SITE_URL: string;
}

export async function callConvexMcpEndpoint<T>(
  env: WorkerEnv,
  path: "/mcp/find-decision" | "/mcp/explain-why",
  bearerToken: string,
  payload: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const baseUrl = env.CONVEX_SITE_URL.replace(/\/$/, "");
  const resp = await fetchImpl(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bearerToken}`,
    },
    body: JSON.stringify(payload),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`Upstream Convex ${path} failed (${resp.status}): ${text.slice(0, 240)}`);
  }

  return (await resp.json()) as T;
}

export async function findDecision(
  env: WorkerEnv,
  bearerToken: string,
  topic: string,
  repo?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  return await callConvexMcpEndpoint(
    env,
    "/mcp/find-decision",
    bearerToken,
    repo ? { topic, repo } : { topic },
    fetchImpl,
  );
}

export async function explainWhy(
  env: WorkerEnv,
  bearerToken: string,
  repo: string,
  file: string,
  line: number,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  return await callConvexMcpEndpoint(
    env,
    "/mcp/explain-why",
    bearerToken,
    { repo, file, line },
    fetchImpl,
  );
}
