# BRIGHT AI integration

This product never imports BRIGHT AI code or reads its database. The only
coupling is `src/modules/brightai-client.mjs`:

- Config: `BRIGHT_AI_API_BASE_URL`, `BRIGHT_AI_API_KEY`, `BRIGHT_AI_API_TIMEOUT_MS`.
- Disabled (fail-closed, `FEATURE_DISABLED`) until base URL + key are set.
- Bearer auth; `Idempotency-Key` on writes; timeout via AbortController.
- Key never logged or embedded in errors.

Expected remote contract (to implement/approve on the BRIGHT AI side):
`GET /health`, `GET /products`, `POST /research/articles`,
`POST /backlinks/won`. Do not enable in production until those endpoints
exist, are authenticated, and have been tested end-to-end. Nothing in this
repository assumes they work today.
