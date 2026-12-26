# Browser session rollout

Deploy the backend and frontend together. Users and administrators must sign in again. The API accepts only versioned cookie sessions. Older bearer sessions remain in the database until their normal expiry, and the client removes old browser storage keys when it starts.

## Routing and origins

Keep VITE_API_BASE_URL empty for the supplied Vite and Netlify /api proxies. In production serve the frontend over HTTPS and forward Origin, Cookie, Set-Cookie, X-CSRF-Protection and X-Session-Role unchanged. Disable caching for authenticated API paths. Keep one canonical app hostname because host-only cookies are separate on www and the apex host. Do not use a cross-site onrender.com URL directly from a codesniper.in page with these SameSite=Lax cookies.

Set CORS_ORIGIN to an exact comma-separated list of trusted frontend origins with scheme and port, without paths, wildcards or trailing slashes. The Render blueprint uses https://codesniper.in and https://www.codesniper.in. Check existing Render settings and add the exact Netlify domain only if you serve the app there. Local Vite development uses the loopback origins in .env.example. Production cookies have the __Host- prefix, Secure, HttpOnly, SameSite=Lax and Path=/. Only local loopback development outside production uses a separate dev cookie without Secure.

## Request handling

Browser writes require an approved Origin and X-CSRF-Protection set to 1. This custom-header technique depends on strict CORS and the browser preflight. It is not a secret. Keep the allowlist narrow. Signed payment and mail webhooks and signed unsubscribe links use their own checks. See [OWASP CSRF guidance](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html#employing-custom-request-headers-for-ajaxapi).

The browser sends cookies automatically. X-Session-Role selects which cookie to present. Authorization still depends on the matching role, session hash, expiry and account status in MongoDB. GET /api/auth/session returns only a student display identity and administrator sign-in status. The application revokes the previous session on sign-in, and a fresh student sign-in clears the browser's admin session. Logging out of one role leaves the other role intact.

## Staging checks

1. Test registration and both login flows on the production-like HTTPS domain. Inspect cookie attributes without copying token values. Check that no bearer credentials appear in response JSON or storage.
2. Refresh protected pages, open premium access and verify admin-only question data stays restricted to admin requests.
3. Confirm logout expires the appropriate cookie and a refresh does not restore that session. Confirm a write missing the required header or with an unapproved Origin returns HTTP 403.
4. Verify the signed webhook integrations using provider test mode. Avoid logging cookies or sensitive payloads.
