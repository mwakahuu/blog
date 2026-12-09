# PalmPesa Payment and Premium Access Flow Audit

**Repository:** `mwakahuu/blog`  
**Audit date:** 2026-11-19  
**Current price:** Premium checkout is 1,500 TZS. The audit's 100 TZS references describe a temporary test price that has since been retired. Payments already pending retain their stored original amount for safe retry and confirmation; new payments use the current price.
**Scope:** Read-only source review, read-only inspection of the local SQLite schema, review of the project test suite, comparison with PalmPesa API v2 documentation, and a public read-only health/content request. No real payment was initiated. No application source, environment file, database, or VPS configuration was changed for this audit.

## Executive summary

In the current source, an authenticated account starts a TZS 100 test payment through `POST /api/payments/create`. Wakubwa associates the generated transaction reference with the authenticated user's database `user_id` before contacting PalmPesa. A PalmPesa HTTP 202 is recorded as pending—not paid. A later owner-authorized status poll or a callback fetches the authenticated PalmPesa status; only a matching `COMPLETED` status can transactionally mark the payment complete and insert or extend the user's entitlement for five hours. Premium playback and stream requests recheck that entitlement on the server.

The local integration tests exercise this path against a mock PalmPesa provider, including a callback and a late completion after expiry. They do **not** establish that the current code is deployed, that the live VPS token is valid, that PalmPesa can reach the callback, or that a real customer's mobile-money prompt completes successfully.

**Production assessment: NOT FULLY VERIFIED / NOT READY TO CLAIM LIVE.** At audit time:

- The public `https://wakubwa.chombezo.online/api/content` returned HTTP 200.
- The public `GET /api/webhook/palmpesa` returned HTTP 200 with only `{"ready":true}`. The current repository source returns `ready`, `callbackMethod`, `callbackPath`, and `checkoutEnabled`. The live response therefore does not match the current health endpoint implementation and suggests an older deployment or an intervening proxy/instance. It cannot verify current checkout readiness.
- The local database schema was inspected read-only. It contains the expected account, payment, callback-event, and entitlement tables; this does not prove that the VPS uses the same database or schema.
- No live PalmPesa request, production token validation, actual callback delivery, or premium origin protection was tested.
- Account passwords are intentionally constrained to 4–10 characters in current source. This is a material security weakness and is not suitable for a production account system without an explicit risk acceptance and compensating controls.

## 1. Architecture and user journey

Relevant source files:

- [`VideosPage.tsx`](../src/components/VideosPage.tsx): premium selection, login/purchase prompts, phone entry, initiation, status polling, and playback UI.
- [`PremiumAccountModal.tsx`](../src/components/PremiumAccountModal.tsx): registration/login UI.
- [`contentStore.ts`](../src/contentStore.ts): browser API client functions.
- [`App.tsx`](../src/App.tsx): account-session restoration and page wiring.
- [`server.ts`](../server.ts): Express routes, authentication, payment reconciliation, SQLite writes, callback, and playback authorization.
- [`premiumAccess.ts`](../src/premiumAccess.ts): price, product ID, access duration, and entitlement-window helper.
- [`001_premium_access.sql`](../migrations/001_premium_access.sql), [`002_dismissed_payments.sql`](../migrations/002_dismissed_payments.sql), and [`003_user_accounts.sql`](../migrations/003_user_accounts.sql): schema migrations.

### User steps, as implemented

