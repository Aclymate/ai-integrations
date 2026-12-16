import crypto from "node:crypto";
import { resolveApiKey } from "./internalApi.js";

// Self-contained OAuth 2.1 authorization server for the hosted /mcp endpoint, so
// OAuth-only clients (ChatGPT, the Gemini app) can connect. There is no separate
// identity provider: the consent step is "paste your Aclymate API key", and the key
// is validated by the same internalApi resolver the Bearer path already uses.
//
// STATELESS by design (Cloud Run runs many instances, no shared store): codes,
// access tokens, refresh tokens and client ids are AES-256-GCM sealed blobs. An
// access/refresh token carries the underlying API key, and every request still
// goes through resolveApiKey, so revoking the key revokes every OAuth token.
//
// Disabled (all routes 404, no behavior change) unless MCP_OAUTH_SECRET is set.

const ACCESS_PREFIX = "aoat_";
const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_S = 30 * 24 * 60 * 60;
const CODE_TTL_S = 120;
const MIN_SECRET_LENGTH = 32;
const SCOPE = "mcp";

const DEFAULT_REDIRECT_HOSTS = [
  "chatgpt.com",
  "chat.openai.com",
  "platform.openai.com",
  "claude.ai",
  "claude.com",
  "gemini.google.com"
];

const getSecret = () => process.env.MCP_OAUTH_SECRET || "";
const isOAuthEnabled = () => getSecret().length >= MIN_SECRET_LENGTH;
const getIssuer = () =>
  (process.env.MCP_PUBLIC_URL || "https://mcp.aclymate.com").replace(/\/$/, "");

const deriveKey = () =>
  crypto.createHash("sha256").update(`aclymate-mcp-oauth::${getSecret()}`).digest();

const b64u = (buf) => Buffer.from(buf).toString("base64url");

const seal = (type, payload, ttlSeconds) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveKey(), iv);
  const body = JSON.stringify({
    t: type,
    exp: ttlSeconds ? Math.floor(Date.now() / 1000) + ttlSeconds : null,
    ...payload
  });
  const ct = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
  return b64u(Buffer.concat([iv, cipher.getAuthTag(), ct]));
};

const open = (type, token) => {
  try {
    const raw = Buffer.from(String(token), "base64url");
    if (raw.length < 29) {
      return null;
    }
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      deriveKey(),
      raw.subarray(0, 12)
    );
    decipher.setAuthTag(raw.subarray(12, 28));
    const body = JSON.parse(
      Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString(
        "utf8"
      )
    );
    if (body.t !== type) {
      return null;
    }
    if (body.exp && body.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return body;
  } catch {
    return null;
  }
};

// ---- Bearer exchange (used by middleware/auth.js) -------------------------

const isOAuthAccessToken = (token) =>
  typeof token === "string" && token.startsWith(ACCESS_PREFIX);

// Returns the underlying API key, or null when the token is forged/expired.
const resolveAccessTokenToApiKey = (token) => {
  if (!isOAuthEnabled() || !isOAuthAccessToken(token)) {
    return null;
  }
  const payload = open("access", token.slice(ACCESS_PREFIX.length));
  return payload?.key || null;
};

const buildWwwAuthenticate = (errorCode) =>
  `Bearer resource_metadata="${getIssuer()}/.well-known/oauth-protected-resource"` +
  (errorCode ? `, error="${errorCode}"` : "");

// ---- helpers --------------------------------------------------------------

const json = (res, status, body, extraHeaders = {}) => {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    ...extraHeaders
  });
  res.end(JSON.stringify(body));
};

const oauthError = (res, status, error, description) =>
  json(res, status, { error, error_description: description });

const readRaw = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

const readParams = async (req) => {
  const raw = await readRaw(req);
  const type = (req.headers["content-type"] || "").toLowerCase();
  if (type.includes("application/json")) {
    return raw ? JSON.parse(raw) : {};
  }
  return Object.fromEntries(new URLSearchParams(raw));
};

const escapeHtml = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

const allowedRedirectHosts = () => [
  ...DEFAULT_REDIRECT_HOSTS,
  ...(process.env.MCP_OAUTH_REDIRECT_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
];

const isAllowedRedirectUri = (uri) => {
  let u;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash) {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") {
    return true;
  }
  if (u.protocol !== "https:") {
    return false;
  }
  // Exact host match only. Suffix matching would admit user-hosted subdomains (e.g.
  // sites.google.com), letting an attacker register a client whose redirect they own.
  return allowedRedirectHosts().includes(host);
};

// ---- metadata -------------------------------------------------------------

