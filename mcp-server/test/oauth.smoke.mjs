// Smoke test for the self-contained OAuth layer. Run: `node test/oauth.smoke.mjs`.
// Spins up a fake internalApi (/api/v1/api-keys/resolve) and a tiny HTTP server that
// mounts handleOAuthRoute + authMiddlewareForJsonRpc, then drives the real flow:
// register -> authorize -> token (PKCE) -> authenticated call -> refresh -> revoke.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createServer } from "node:http";

let revoked = false;
const fakeInternal = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const { token } = raw ? JSON.parse(raw) : {};
    const send = (s, b) => {
      res.writeHead(s, { "Content-Type": "application/json" });
      res.end(JSON.stringify(b));
    };
    if (req.url === "/api/v1/api-keys/resolve" && token === "acy_live_tier3_good" && !revoked) {
      return send(200, { accountId: "acct-1", tier: "tier-3", keyId: "key-1" });
    }
    send(401, { code: revoked ? "revoked_api_key" : "invalid_api_key" });
  });
});
await new Promise((r) => fakeInternal.listen(0, "127.0.0.1", r));

process.env.RENEW_WEST_INTERNAL_API_URL = `http://127.0.0.1:${fakeInternal.address().port}`;
process.env.RENEW_WEST_INTERNAL_API_AUDIENCE = "test";
process.env.MCP_IP_HASH_SALT = "smoke";
process.env.MCP_OAUTH_SECRET = "x".repeat(40);
process.env.MCP_PUBLIC_URL = "https://mcp.example.test";

const { handleOAuthRoute } = await import("../src/oauth.js");
const { authMiddlewareForJsonRpc } = await import("../src/middleware/auth.js");