1. The visitor opens the site. `App` loads public content and calls `/api/account/session`; a valid HttpOnly cookie is resolved to the account in SQLite. See [`App.tsx`](../src/App.tsx#L147) and [`server.ts`](../server.ts#L463).
2. The visitor selects a premium video. `VideosPage.handleSelectVideo` checks the current premium-access state. If there is no access, it opens the account modal for a signed-out visitor or the purchase modal for a signed-in visitor. See [`VideosPage.tsx`](../src/components/VideosPage.tsx#L206).
3. The account modal offers create-account or login choices. Registration is submitted first; success switches the modal to login rather than automatically signing the new account in. Login creates the account session. See [`PremiumAccountModal.tsx`](../src/components/PremiumAccountModal.tsx#L31), [`contentStore.ts`](../src/contentStore.ts#L112), and [`server.ts`](../server.ts#L471).
4. On login, the server verifies the bcrypt password hash and stores a hash of a random session token in `user_sessions`. The browser receives the opaque token in an HttpOnly cookie; the session is associated with `users.id`, not the password or phone number. See [`server.ts`](../server.ts#L224) and [`server.ts`](../server.ts#L523).
5. The purchase dialog displays **TSh 1,500**, validates a Tanzanian number beginning with `06` or `07`, and requires an account. See [`VideosPage.tsx`](../src/components/VideosPage.tsx#L228) and [`VideosPage.tsx`](../src/components/VideosPage.tsx#L573).
6. `VideosPage.handleStartPayment` calls `createPremiumPayment(phone)`, which sends `POST /api/payments/create`. See [`contentStore.ts`](../src/contentStore.ts#L127).
7. The backend identifies the account from `blog_user_session`, hashes the cookie token, looks up the matching non-expired `user_sessions` row, and obtains `user_id` from the joined `users` row. It does not trust a client-supplied user ID. See [`server.ts`](../server.ts#L184).
8. The backend inserts a `payments` row linked to that `user_id`, then calls PalmPesa. The database row exists before the external request, allowing the same transaction reference to be retried if the outcome is ambiguous. See [`server.ts`](../server.ts#L996).
9. PalmPesa's documented behavior is to respond `202 Accepted` and send a mobile-money/USSD prompt asynchronously. The prompt delivery and customer's approval are PalmPesa/network behavior, not behavior Wakubwa can guarantee.
10. Wakubwa stores PalmPesa's `order_id` and initial status, returns a pending response to the browser, and does not create access at initiation.
11. While the purchase component remains mounted, it polls `GET /api/payments/status/:reference` every four seconds. The server limits its own provider status calls to at most one per order every 15 seconds per process. A webhook can also reconcile the payment. See [`VideosPage.tsx`](../src/components/VideosPage.tsx#L132) and [`server.ts`](../server.ts#L1145).
12. Once the server returns `status: completed` and `accessActive: true`, the browser updates the access state and shows success without requiring a manual refresh. If a browser closes, that UI polling stops, but the callback route is independent; on returning to the Videos page, the app requests access status and recovers a pending reference.
13. The account's entitlement is durable in SQLite and keyed by `user_id`. Logging out removes the session, not the entitlement. Logging in to the same account retrieves that same active entitlement.
14. Premium playback is authorized server-side at both the playback URL endpoint and each stream/proxy request. Access is false as soon as the database expiry timestamp is reached. See [`server.ts`](../server.ts#L1374) and [`server.ts`](../server.ts#L1405).

### Sequence diagram

```mermaid
sequenceDiagram
    actor User
    participant Modal as PremiumAccountModal
    participant Videos as VideosPage
    participant API as Express server
    participant DB as SQLite
    participant Palm as PalmPesa API v2
    participant Hook as POST /api/webhook/palmpesa
    participant Video as Premium playback/stream

    User->>Videos: Select premium video
    Videos->>API: GET /api/access/status
    API->>DB: Resolve account cookie and query active entitlement
    DB-->>API: No active entitlement
    API-->>Videos: active=false
    Videos->>Modal: Open login/create-account modal
    User->>Modal: Register, then log in
    Modal->>API: POST /api/account/register
    API->>DB: Insert users row with bcrypt password_hash
    Modal->>API: POST /api/account/login
    API->>DB: Insert user_sessions row (user_id, token_hash, expiry)
    API-->>Modal: HttpOnly user session cookie
    User->>Videos: Enter phone and click Pay Now
    Videos->>API: POST /api/payments/create (phone; cookie)
    API->>DB: Insert pending payment (reference, user_id, amount, phone)
    API->>Palm: POST /api/v2/async/payments (Bearer token)
    Palm-->>API: 202 + transaction_id + order_id + INITIATING
    API->>DB: Save provider order_id/status
    API-->>Videos: pending + reference
    Palm-->>User: Mobile-money/USSD prompt (PalmPesa behavior)
    User->>Palm: Approve with mobile-money PIN
    Palm->>Hook: POST callback when final status is available
    Hook->>Palm: GET /api/v2/async/payments/{order_id}
    Palm-->>Hook: Authenticated payment status
    Hook->>DB: Match payment, deduplicate event, atomically complete/grant
    Videos->>API: GET /api/payments/status/{reference} (poll)
    API->>Palm: GET status (when provider check is due)
    API->>DB: Read payment and active user entitlement
    API-->>Videos: completed + accessActive=true + expiresAt
    Videos->>API: GET /api/videos/{id}/playback
    API->>DB: Check user_id entitlement start/expiry
    API-->>Videos: Protected stream proxy URL
    Videos->>Video: GET /api/videos/{id}/stream
    Video->>DB: Recheck entitlement before proxying media
    Video-->>User: Premium video
```

## 2. Registration, login, and identity binding

`PremiumAccountModal.handleSubmit` calls `registerAccount` or `loginAccount`; a successful registration does not itself authenticate the user. Registration requires a 4–32 character username and a 4–10 character password. The password may contain arbitrary characters. The password is bcrypt-hashed with cost 12. See [`PremiumAccountModal.tsx`](../src/components/PremiumAccountModal.tsx#L31), [`server.ts`](../server.ts#L471), and [`server.ts`](../server.ts#L523).

For login, `createUserSession(account.id, response)` stores the account's UUID `user_id` along with a SHA-256 hash of a random cookie token in `user_sessions`. On subsequent requests `getAccountSession` hashes the cookie token and joins `user_sessions.user_id` to `users.id`. The session lasts seven days. The account ID returned by this lookup is the identity passed into the payment creation logic.

**Security note:** bcrypt protects stored password values, but it does not make short passwords strong. A 4-digit numeric password has only 10,000 possible values; this policy materially increases account-takeover risk. The server rate limiter is an in-memory per-IP limit (10 registrations/15 minutes and 8 login attempts/15 minutes); it is not shared across replicas and resets on process restart.

## 3. Payment initiation

### Frontend

`VideosPage.handleStartPayment` checks that the signed-in account exists, validates `^0[67]\d{8}$`, guards against duplicate clicks, then calls `createPremiumPayment(phone)`. The UI shows `Lipia sasa · TSh 1,500`. The API wrapper sends only `{ phone }`; it does not send an account ID or amount. The amount is fixed server-side. See [`VideosPage.tsx`](../src/components/VideosPage.tsx#L228), [`VideosPage.tsx`](../src/components/VideosPage.tsx#L573), and [`contentStore.ts`](../src/contentStore.ts#L127).

### Backend identity and persistence

`POST /api/payments/create` requires a same-origin browser request and rate-limits payment creation. It resolves the user from the HttpOnly account cookie. A missing account gets HTTP 401. It normalizes `06XXXXXXXX`/`07XXXXXXXX` to international `2556XXXXXXXX`/`2557XXXXXXXX`; it rejects other numbers.

Before calling PalmPesa, it creates:

- `payments.id`: a server-generated UUID.
- `payments.reference`: `tx-${Date.now()}-${randomUUID()}`, used as Wakubwa's PalmPesa `transaction_id`.
- `payments.provider`: `palmpesa`.
- `payments.amount_tzs`: `PREMIUM_PRICE_TZS` (1,500 TZS).
- `payments.currency`: `TZS`.
- `payments.product_id`: `all-premium-5h`.
- `payments.status`: `pending`.
- `payments.user_id`: the authenticated account UUID.
- `payments.phone_number`: normalized submitted phone.
- `payments.created_at` / `updated_at`: current server epoch milliseconds.

The insert is executed before the network call. On retry, a pending row without an order ID can reuse the same reference for the same phone; if it already has an order ID, the existing pending payment is returned rather than initiating another.

### PalmPesa request

Code: [`server.ts`](../server.ts#L594), [`server.ts`](../server.ts#L635), and [`server.ts`](../server.ts#L1050).

```http
POST https://palmpesa.co.tz/api/v2/async/payments
Authorization: Bearer <PALMPESA_API_TOKEN>
Accept: application/json
Content-Type: application/json
```

```json
{
  "transaction_id": "tx-<server-time>-<uuid>",
  "amount": 100,
  "currency": "TZS",
  "phone": "2557XXXXXXXX",
  "name": "<PALMPESA_CUSTOMER_NAME>",
  "email": "<PALMPESA_CUSTOMER_EMAIL>",
  "callback_url": "https://<public-host>/api/webhook/palmpesa",
  "buyer_remarks": "Wakubwa premium access",
  "merchant_remarks": "all-premium-5h"
}
```

The token comes from server-side `PALMPESA_API_TOKEN`; it is not sent by the browser. The customer name/email come from server-side `PALMPESA_CUSTOMER_NAME` / `PALMPESA_CUSTOMER_EMAIL`, with code defaults if unset. The callback URL comes from `PALMPESA_CALLBACK_URL`, or is derived from `APP_BASE_URL` and `/api/webhook/palmpesa`. The code requires HTTPS, the exact callback path, no query/fragment/user-info, and a non-local hostname. It does **not** prove the hostname is publicly routable or validate that an overridden customer email is a valid email address.

The PalmPesa headers include the documented Bearer authorization, JSON content type, and JSON accept header. The code accepts only HTTP 202, `success: true`, and a syntactically valid response containing transaction ID, order ID, string status, integer amount, and currency. It checks transaction ID, amount, and currency against the request, then stores `provider_transaction_id = order_id` and `provider_status = returned status`. **Gap:** the initial response's `order_id` is checked only to be a string, not non-empty; an empty order ID would be persisted and prevent normal status/callback reconciliation.

If PalmPesa rejects initiation with a non-5xx error, Wakubwa logs sanitized provider details, marks the payment failed with the initiation-failure status, and returns HTTP 502. A timeout, network failure, or ambiguous/5xx outcome returns HTTP 503 and keeps the pending row/reference so the retry can safely reuse it. This matches PalmPesa's recommendation to retry an ambiguous request with the same `transaction_id`.

## 4. PalmPesa response and status reconciliation

PalmPesa documents `202 Accepted` and initial `INITIATING` as acknowledgment only. Wakubwa returns the browser `status: pending` after storing the `order_id`; it never creates entitlement from the initiation response. The code does not rely on an initial `INITIATING`, `PENDING`, or `AMBIGUOUS` value as proof of payment.

`GET /api/payments/status/:reference` checks that the requester owns the payment: authenticated account `user_id` must equal `payments.user_id`; the legacy browser-session path is only allowed for legacy rows with no `user_id`. For a pending payment (and an expired payment within the 24-hour late-completion window) with an order ID, it calls PalmPesa's authenticated status endpoint, at most once per 15 seconds per process:

```http
GET https://palmpesa.co.tz/api/v2/async/payments/{order_id}
Authorization: Bearer <PALMPESA_API_TOKEN>
Accept: application/json
```

The response's transaction ID, order ID, amount, and currency must match Wakubwa's stored payment. Only `COMPLETED` reaches `completePayment`. `CANCELLED` maps to the local `cancelled` state; `REJECTED`, `INITIATION_FAILED`, and `EXPIRED` map to local `failed` plus `provider_status`. `INITIATING`, `PENDING`, and `AMBIGUOUS` leave the payment pending. Unrecognized statuses are logged and leave it pending. Provider errors return HTTP 503; PalmPesa 404 is logged and the payment remains pending.

The browser polls its Wakubwa status endpoint every four seconds, not PalmPesa directly. It shows success only when the endpoint returns `status === 'completed' && accessActive`. Errors continue polling. Failure/cancel/refund states stop the poll and show an error. When the browser revisits Videos, `/api/access/status` can return the pending payment reference and restore polling.

## 5. Callback route and event behavior

The configured callback is `POST /api/webhook/palmpesa`. The global Express JSON middleware parses a maximum 1 MB JSON body and preserves raw bytes for optional signature verification. See [`server.ts`](../server.ts#L153) and [`server.ts`](../server.ts#L883).

The route validates:

- A non-empty `event_id` no longer than 191 characters and equality with `X-PalmPesa-Event-Id`.
- Required transaction and order IDs.
- Exact event-to-status pairing.
- Integer amount and normalized `TZS` currency.
- A matching `payments.reference`, provider, stored amount, and stored provider order ID when present.
- Current authoritative PalmPesa status by calling its status endpoint, before applying an event.

If `PALMPESA_SIGNING_SECRET` is configured, the route validates `X-PalmPesa-Timestamp` (within ±300 seconds) and an HMAC-SHA256 signature of `timestamp + "." + raw_request_body`, using timing-safe comparison. If no signing secret is configured, it relies on the transaction/order/amount/currency match and the authenticated status lookup, as PalmPesa documents for unsigned callbacks.

`payment_events.event_id` is a primary key. Insertion and application of the provider status occur in a SQLite transaction. Re-delivery of a previously processed event for the same payment returns 200 with `duplicate: true`; an event ID associated with another payment is rejected. If status application throws, the database transaction rolls back and the route returns 500, permitting PalmPesa's retry policy to work.

| Callback event | Local behavior |
|---|---|
| `payment.completed` / `COMPLETED` | Only grants if the authenticated status API also returns a matching `COMPLETED`. Marks payment complete and creates/extends entitlement. |
| `payment.cancelled` / `CANCELLED` | Authenticated status is applied; local payment becomes `cancelled`; no entitlement. |
| `payment.rejected` / `REJECTED` | Local payment becomes `failed` with provider status `REJECTED`; no entitlement. |
| `payment.initiation_failed` / `INITIATION_FAILED` | Local payment becomes `failed`; no entitlement. |
| `payment.expired` / `EXPIRED` | Local payment becomes `failed` with provider status `EXPIRED`; no entitlement at that point. The code still allows a later verified `COMPLETED`. |

If a callback's event status is stale but the status endpoint returns a different valid status, the authenticated provider status is used and the discrepancy is logged. The callback waits for a status request with a five-second timeout before returning, which is intended to fit PalmPesa's documented ten-second callback deadline. This has not been measured on the live VPS.

The schema also contains `palmpesa_callback_events` from the legacy migration, but the current callback handler deduplicates through `payment_events`; the legacy table is not used by this handler.

## 6. Automatic entitlement creation: the core access grant

The function is `completePayment(paymentId, providerData)` in [`server.ts`](../server.ts#L686). It first requires:

- a stored payment with `provider === 'palmpesa'`;
- provider status exactly `COMPLETED`;
- provider transaction ID equal to `payments.reference`;
- provider order ID equal to the stored PalmPesa order ID when already stored;
- exact amount match and currency `TZS`.

Inside a SQLite transaction it rereads the payment, rejects already terminal states except `pending` and `failed`/`EXPIRED`, and verifies that the attached `users.id` still exists and is active. It queries an existing active entitlement for that same `user_id`. The entitlement window uses `getEntitlementWindow(activeExpiry, Date.now(), PREMIUM_ACCESS_DURATION_MS)`:

- New or expired entitlement: start is the current server time; expiry is start + five hours.
- Existing active entitlement: the expiry is extended by five hours from the existing expiry, not shortened and not restarted from the current time.
- `confirmed_at` is set to the current server time when Wakubwa processes confirmation. The PalmPesa `processed_at` callback value is not used.

The transaction changes `payments.status` to `completed`, sets `provider_status = 'COMPLETED'`, stores the PalmPesa order ID in `provider_transaction_id`, links `payments.entitlement_id`, and sets `confirmed_at`/`updated_at`. It inserts an `entitlements` row with `user_id`, `payment_id`, `status = 'active'`, `starts_at`, and `expires_at`, or updates an existing active entitlement's expiry. All writes are atomic.

**Hypothetical example:** let `users.id = "101"` for username `davis123`. A payment is inserted with `payments.reference = "tx-<time>-<uuid>"`, `user_id = "101"`, amount 100, and status pending. PalmPesa returns order `PALMPESA-123`; Wakubwa records it in `payments.provider_transaction_id`. Once the provider status API confirms matching `COMPLETED`, Wakubwa updates that payment and creates, for example:

```text
payments:
  id                    = "<payment UUID>"
  reference             = "tx-<time>-<uuid>"       -- Wakubwa transaction_id
  provider_transaction_id = "PALMPESA-123"         -- PalmPesa order_id
  user_id               = "101"
  amount_tzs            = 1500
  status                = "completed"
  entitlement_id        = "<entitlement UUID>"

entitlements:
  id          = "<entitlement UUID>"
  payment_id  = "<payment UUID>"
  user_id     = "101"
  status      = "active"
  starts_at   = <server confirmation time>
  expires_at  = starts_at + 18,000,000 milliseconds
```

The actual schema uses text UUIDs, not integer user IDs. `payments.user_id` is the primary payment-to-account association; `entitlements.user_id` is the authorization association. `entitlements.payment_id` links the entitlement to the payment that first created it; if later purchases extend an existing entitlement, the later payment's `payments.entitlement_id` points to that same entitlement while the entitlement's unique `payment_id` remains the original payment.

This is automatic: no administrator approval is required for a valid provider-confirmed payment. The frontend learns of it through polling and updates state without requiring a page reload. If the callback is processed while the user is away, the account entitlement remains in SQLite and is found on the next access-status request.

## 7. Premium-video authorization and expiry

`getRequestEntitlement` resolves the account session and then calls `getActiveUserEntitlement(user.id)`. The query requires matching `user_id`, `status = 'active'`, `starts_at <= now`, and `expires_at > now`. The authenticated user account cookie is not itself premium access: an active entitlement row is required.

Both `GET /api/videos/:id/playback` and `GET /api/videos/:id/stream` perform this check for premium videos. The stream endpoint checks on each request, including requests for proxied HLS playlists/segments. The browser hides the player and starts a timeout at the reported expiry; this is UX only—the server query is authoritative.

`publicVideo` removes premium source URLs from public content metadata. Playback returns an app proxy URL for premium videos, and the proxy validates that child media resources remain on the configured HTTPS source origin/path. These measures protect access through Wakubwa. They **cannot** prevent someone from using a media origin URL if that origin is independently public; before launch, the media host must deny unauthorized direct access.

At expiry, a new playback or stream request returns HTTP 403. The browser also clears the current playback URL at its local expiry timer. **Residual edge case:** an already-open upstream file-stream response is authorized at request start and is not forcibly terminated at the entitlement's expiry. HLS follow-up requests are reauthorized, but an in-flight file stream can continue until the connection ends.

## 8. Database schema and persistence inspection

The local `data/blog.sqlite` database was opened read-only during this audit. Relevant current tables/fields observed:

| Table | Relevant columns and role |
|---|---|
| `users` | `id`, `username`, `username_normalized`, `password_hash`, `status`, timestamps. |
| `user_sessions` | `id`, `user_id → users.id` (`ON DELETE CASCADE`), `token_hash`, `expires_at`. |
| `payments` | `id`, unique `reference`, `provider`, unique nullable `provider_transaction_id`, `amount_tzs`, `currency`, `product_id`, `status`, timestamps, `confirmed_at`, `browser_session_id`, `entitlement_id`, `dismissed_at`, `user_id → users.id`, `phone_number`, `provider_status`. |
| `payment_events` | `event_id` primary key, `payment_id → payments.id`, transaction, event type/status, processing time. |
| `entitlements` | `id`, unique `payment_id → payments.id`, `user_id → users.id`, `status`, `starts_at`, `expires_at`, timestamps. |
| `premium_sessions` | Legacy non-account access session; `entitlement_id → entitlements.id`, hashed token, expiry/revocation. |
| `palmpesa_callback_events` | Legacy event table (`event_id`, `transaction_id`, `received_at`); current callback logic uses `payment_events` instead. |
| `posts`, `videos`, `gallery_images`, `products` | Existing content tables; records are stored in their `data` columns. |

The server opens one SQLite database using `DB_PATH`, defaulting to `<projectRoot>/data/blog.sqlite`, enables foreign keys and WAL, and runs migrations 001–003 on startup if their schema versions are missing. Registration, payment insertion, webhook processing, entitlement writes, and premium authorization all use that same server `database` connection. The production compose file sets `DB_PATH=/data/blog.sqlite` and mounts persistent storage; local schema inspection cannot confirm the live VPS's file or volume.

No user rows, payment rows, credentials, or payment values were copied into this document. The database was not modified and no migration was executed as an audit action; normal server startup may apply pending migrations.

## 9. Manual administrator access vs payment access

**Automatic paid access:** `applyProviderPayment` → `completePayment`. Requires an authenticated PalmPesa status with matching transaction, order, amount, and TZS currency. Writes/extends the entitlement in the same transaction that marks the payment complete.

**Manual access:** `POST /api/admin/users/:id/access`, protected by `requireAdmin`. With `{ "active": true }`, it inserts an `admin` provider payment record with `ADMIN_GRANTED` and creates an active entitlement for five hours. With `{ "active": false }`, it revokes active entitlements. The admin UI calls this route through `handleSetUserAccess`. See [`server.ts`](../server.ts#L1253) and [`AdminPanelPage.tsx`](../src/components/AdminPanelPage.tsx#L114).

The manual route is an intentional override, so the system as a whole does not enforce “access only if paid” while an administrator can grant access. It does not corrupt automatic payments: a valid later purchase extends the existing active entitlement by five hours from its current expiry. Manual access is separate from the PalmPesa webhook and should be used only by trusted admins.

## 10. Failure and security scenarios

| Scenario | Source behavior and assessment |
|---|---|
| User A pays; User B must not gain access | Payment owner is persisted as `payments.user_id`; status polling checks ownership; entitlement is assigned to that user ID. **Handled in code.** |
| User refreshes while pending | Pending reference is returned by `/api/access/status`; `VideosPage` restores polling. Payment/order state is in SQLite. **Handled for the same logged-in account.** |
| User closes browser before callback | Browser polling stops, but the public callback can still update the persisted payment and user entitlement. On return, access status reads the entitlement. **Handled if PalmPesa can reach callback and callback succeeds/retries.** |
| Duplicate callback | `payment_events.event_id` unique key and transaction provide idempotency; duplicate same-payment event returns 200. **Handled in code and mock-tested.** |
| Failed/cancelled callback | Provider status is re-read; local state becomes failed/cancelled and no entitlement is granted. **Handled in code and mock-tested.** |
| EXPIRED then COMPLETED | Expiry becomes local `failed`/`EXPIRED`; `completePayment` expressly allows that state. Status polling revisits it for 24 hours and callback can complete it later. **Handled in code and mock-tested.** |
| User modifies transaction reference | Status route requires payment ownership and returns 404 for another user's reference. A guessed/modified reference cannot change payment ownership. **Handled in code.** |
| Access after expiry | Database entitlement queries require `expires_at > now`; playback and each stream request enforce it. **Handled for new requests.** In-flight file response caveat noted above. |
| Unknown callback transaction | Lookup fails and returns 404; no entitlement is created. **Handled in code.** |
| Backend restarts after initiation | Payment and order IDs are persistent; database-backed account sessions and entitlements survive. The provider polling throttle is in-memory and resets. A callback can process independently. **Generally handled if the same persistent DB and configuration are mounted.** |
| Callback unavailable / transient DB failure | Route catches processing errors and returns non-2xx, allowing PalmPesa retry. Event insertion and entitlement/payment change share a transaction. **Handled, subject to retry exhaustion and deployment correctness.** |
| Callback never arrives and browser is gone | No durable background reconciler is present. If PalmPesa exhausts callback retries and no user later polls, the payment can remain pending and access will not be granted until another reconciliation path runs. **Operational gap.** |
| PalmPesa token/config invalid | Initiation/status calls fail; callback returns error; no unverified access should be granted. **No live token was tested.** |
| User obtains source URL directly | Wakubwa's proxy checks entitlement, but a public media-origin URL bypasses Wakubwa. **Requires independent origin access restrictions; not verified.** |
| Database unavailable | SQLite operations throw; webhook catch returns 500, so PalmPesa can retry. No operational DB failover was tested. **Code path only.** |
| Password guessing | 4–10 character passwords plus per-process rate limiting are weak; rate limits reset on restart and do not coordinate across replicas. **Production security concern.** |

## 11. PalmPesa official documentation comparison

Comparison is against the official [PalmPesa Payments API v2 documentation](https://documentation.palmpesa.co.tz/) retrieved on 2026-11-19. “Pass (code)” means source implements the requirement; it does not mean a live transaction was verified.

| Requirement | PalmPesa documentation | Wakubwa implementation | Status |
|---|---|---|---|
| Payment initiation | `POST /api/v2/async/payments`, Bearer token and JSON headers/body | Server calls the documented endpoint with Bearer, `Accept`, and `Content-Type` headers. | **PASS (code)** |
| Unique transaction ID | Merchant-generated, unique up to 191 chars; reuse same ID for safe ambiguous retry | Timestamp + UUID reference with unique DB constraint; retry reuses pending reference. | **PASS (code)** |
| Required payment fields | amount integer, `TZS`, phone, name, email, public HTTPS callback; optional remarks | Sends amount 100 for current live testing, `TZS`, normalized phone, server config/default name/email, HTTPS callback, remarks. Customer override values are not format-validated. | **PASS (code) / PARTIAL (runtime values)** |
| HTTP 202 meaning | Accepted only; does not mean paid | Stores order/status and returns pending; no entitlement at initiation. | **PASS (code)** |
| Status handling | Only `COMPLETED` means paid; never fulfil on INITIATING/PENDING/AMBIGUOUS/EXPIRED | Only matched `COMPLETED` reaches `completePayment`; pending and non-paid statuses do not grant. | **PASS (code)** |
| Payment status endpoint | `GET /api/v2/async/payments/{order_id}` with Bearer token and Accept header | `readPalmPesaPayment` performs this call, validates typed fields, and matches order/transaction/amount/currency. | **PASS (code)** |
| Callback URL | Public HTTPS callback URL | Config validates HTTPS and exact route, but not external reachability or private IP ranges. Public endpoint currently returns old minimal health response. | **PARTIAL / LIVE UNVERIFIED** |
| Webhook method and body | POST JSON to callback URL; final events only | `POST /api/webhook/palmpesa`; Express JSON parser records raw body. | **PASS (code)** |
| Webhook event ID | `X-PalmPesa-Event-Id` equals body event ID; deduplicate by `event_id` | Header/body equality and `payment_events.event_id` primary key; transaction handles duplicate race. | **PASS (code)** |
| Event/status pairing | Five documented final events map to matching status values | Explicit map for completed, cancelled, rejected, initiation_failed, expired; rejects mismatches. | **PASS (code)** |
| Amount verification | Match callback/payment to order | Callback amount and status API amount must equal stored amount. | **PASS (code)** |
| Currency verification | Must be `TZS` | Callback and status response are normalized and required to equal `TZS`. | **PASS (code)** |
| Duplicate callback protection | Return 2xx for already-processed event; avoid duplicate fulfilment | Unique event row, duplicate response, idempotent completed-payment branch. | **PASS (code; mock-tested)** |
| Verify callback with provider | Docs recommend status endpoint before fulfilment | Callback fetches status with server Bearer token before applying any event. | **PASS (code)** |
| Signed callbacks | Optional; timestamp + raw-body HMAC-SHA256 if secret issued | Verifies exact raw bytes and timestamp within five minutes when secret configured; unsigned path is supported otherwise. | **PASS (code)** |
| Callback response time | Respond 2xx within 10 seconds; retries on non-2xx | Status verification has a five-second timeout, then synchronous DB processing. No live latency/SLA measurement. | **PARTIAL (code intent; live unverified)** |
| Late completed after expired | Keep accepting `payment.completed`; treat it as paid | Status polling retains expired orders for 24 hours; completion accepts local failed/EXPIRED; callback completion has no 24-hour cutoff. | **PASS (code; mock-tested)** |
| Automatic entitlement | Application requirement: tie grant to correct account after provider confirmation | `completePayment` uses persisted `user_id`; transactional insert/update after verified completion. | **PASS (code; mock-tested)** |
| Five-hour expiry | Application requirement | `PREMIUM_ACCESS_DURATION_MS = 5 * 60 * 60 * 1000`; server rechecks expiry on protected requests. | **PASS (code; mock-tested)** |
| Production callback / actual payment | Public endpoint must be reachable and real provider transaction tested | Live content endpoint is reachable, but callback health body does not match current source and no live payment/callback was run. | **UNVERIFIED** |

## 12. Test evidence vs live verification

**Code-level evidence:** current source implements provider status verification before fulfilment, account binding via `user_id`, transactional payment/entitlement changes, duplicate event handling, expiry checks, and optional webhook signatures.

**Automated test evidence:** `npm test` includes `PalmPesa purchases grant five-hour access and authorize every premium stream` in [`premiumIntegration.test.ts`](../tests/premiumIntegration.test.ts#L45). The integration test starts an isolated server/database and substitutes `tests/mockPaymentProvider.ts` for PalmPesa. It verifies pending/no access, success, account binding, entitlement expiration denial, signed callback, duplicate callback, and expired-then-completed handling. This is mock-provider behavior—not a request to PalmPesa. The project test suite and type-check passed in prior workspace verification; they were not rerun for this read-only audit. They do not prove external network, provider account, customer wallet, production environment, or deployment behavior.

**Live read-only evidence:** at audit time, the public content endpoint returned 200, and the public callback GET returned 200 but only `{"ready":true}`. The current repository handler has a richer JSON response. The current deployment build/route identity, PalmPesa credentials, checkout-enabled flag, callback reachability from PalmPesa, and production DB contents are **UNVERIFIED**.

## 13. Gaps, weaknesses, and production-readiness checklist

1. **Reconcile deployment with source.** Deploy the current commit/build, then confirm the live callback health body includes `callbackMethod: "POST"`, `callbackPath: "/api/webhook/palmpesa"`, and `checkoutEnabled: true` when intentionally enabled. A GET health response is not a payment test.
2. **Verify provider configuration privately on VPS.** Set a valid approved `PALMPESA_API_TOKEN`, public HTTPS `PALMPESA_CALLBACK_URL`, correct `APP_BASE_URL`, and acceptable customer fields in the server environment. Never publish or paste secrets. No real payment was made during this audit.
3. **Run an owner-authorized low-value end-to-end payment.** Use a controlled phone/account; observe PalmPesa status become `COMPLETED`, then verify the matching user's payment row, entitlement expiry, callback event record, and playback. Do not infer this from 202 or the prompt arriving.
4. **Protect media origins.** Verify direct origin URLs fail for unauthorized viewers; Wakubwa's proxy cannot secure a public origin.
5. **Account password policy is weak.** 4–10 arbitrary characters are easy to guess. Prefer a long passphrase, reintroduce a stronger minimum, and apply durable distributed throttling before production.
6. **Callback host validation is incomplete.** Code checks HTTPS and rejects local hostnames, but does not detect private IPs or prove public reachability. Tighten/operationally verify this before opening checkout.
7. **Initial response order ID validation is incomplete.** Require a non-empty `order_id` before saving/returning pending.
8. **No independent durable reconciliation worker.** A lost callback after provider retries and a user who never revisits leaves a payment pending. A scheduled reconciliation queue/job would close this operational gap; do not grant based on an unverified callback.
9. **In-flight file streams can outlive entitlement expiry.** New requests are denied, but already-started file streams are not forcibly cut off at the exact expiry timestamp.
10. **Manual grants are a privileged exception.** The admin can grant access without payment. Secure admin credentials/session and audit those actions if a strict “paid users only” policy is required.
11. **Single-process assumptions.** Payment polling throttle and login/payment attempt limits are in-memory. Multiple replicas can exceed intended per-order provider polling limits and do not share throttling state.
12. **Data-volume check.** Confirm production `DB_PATH` points to persistent storage and contains the production account/content data. Local `data/blog.sqlite` is not proof of VPS database state.

### Launch verdict

The **source implementation of automatic paid access is coherent and mock-tested**, including the important “only verified COMPLETED grants” rule and five-hour expiry enforcement. However, **production readiness is not established**. The live health response mismatch, unverified PalmPesa token and callback delivery, untested direct media-origin protection, weak account-password policy, and lack of durable reconciliation are reasons not to claim that the real VPS payment path is fully ready solely from these source tests.

## 14. Final answer

If a user is logged in and PalmPesa successfully confirms their TZS 100 test payment, Wakubwa resolves the HttpOnly account session to a `users.id`; saves that ID in the pending `payments.user_id` row before the provider call; and stores the generated transaction reference, PalmPesa order ID, amount, currency, and phone. On the authenticated status poll or callback, the backend matches the provider's `COMPLETED` status, transaction, order, amount, and currency to that exact row. `completePayment` then atomically marks the payment completed and inserts or extends an `entitlements` record with the same `user_id`, starting at confirmation time (or extending from an existing expiry) for five hours. `VideosPage` detects completion through polling and updates without a refresh. On any premium playback or stream request, the server resolves the same account and checks that user's entitlement is active and unexpired. Logout removes only the session; the entitlement remains attached to the account until its expiry. This is what the current **source and mock integration tests** show; the live VPS flow remains unverified until the deployment mismatch and real PalmPesa configuration/callback are checked.
