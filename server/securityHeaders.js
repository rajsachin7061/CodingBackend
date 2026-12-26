import { isProduction } from "./environment.js";

// Keep page directives in sync with the frontend's netlify.toml.
// Sandboxed srcdoc previews inherit page CSP and run student scripts.
const pagePolicy = "frame-ancestors 'none'; base-uri 'none'; object-src 'none'";
const apiPolicy = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export function setSecurityHeaders(response, { api = false } = {}) {
  response.setHeader("Content-Security-Policy", api ? apiPolicy : pagePolicy);
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (api) response.setHeader("Cache-Control", "private, no-store");
  if (isProduction()) {
    response.setHeader("Strict-Transport-Security", "max-age=31536000");
  }
}