const protectedResourceMetadata = () => ({
  resource: `${getIssuer()}/mcp`,
  authorization_servers: [getIssuer()],
  bearer_methods_supported: ["header"],
  scopes_supported: [SCOPE]
});

const authorizationServerMetadata = () => ({
  issuer: getIssuer(),
  authorization_endpoint: `${getIssuer()}/oauth/authorize`,
  token_endpoint: `${getIssuer()}/oauth/token`,
  registration_endpoint: `${getIssuer()}/oauth/register`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
  scopes_supported: [SCOPE]
});

// ---- dynamic client registration (stateless) ------------------------------

const handleRegister = async (req, res) => {
  let body;
  try {
    body = await readParams(req);
  } catch {
    return oauthError(res, 400, "invalid_client_metadata", "Invalid JSON body.");
  }
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  if (!uris.length || !uris.every(isAllowedRedirectUri)) {
    return oauthError(
      res,
      400,
      "invalid_redirect_uri",
      "redirect_uris must be https URLs on an allowed client host."
    );
  }
  const clientName = String(body.client_name || "MCP client").slice(0, 80);
  const clientId = seal("client", { ru: uris, cn: clientName }, null);
  json(res, 201, {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none"
  });
};

// ---- authorize ------------------------------------------------------------

const FIELDS = ["client_id", "redirect_uri", "state", "code_challenge"];

