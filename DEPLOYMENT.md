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
| COMPILER_PROVIDER | Set onlinecompiler for managed execution. Set piston only for the [isolated alternative](runner/README.md). |
| ONLINECOMPILER_API_URL | https://api.onlinecompiler.io/api/v2/piston |
| ONLINECOMPILER_API_KEY | Backend secret. Paste the raw key without a Bearer prefix. Leaving it blank disables managed execution. |
| ONLINECOMPILER_PER_MINUTE and ONLINECOMPILER_PER_MONTH | Defaults are 60 and 100000. Positive integers up to 10000 and 1000000000 respectively. |
| COMPILER_MAX_CONCURRENT | Default 4 per backend process. Divide capacity across replicas and other clients sharing the account. |
| PISTON_API_URL and PISTON_API_TOKEN | Self-hosted provider only. Use HTTPS and a 64-character hexadecimal gateway token. |
| TRUSTED_PROXY_HOPS | Defaults to 0. Set only after verifying your proxy chain. Allowed range is 0–32. |
| AUTH_SESSION_TTL_DAYS | Defaults to 30. Allowed range is 1–365. |
| AI_DAILY_REQUEST_LIMIT, AI_PREMIUM_DAILY_REQUEST_LIMIT | Defaults are 5 and 25 replies per rolling 24 hours. Both accept 1–1000. Paid and trial students receive the higher allowance. Use an HTTPS Gemini endpoint without credentials or query strings. |

Keep all secrets distinct. For password recovery set RESEND_API_KEY and EMAIL_FROM. For scheduled email also configure RESEND_TEMPLATE_ID, DAILY_EMAIL_PUBLIC_URL and an independent EMAIL_UNSUBSCRIBE_SECRET of at least 32 characters. Use DAILY_EMAIL_DRY_RUN=true until delivery settings are verified.

## Managed execution on Render

The provider's [data processing agreement](https://onlinecompiler.io/dpa) covers student submissions. Keep personal details, sensitive information, credentials and confidential datasets out of programs and test inputs. Use synthetic test data.

1. Before enabling production grading, review the [privacy policy](https://onlinecompiler.io/privacy) and [terms](https://onlinecompiler.io/terms) with the people responsible for student data and exams. Execution history includes source, stdin, outputs, errors and timing for 365 days. Hidden inputs are stdin. Student programs can print those inputs. Restrict provider dashboard access, notify students and confirm this retention is acceptable for your tests. Leave the key unset or use the isolated provider if it is unsuitable.
2. In the backend service's Environment settings, enter the three managed settings above. Use a separate staging key where possible. Never place a key in Netlify, VITE_ variables, browser code, Git, screenshots or logs. The backend sends only the program, language, wildcard version, stdin and run timing settings. It compares expected answers locally. No Docker or additional host is required for managed execution.
3. Save and deploy the backend. A runtime list confirms discovery only. In a shell with the same backend settings run `npm run compiler:check`. The command uses three independent executions with synthetic input, outside the application's MongoDB counters. All three must pass before relying on the key. Check a staging exercise through Run, Verify and Submit before enabling production use.
4. Monitor [account limits](https://onlinecompiler.io/docs/limits). Each test case is a separate POST. The app reserves a rolling minute slot and a UTC calendar month slot in MongoDB before dispatch. Failed attempts can consume a local slot even when the provider refunds or refuses a request. Other applications and smoke tests can consume provider capacity separately. Identical in-flight managed jobs share a result within a process for the same peer, session and route. Later requests execute again. No automatic retries or public fallback occur. Respect Retry-After on 429 and check the account allowance if it is absent.

The [compatibility API](https://onlinecompiler.io/docs/piston) uses the current language version. It ignores compile and memory parameters. The app requests 3000 ms run and CPU limits. Provider startup allowances can apply. Local HTTP deadlines are 5 seconds for discovery and 18 seconds for execution. Response reads stop at 512 KiB, with a 64 KiB combined output limit. Compilation and runtime errors share the run-stage failure category. An internal error, malformed result or network timeout cannot pass a test.

For rollback explicitly select `COMPILER_PROVIDER=piston` and configure its two settings before redeploying. Existing deployments with Piston settings and no explicit provider continue to use Piston. A failed provider never switches to another.

## Frontend

Only VITE_API_BASE_URL and VITE_PROXY_TARGET are accepted as VITE_ settings. Leave the API base blank for same-origin hosting or use an exact HTTPS origin. The development proxy defaults to http://localhost:3002. Never put credentials in either setting or in public assets.

## Verification

Run npm test in CodingBackend and npm run build in CodingFrontend. After deployment check /api/health, database readiness, sign-in and the configured integrations. Verify old credentials are revoked in the provider dashboards. A successful health check alone cannot establish that rotation is complete.
