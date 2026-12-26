// Browser-only writes require an exact trusted Origin and a non-simple
// request header. Cross-origin scripts must pass a credentialed preflight.
const localHosts = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const signedCallbacks = new Set([
  "/api/premium/webhook", "/api/email/resend-webhook", "/api/email/unsubscribe",
]);

function localDevelopment(request) {
  return process.env.NODE_ENV !== "production" && !process.env.RENDER &&
    localHosts.test(request.headers.host || "");
}

function trustedOrigin(request, origin) {
  if (!origin || origin === "null") return false;
  const parsed = URL.parse(origin);
  if (!parsed || parsed.origin !== origin) return false;
  const local = localDevelopment(request);
  if (parsed.protocol !== "https:" &&
      !(local && parsed.protocol === "http:" && localHosts.test(parsed.host))) return false;
  const configured = process.env.CORS_ORIGIN?.trim();
  if (configured) return configured.split(",").some(entry => entry.trim() === origin);
  if (local) return localHosts.test(parsed.host) && ["5173", "4173", "3002"].includes(parsed.port);
  return origin === "https://" + request.headers.host;
}

export function allowBrowserRequest(request, response, pathname) {
  const { method, headers } = request;
  if (method === "POST" && signedCallbacks.has(pathname)) return true;
  const origin = headers.origin;
  const trusted = trustedOrigin(request, origin);
  if (origin && !trusted) return false;
  if (trusted) {
    response.setHeader("Vary", "Origin");
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Credentials", "true");
    response.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type,X-CSRF-Protection,X-Session-Role");
    response.setHeader("Access-Control-Expose-Headers", "Retry-After");
  }
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return true;
  return trusted && headers["x-csrf-protection"] === "1";
}

function cookieName(request, role) {
  const prefix = localDevelopment(request) ? "dev-" : "__Host-";
  return prefix + "leaders-" + role;
}

export function readSessionToken(request, role) {
  const name = cookieName(request, role) + "=";
  const matches = (request.headers.cookie || "").split(";")
    .map(item => item.trim()).filter(item => item.startsWith(name));
  if (matches.length !== 1) return null;
  const value = matches[0].slice(name.length);
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

export function writeSessionCookie(request, response, role, session = null) {
  const age = session ? Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000)) : 0;
  const secure = localDevelopment(request) ? "" : "; Secure";
  const value = cookieName(request, role) + "=" + (session?.token || "") +
    "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + age + secure;
  response.appendHeader("Set-Cookie", value);
}