const app = createServer(async (req, res) => {
  if (await handleOAuthRoute(req, res)) return;
  if (req.url === "/mcp") {
    const out = await authMiddlewareForJsonRpc(req, res);
    if (!out.proceed) return;
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ tier: req.auth.tier, accountId: req.auth.accountId }));
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => app.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${app.address().port}`;

const form = (o) => new URLSearchParams(o).toString();
const post = (path, body, type = "application/x-www-form-urlencoded") =>
  fetch(base + path, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": type },
    body: type.includes("json") ? JSON.stringify(body) : form(body)
  });
const callMcp = (headers = {}) => fetch(base + "/mcp", { method: "POST", headers, body: "{}" });

const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const verifier = crypto.randomBytes(32).toString("base64url");
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const ctx = {};

test("metadata documents advertise the endpoints", async () => {
  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
  assert.equal(prm.resource, "https://mcp.example.test/mcp");
  const asm = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(asm.token_endpoint, "https://mcp.example.test/oauth/token");
  assert.deepEqual(asm.code_challenge_methods_supported, ["S256"]);
});

test("registration rejects non-allowlisted redirect hosts", async () => {
  const r = await post("/oauth/register", { redirect_uris: ["https://evil.example/cb"] }, "application/json");
  assert.equal(r.status, 400);
});

test("registration issues a stateless client_id", async () => {
  const r = await post("/oauth/register", { redirect_uris: [REDIRECT], client_name: "ChatGPT" }, "application/json");
  assert.equal(r.status, 201);
  ctx.clientId = (await r.json()).client_id;
  assert.ok(ctx.clientId.length > 20);
});

const authParams = (extra = {}) => ({
  client_id: ctx.clientId,
  redirect_uri: REDIRECT,
  state: "st8",
  code_challenge: challenge,
  ...extra
});

test("authorize page renders and refuses unknown redirect_uri", async () => {
  const q = new URLSearchParams({ response_type: "code", code_challenge_method: "S256", ...authParams() });
  const ok = await fetch(`${base}/oauth/authorize?${q}`);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /Connect ChatGPT to Aclymate/);
  q.set("redirect_uri", "https://chatgpt.com/other");
  assert.equal((await fetch(`${base}/oauth/authorize?${q}`)).status, 400);
});

test("a bad API key re-renders the form with an error", async () => {
  const r = await post("/oauth/authorize", { ...authParams(), api_key: "acy_live_tier3_nope" });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /not recognized/);
});

test("a good key redirects with code + state", async () => {
  const r = await post("/oauth/authorize", { ...authParams(), api_key: "acy_live_tier3_good" });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get("location"));
  assert.equal(loc.origin + loc.pathname, REDIRECT);
  assert.equal(loc.searchParams.get("state"), "st8");
  ctx.code = loc.searchParams.get("code");
});

test("token rejects a wrong PKCE verifier", async () => {
  const r = await post("/oauth/token", {
    grant_type: "authorization_code", code: ctx.code, client_id: ctx.clientId,
    redirect_uri: REDIRECT, code_verifier: "wrong"
  });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, "invalid_grant");
});

test("token exchange succeeds once, then the code is spent", async () => {
  const body = {
    grant_type: "authorization_code", code: ctx.code, client_id: ctx.clientId,
    redirect_uri: REDIRECT, code_verifier: verifier
  };
  const r = await post("/oauth/token", body);
  assert.equal(r.status, 200);
  const t = await r.json();
  assert.equal(t.token_type, "Bearer");
  assert.ok(t.access_token.startsWith("aoat_"));
  ctx.access = t.access_token;
  ctx.refresh = t.refresh_token;
  assert.equal((await post("/oauth/token", body)).status, 400);
});

test("/mcp accepts the OAuth access token as the underlying account", async () => {
  const r = await callMcp({ Authorization: `Bearer ${ctx.access}` });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { tier: "tier-3", accountId: "acct-1" });
});

test("a forged access token gets a real 401 with WWW-Authenticate", async () => {
  const r = await callMcp({ Authorization: "Bearer aoat_forged" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate"), /resource_metadata="https:\/\/mcp\.example\.test\/\.well-known\/oauth-protected-resource"/);
});

test("raw API keys and anonymous calls still work as before", async () => {
  const raw = await callMcp({ Authorization: "Bearer acy_live_tier3_good" });
  assert.equal((await raw.json()).accountId, "acct-1");
  const anon = await callMcp();
  assert.deepEqual(await anon.json(), { tier: "tier-1", accountId: null });
});

test("MCP_OAUTH_CHALLENGE_UA challenges matching anonymous callers only", async () => {
  process.env.MCP_OAUTH_CHALLENGE_UA = "openai-mcp";
  try {
    assert.equal((await callMcp({ "User-Agent": "openai-mcp/1.0" })).status, 401);
    assert.equal((await callMcp({ "User-Agent": "other" })).status, 200);
    assert.equal(
      (await callMcp({ "User-Agent": "openai-mcp/1.0", Authorization: `Bearer ${ctx.access}` })).status,
      200
    );
  } finally {
    delete process.env.MCP_OAUTH_CHALLENGE_UA;
  }
});

test("refresh issues new tokens, and fails once the key is revoked", async () => {
  const r = await post("/oauth/token", { grant_type: "refresh_token", refresh_token: ctx.refresh, client_id: ctx.clientId });
  assert.equal(r.status, 200);
  const t = await r.json();
  assert.ok(t.access_token.startsWith("aoat_"));
  revoked = true;
  const again = await post("/oauth/token", { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: ctx.clientId });
  assert.equal(again.status, 400);
  assert.equal((await again.json()).error, "invalid_grant");
  // An already-issued access token also dies with the key (resolver is re-run per call).
  assert.equal((await (await callMcp({ Authorization: `Bearer ${t.access_token}` })).json()).error?.data?.aclymate_code, "revoked_api_key");
});

test("routes 404 when MCP_OAUTH_SECRET is unset (feature off)", async () => {
  const saved = process.env.MCP_OAUTH_SECRET;
  delete process.env.MCP_OAUTH_SECRET;
  try {
    assert.equal((await fetch(`${base}/.well-known/oauth-authorization-server`)).status, 404);
  } finally {
    process.env.MCP_OAUTH_SECRET = saved;
  }
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}
app.close();
fakeInternal.close();
console.log(failed ? `\n${failed} failed` : `\nall ${tests.length} passed`);
process.exit(failed ? 1 : 0);
