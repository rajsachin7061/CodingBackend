# Production configuration

## Rotate exposed credentials first

A MongoDB URI containing a password and Razorpay test and webhook credentials appeared in backend Git history. Treat those credentials as exposed. Do not paste values into tickets, commits or command arguments.

1. Create replacement database credentials with access limited to the application database. Update the secret store for every backend, worker and maintenance job. Verify the replacement connection, revoke the previous access promptly and review database access logs. If misuse is suspected, revoke immediately.
2. Rotate the Razorpay test key pair and webhook secret. Update the matching test environments and webhook settings. Keep production credentials separate.
3. Review Git history, forks, build artifacts and log retention with the repository owner. Coordinate any history rewrite separately. Follow [GitHub guidance for sensitive data](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository).

## Backend

Run Node 22 or newer. Set NODE_ENV=production in the hosting environment before starting server.js. Docker and the workspace Render blueprint set this explicitly. The production server skips local dotenv loading. Use a private local .env only for development. Keep maintenance scripts in a clean working directory with injected settings.

The server checks configuration before listening. Invalid settings stop startup and report setting names. These checks do not verify remote connectivity.

| Setting | Production requirement |
| --- | --- |
| MONGODB_URI | Use a TLS-enabled replica set supporting transactions. Use mongodb+srv or specify tls=true for mongodb. |
| CORS_ORIGIN | Exact HTTPS frontend origins separated by commas. Omit paths, trailing slashes and wildcards. |
| RESET_OTP_SECRET | Use at least 32 random characters shared across instances. Generate privately with openssl rand -hex 32. |
| ADMIN_USERNAME and ADMIN_PASSWORD | Set both or leave both unset. Use a unique password of at least 16 characters. |
| RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET | Leave all unset to disable checkout or provide all three with live keys. Configure the webhook events listed in .env.example. |
| PISTON_API_URL and PISTON_API_TOKEN | Leave both unset until the isolated runner is ready. Then use HTTPS and a 64-character hexadecimal token. |
| TRUSTED_PROXY_HOPS | Defaults to 0. Set only after verifying your proxy chain. Allowed range is 0–32. |
| AUTH_SESSION_TTL_DAYS | Defaults to 30. Allowed range is 1–365. |
| AI_DAILY_REQUEST_LIMIT, AI_PREMIUM_DAILY_REQUEST_LIMIT | Defaults are 5 and 25 replies per rolling 24 hours. Both accept 1–1000. Paid and trial students receive the higher allowance. Use an HTTPS Gemini endpoint without credentials or query strings. |

Keep all secrets distinct. For password recovery set RESEND_API_KEY and EMAIL_FROM. For scheduled email also configure RESEND_TEMPLATE_ID, DAILY_EMAIL_PUBLIC_URL and an independent EMAIL_UNSUBSCRIBE_SECRET of at least 32 characters. Use DAILY_EMAIL_DRY_RUN=true until delivery settings are verified.

## Frontend

Only VITE_API_BASE_URL and VITE_PROXY_TARGET are accepted as VITE_ settings. Leave the API base blank for same-origin hosting or use an exact HTTPS origin. The development proxy defaults to http://localhost:3002. Never put credentials in either setting or in public assets.

## Verification

Run npm test in CodingBackend and npm run build in CodingFrontend. After deployment check /api/health, database readiness, sign-in and the configured integrations. Verify old credentials are revoked in the provider dashboards. A successful health check alone cannot establish that rotation is complete.
