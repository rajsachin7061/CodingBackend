# API rate limits

The backend uses shared MongoDB rolling windows. Counters contain hashed bucket identifiers, timestamps and optional reservation IDs. TTL cleanup removes expired buckets. Each admission checks the window regardless of cleanup timing. An unavailable counter store returns HTTP 503. The API caches general IP denials for up to five seconds locally to reduce load.

## Deployment

The default uses the socket IP and ignores forwarding headers. On Render, verify the [forwarded client address](https://render.com/articles/how-render-handles-ddos-attacks) before enabling production traffic. With a trusted proxy, set TRUSTED_PROXY_HOPS to the number of trusted entries counted from the right in X-Forwarded-For. For example, use 1 only if the proxy always writes the actual client in the rightmost entry. Restrict direct access to the backend first. Unverified forwarding headers can be forged. An unset value falls back to RESET_TRUSTED_PROXY_HOPS for existing deployments, then zero.

Use staging to verify that two independent networks receive separate quotas and that changing client-provided forwarding headers cannot reset a quota. Monitor 429 rates for users sharing college networks. Configure AI_DAILY_REQUEST_LIMIT (default 5) and AI_PREMIUM_DAILY_REQUEST_LIMIT (default 25) consistently across all instances. Both accept 1 through 1000. An active paid module or trial enables Premium coaching with the higher of the two limits. All modes share the same rolling 24-hour usage history across membership changes.

## Policies

| Traffic | Limit |
| --- | --- |
| General API | 100 per IP per minute |
| Student login | 5 failed or pending attempts per normalized email in 15 minutes, 20 total requests per IP in 15 minutes |
| Admin login, both aliases | 5 failed or pending attempts per IP and 20 total per IP in 15 minutes |
| Registration | 5 requests per IP per hour |
| Run and verify | 10 each per minute per student or guest IP |
| Submit | 5 per minute per student or guest IP |
| All three execution routes combined | 40 per IP per minute |
| AI help | 5 per minute per student or guest IP, 20 per IP per minute, plus the daily limit |
| Learning attempt creation | 10 per student or guest IP per minute |
| Coupon preview and payment creation, verification, status checks and cancellation | Each operation has 20 requests per 10 minutes per IP and per student |
| Admin refunds | 10 per IP per 10 minutes |
| Free trial activation | 5 attempts per student per 10 minutes |
| Resend and Razorpay webhooks | 300 requests per minute per IP per provider, independent of the general window |
| Password recovery | General limits plus the [existing OTP rules](PASSWORD_RECOVERY.md) |

Health checks and OPTIONS preflight requests bypass counters. Existing webhook signature verification still applies. Successful sign-ins release only their own failed-login reservation. Failed AI calls release only the daily reservation. Shorter burst limits still apply.

When the application limiter returns HTTP 429, clients should wait for the Retry-After header or retryAfterSeconds in the JSON response. Never automatically replay payment or submission requests. Use upstream traffic controls as well because admitted requests still require database operations.
