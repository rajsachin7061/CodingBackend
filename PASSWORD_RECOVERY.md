# Password recovery deployment

- Set RESET_OTP_SECRET to one high-entropy secret shared across all API instances. Generate a separate production value with `openssl rand -hex 32` or use the generator in render.yml. Existing deployments should check the setting before switching traffic. Missing or short secrets disable recovery. Rotation invalidates all outstanding codes and resets throttle keys.
- Use MongoDB with transaction support (replica set or sharded cluster). The application creates a TTL index on reset state. Explicit expiry checks apply even before MongoDB removes old documents.
- Configure RESEND_API_KEY and EMAIL_FROM. Requests acknowledge receipt before the email provider finishes. Monitor delivery failures. A failed send invalidates that code and still counts against the limits.
- Keep TRUSTED_PROXY_HOPS at zero for direct traffic. Behind a trusted proxy, verify how it sets X-Forwarded-For and block direct access to the backend before configuring the number of trusted hops from the right. Otherwise all students behind the same proxy may share its quota.
- Replace old backend instances together. Codes stored in process memory on previous builds cannot be reused. Tell students to request a new code after rollout.

Each email address can request three codes per rolling 15 minutes, at least 60 seconds apart. Each peer can request 20 sends and submit 60 verification attempts per rolling 15 minutes. A code allows five guesses within ten minutes. A replacement supersedes the previous code. Successful recovery revokes student sessions.

Before deployment, use a staging account and a test inbox to check delivery, resend, wrong guesses, password change, rejection of the old session, and sign-in with the new password. Never put codes, passwords or tokens into logs.
