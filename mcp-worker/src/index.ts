import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";
import { explainWhy, findDecision, type WorkerEnv } from "./retrieval";

type JwksResolver = JWTVerifyGetKey;

const jwksCache = new Map<string, JwksResolver>();

function getJwks(issuer: string): JwksResolver {
  let cached = jwksCache.get(issuer);
  if (!cached) {
    cached = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
    jwksCache.set(issuer, cached);
  }
  return cached;
}

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin") ?? "*";
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Accept, Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version",
  };
}

function withCors(response: Response, req: Request): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(req))) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function logEvent(level: "info" | "warn" | "error", event: string, meta: Record<string, unknown>) {
  const payload = JSON.stringify({ level, event, ts: new Date().toISOString(), ...meta });
  if (level === "error") console.error(payload);
  else if (level === "warn") console.warn(payload);
  else console.log(payload);
}

export interface VerifyOptions {
  jwksResolver?: JwksResolver;
  fetchImpl?: typeof fetch;
}

export function createWorkerHandler(options: VerifyOptions = {}) {
  return {
    async fetch(req: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(req.url);
      const issuer = `${env.SUPABASE_URL.replace(/\/$/, "")}/auth/v1`;
      const metaPath = "/.well-known/oauth-protected-resource/mcp";

      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders(req) });
      }

      if (url.pathname === metaPath || url.pathname === "/.well-known/oauth-protected-resource") {
        return Response.json(
          {
            resource: `${url.origin}/mcp`,
            authorization_servers: [issuer],
            bearer_methods_supported: ["header"],
          },
          { headers: corsHeaders(req) },
        );
      }

      if (url.pathname !== "/mcp") {
        return new Response("Not found", { status: 404, headers: corsHeaders(req) });
      }

      const authHeader = req.headers.get("Authorization") ?? "";
      const match = authHeader.match(/^Bearer\s+(.+)$/i);
      if (!match) {
        logEvent("warn", "mcp_auth_missing", { path: url.pathname, method: req.method });
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            ...corsHeaders(req),
            "WWW-Authenticate": `Bearer resource_metadata="${url.origin}${metaPath}"`,
          },
        });
      }

      const rawToken = match[1].trim();
      let userId: string;
      let clientId: string;
      try {
        const jwks = options.jwksResolver ?? getJwks(issuer);
        const { payload } = await jwtVerify(rawToken, jwks, {
          issuer,
          audience: "authenticated",
        });
        if (typeof payload.client_id !== "string" || typeof payload.sub !== "string") {
          throw new Error("Token is missing OAuth client_id or sub claim.");
        }
        userId = payload.sub;
        clientId = payload.client_id;
      } catch (err) {
        logEvent("warn", "mcp_auth_invalid", {
          path: url.pathname,
          reason: err instanceof Error ? err.message : "verify_failed",
        });
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            ...corsHeaders(req),
            "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${url.origin}${metaPath}"`,
          },
        });
      }

      logEvent("info", "mcp_request", { method: req.method, userId, clientId });

      const mcpResponse = await createMcpHandler(
        () => {
          const server = new McpServer({ name: "decisions", version: "0.1.0" });

          server.registerTool(
            "find_decision",
            {
              description:
                "Find why a decision was made across live Slack search, GitHub, and docs accessible to the signed-in user, with sources.",
              inputSchema: {
                topic: z
                  .string()
                  .min(1)
                  .max(300)
                  .describe("Decision topic, feature, or question to investigate"),
                repo: z
                  .string()
                  .regex(/^[^/\s]+\/[^/\s]+$/, "Expected 'owner/repo' format")
                  .optional()
                  .describe("Optional GitHub repository filter in owner/repo format"),
              },
            },
            async ({ topic, repo }) => ({
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    await findDecision(env, rawToken, topic, repo, options.fetchImpl),
                  ),
                },
              ],
            }),
          );

          server.registerTool(
            "explain_why",
            {
              description:
                "Explain why a specific line in a GitHub repository file exists by correlating blame/commits, PRs, Slack threads, and recorded decisions accessible to the signed-in user.",
              inputSchema: {
                repo: z
                  .string()
                  .regex(/^[^/\s]+\/[^/\s]+$/, "Expected 'owner/repo' format")
                  .describe("GitHub repository in owner/repo format"),
                file: z.string().min(1).max(500).describe("Path to file inside the repository"),
                line: z.number().int().positive().describe("1-indexed line number to explain"),
              },
            },
            async ({ repo, file, line }) => ({
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    await explainWhy(env, rawToken, repo, file, line, options.fetchImpl),
                  ),
                },
              ],
            }),
          );

          return server;
        },
        {
          corsOptions: false,
          allowedOriginHostnames: [
            url.hostname,
            "claude.ai",
            "chatgpt.com",
            "chat.openai.com",
            "cursor.sh",
            "localhost",
            "127.0.0.1",
          ],
        },
      )(req, env, ctx);

      return withCors(mcpResponse, req);
    },
  } satisfies ExportedHandler<WorkerEnv>;
}

export default createWorkerHandler();