const renderConsent = (res, params, clientName, error) => {
  const redirectHost = (() => {
    try {
      return new URL(params.redirect_uri).host;
    } catch {
      return "";
    }
  })();
  const hidden = FIELDS.map(
    (f) =>
      `<input type="hidden" name="${f}" value="${escapeHtml(params[f] || "")}">`
  ).join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to Aclymate</title>
<style>
body{font-family:system-ui,sans-serif;background:#f4f6f5;margin:0;display:grid;place-items:center;min-height:100vh}
main{background:#fff;max-width:420px;width:92%;padding:28px;border-radius:14px;box-shadow:0 2px 14px rgba(0,0,0,.08)}
h1{font-size:20px;margin:0 0 8px}p{color:#444;font-size:14px;line-height:1.5}
input[type=password]{width:100%;box-sizing:border-box;padding:10px;font:14px monospace;border:1px solid #bbb;border-radius:8px}
button{margin-top:14px;width:100%;padding:11px;border:0;border-radius:8px;background:#2e9b5f;color:#fff;font-size:15px;cursor:pointer}
.err{color:#b3261e;font-size:14px}
</style></head><body><main>
<h1>Connect ${escapeHtml(clientName)} to Aclymate</h1>
<p>This app will return to <b>${escapeHtml(redirectHost)}</b>. If that is not the app you started from, close this page.</p>
<p>Paste your Aclymate API key to let this app read your account's emissions data. You can revoke access anytime by revoking the key in Aclymate.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/oauth/authorize" autocomplete="off">
${hidden}
<input type="password" name="api_key" placeholder="acy_live_tier3_..." required autofocus>
<button type="submit">Authorize</button>
</form></main></body></html>`;
  res.writeHead(error ? 400 : 200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer"
  });
  res.end(html);
};

const validateAuthorizeParams = (params) => {
  const client = open("client", params.client_id);
  if (!client) {
    return { error: "Unknown client." };
  }
  if (!client.ru.includes(params.redirect_uri)) {
    return { error: "redirect_uri does not match the registered client." };
  }
  if (!params.code_challenge) {
    return { error: "PKCE (code_challenge, S256) is required." };
  }
  return { client };
};

const handleAuthorizeGet = (req, res, url) => {
  const params = Object.fromEntries(url.searchParams);
  if (params.response_type !== "code" || (params.code_challenge_method || "S256") !== "S256") {
    return oauthError(res, 400, "invalid_request", "response_type=code and S256 PKCE required.");
  }
  const { client, error } = validateAuthorizeParams(params);
  if (error) {
    return oauthError(res, 400, "invalid_request", error);
  }
  renderConsent(res, params, client.cn);
};

const redirectWith = (res, base, query) => {
  const u = new URL(base);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== "") {
      u.searchParams.set(k, v);
    }
  }
  res.writeHead(302, { Location: u.toString(), "Cache-Control": "no-store" });
  res.end();
};

const handleAuthorizePost = async (req, res) => {
  let params;
  try {
    params = await readParams(req);
  } catch {
    return oauthError(res, 400, "invalid_request", "Bad form body.");
  }
  const { client, error } = validateAuthorizeParams(params);
  if (error) {
    return oauthError(res, 400, "invalid_request", error);
  }
  const apiKey = String(params.api_key || "").trim();
  const result = apiKey ? await resolveApiKey(apiKey) : { ok: false, kind: "denied" };
  if (!result.ok) {
    const msg =
      result.kind === "outage"
        ? "Aclymate is temporarily unavailable. Please try again."
        : "That API key was not recognized or has been revoked.";
    return renderConsent(res, params, client.cn, msg);
  }
  const code = seal(
    "code",
    {
      key: apiKey,
      cid: params.client_id,
      ru: params.redirect_uri,
      cc: params.code_challenge,
      n: crypto.randomUUID()
    },
    CODE_TTL_S
  );
  redirectWith(res, params.redirect_uri, { code, state: params.state });
};

// ---- token ----------------------------------------------------------------

// Best-effort single use of auth codes per instance (the 120s TTL + PKCE are the
// real guard across instances).
const usedCodes = new Map();
const markCodeUsed = (nonce) => {
  const now = Date.now();
  for (const [k, exp] of usedCodes) {
    if (exp < now) {
      usedCodes.delete(k);
    }
  }
  if (usedCodes.has(nonce)) {
    return false;
  }
  usedCodes.set(nonce, now + CODE_TTL_S * 1000);
  return true;
};

const issueTokens = (key, clientId) => ({
  access_token: ACCESS_PREFIX + seal("access", { key }, ACCESS_TTL_S),
  token_type: "Bearer",
  expires_in: ACCESS_TTL_S,
  refresh_token: seal("refresh", { key, cid: clientId }, REFRESH_TTL_S),
  scope: SCOPE
});

const handleToken = async (req, res) => {
  let p;
  try {
    p = await readParams(req);
  } catch {
    return oauthError(res, 400, "invalid_request", "Bad request body.");
  }
  if (p.grant_type === "authorization_code") {
    const code = open("code", p.code);
    if (!code || code.cid !== p.client_id || code.ru !== p.redirect_uri) {
      return oauthError(res, 400, "invalid_grant", "Invalid or expired code.");
    }
    const challenge = b64u(
      crypto.createHash("sha256").update(String(p.code_verifier || "")).digest()
    );
    if (!p.code_verifier || challenge !== code.cc) {
      return oauthError(res, 400, "invalid_grant", "PKCE verification failed.");
    }
    if (!markCodeUsed(code.n)) {
      return oauthError(res, 400, "invalid_grant", "Code already used.");
    }
    return json(res, 200, issueTokens(code.key, code.cid));
  }
  if (p.grant_type === "refresh_token") {
    const refresh = open("refresh", p.refresh_token);
    if (!refresh || (p.client_id && refresh.cid !== p.client_id)) {
      return oauthError(res, 400, "invalid_grant", "Invalid or expired refresh token.");
    }
    // Re-check the key so a revoked key can't keep minting tokens.
    const result = await resolveApiKey(refresh.key);
    if (!result.ok) {
      return result.kind === "outage"
        ? oauthError(res, 503, "temporarily_unavailable", "Try again shortly.")
        : oauthError(res, 400, "invalid_grant", "The API key is no longer valid.");
    }
    return json(res, 200, issueTokens(refresh.key, refresh.cid));
  }
  oauthError(res, 400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
};

// ---- router ---------------------------------------------------------------

// Returns true when the request was handled.
const handleOAuthRoute = async (req, res) => {
  if (!isOAuthEnabled()) {
    return false;
  }
  const url = new URL(req.url, getIssuer());
  const path = url.pathname;
  const m = req.method;

  if (m === "OPTIONS" && (path.startsWith("/oauth/") || path.startsWith("/.well-known/"))) {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version"
    });
    res.end();
    return true;
  }
  if (m === "GET" && path.startsWith("/.well-known/oauth-protected-resource")) {
    json(res, 200, protectedResourceMetadata());
    return true;
  }
  if (m === "GET" && path.startsWith("/.well-known/oauth-authorization-server")) {
    json(res, 200, authorizationServerMetadata());
    return true;
  }
  if (m === "POST" && path === "/oauth/register") {
    await handleRegister(req, res);
    return true;
  }
  if (m === "GET" && path === "/oauth/authorize") {
    handleAuthorizeGet(req, res, url);
    return true;
  }
  if (m === "POST" && path === "/oauth/authorize") {
    await handleAuthorizePost(req, res);
    return true;
  }
  if (m === "POST" && path === "/oauth/token") {
    await handleToken(req, res);
    return true;
  }
  return false;
};

export {
  ACCESS_PREFIX,
  isOAuthEnabled,
  isOAuthAccessToken,
  resolveAccessTokenToApiKey,
  buildWwwAuthenticate,
  handleOAuthRoute
};
