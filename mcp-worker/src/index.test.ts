import test from "node:test";
import assert from "node:assert/strict";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createWorkerHandler } from "./index";

const SUPABASE_URL = "https://example-project.supabase.co";
const ISSUER = `${SUPABASE_URL}/auth/v1`;
const CONVEX_SITE_URL = "https://example-deployment.convex.site";

const env = { SUPABASE_URL, CONVEX_SITE_URL };
const ctx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

test("OPTIONS preflight returns CORS headers", async () => {
  const worker = createWorkerHandler();
  const res = await worker.fetch(
    new Request("https://decisions.workers.dev/mcp", {
      method: "OPTIONS",
      headers: { Origin: "https://claude.ai" },
    }),
    env,
    ctx,
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://claude.ai");
  assert.match(res.headers.get("Access-Control-Expose-Headers") ?? "", /WWW-Authenticate/);
});

test("Protected resource metadata returns issuer and resource URL", async () => {
  const worker = createWorkerHandler();
  const res = await worker.fetch(
    new Request("https://decisions.workers.dev/.well-known/oauth-protected-resource/mcp"),
    env,
    ctx,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.resource, "https://decisions.workers.dev/mcp");
  assert.deepEqual(body.authorization_servers, [ISSUER]);
});

test("Signed-out POST /mcp returns 401 with WWW-Authenticate resource_metadata", async () => {
  const worker = createWorkerHandler();
  const res = await worker.fetch(
    new Request("https://decisions.workers.dev/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    }),
    env,
    ctx,
  );
  assert.equal(res.status, 401);
  assert.equal(
    res.headers.get("WWW-Authenticate"),
    'Bearer resource_metadata="https://decisions.workers.dev/.well-known/oauth-protected-resource/mcp"',
  );
});

test("Rejects valid JWT missing OAuth client_id claim", async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "test-key-1";
  jwk.alg = "ES256";
  const jwks = createLocalJWKSet({ keys: [jwk] });

  const nonOAuthToken = await new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: "test-key-1" })
    .setIssuer(ISSUER)
    .setAudience("authenticated")
    .setSubject("user-123")
    .setExpirationTime("5m")
    .sign(privateKey);

  const worker = createWorkerHandler({ jwksResolver: jwks });
  const res = await worker.fetch(
    new Request("https://decisions.workers.dev/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${nonOAuthToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    }),
    env,
    ctx,
  );
  assert.equal(res.status, 401);
  assert.match(res.headers.get("WWW-Authenticate") ?? "", /invalid_token/);
});

test("Rejects JWT with wrong issuer", async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "test-key-2";
  jwk.alg = "ES256";
  const jwks = createLocalJWKSet({ keys: [jwk] });

  const badIssuerToken = await new SignJWT({ client_id: "claude-code" })
    .setProtectedHeader({ alg: "ES256", kid: "test-key-2" })
    .setIssuer("https://evil.example/auth/v1")
    .setAudience("authenticated")
    .setSubject("user-123")
    .setExpirationTime("5m")
    .sign(privateKey);

  const worker = createWorkerHandler({ jwksResolver: jwks });
  const res = await worker.fetch(
    new Request("https://decisions.workers.dev/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${badIssuerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    }),
    env,
    ctx,
  );
  assert.equal(res.status, 401);
});

test("Valid OAuth JWT lists find_decision and explain_why and forwards token to Convex", async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "test-key-3";
  jwk.alg = "ES256";
  const jwks = createLocalJWKSet({ keys: [jwk] });

  const validToken = await new SignJWT({ client_id: "claude-code" })
    .setProtectedHeader({ alg: "ES256", kid: "test-key-3" })
    .setIssuer(ISSUER)
    .setAudience("authenticated")
    .setSubject("user-alice")
    .setExpirationTime("5m")
    .sign(privateKey);

  const calls: Array<{ url: string; auth: string | null; body: unknown }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      auth: headers.get("Authorization"),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    if (url.endsWith("/mcp/find-decision")) {
      return Response.json({ topic: "auth", summary: "Moved to OAuth2", decisions: [] });
    }
    return Response.json({ repo: "org/app", file: "src/a.ts", line: 10, accessible: true, why: "PR #1" });
  };

  const worker = createWorkerHandler({ jwksResolver: jwks, fetchImpl: mockFetch });

  const listRes = await worker.fetch(
    new Request("https://decisions.workers.dev/mcp", {
      method: "POST",
      headers: {
        Host: "decisions.workers.dev",
        Origin: "https://claude.ai",
        Authorization: `Bearer ${validToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
    env,
    ctx,
  );
  assert.equal(listRes.status, 200);
  const listText = await listRes.text();
  assert.match(listText, /find_decision/);
  assert.match(listText, /explain_why/);

  const callRes = await worker.fetch(
    new Request("https://decisions.workers.dev/mcp", {
      method: "POST",
      headers: {
        Host: "decisions.workers.dev",
        Origin: "https://claude.ai",
        Authorization: `Bearer ${validToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "find_decision", arguments: { topic: "auth", repo: "org/app" } },
      }),
    }),
    env,
    ctx,
  );
  assert.equal(callRes.status, 200);
  const callText = await callRes.text();
  assert.match(callText, /Moved to OAuth2/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${CONVEX_SITE_URL}/mcp/find-decision`);
  assert.equal(calls[0].auth, `Bearer ${validToken}`);
  assert.deepEqual(calls[0].body, { topic: "auth", repo: "org/app" });

  const explainRes = await worker.fetch(
    new Request("https://decisions.workers.dev/mcp", {
      method: "POST",
      headers: {
        Host: "decisions.workers.dev",
        Origin: "https://chatgpt.com",
        Authorization: `Bearer ${validToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "explain_why", arguments: { repo: "org/app", file: "src/a.ts", line: 10 } },
      }),
    }),
    env,
    ctx,
  );
  assert.equal(explainRes.status, 200);
  const explainText = await explainRes.text();
  assert.match(explainText, /PR #1/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, `${CONVEX_SITE_URL}/mcp/explain-why`);
  assert.deepEqual(calls[1].body, { repo: "org/app", file: "src/a.ts", line: 10 });
});
