# External OAuth Accounts

Shadow supports Google/GitHub as external identity providers for browser login and account linking.

## Endpoints

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/api/auth/google/id-token` | None | Verifies a Google ID token and returns a Shadow auth session. Body: `{ "credential": string }`. |
| `POST` | `/api/auth/oauth/:provider/link` | User bearer token | Returns a signed provider authorization URL for linking. Body: `{ "redirect"?: string }`. |
| `GET` | `/api/auth/oauth/accounts` | User bearer token | Lists linked external accounts. |
| `DELETE` | `/api/auth/oauth/accounts/:accountId` | User bearer token | Unlinks one external account owned by the current user. |

The link `provider` is `google` or `github`. The bearer credential must identify a live human device. `createOAuthConnectUrl` and `create_oauth_connect_url` return a single-use launch URL. Open it within ten minutes, then finish in the same browser. A new link request is required after a failed exchange. Both login and link flows use PKCE and an HttpOnly browser cookie. Provider access tokens stay on the server. Only local paths under `/app` are accepted for continuation.

The [first-party platform login](platform-services.md) and classic login use the same provider and subject binding. A verified primary address is contact information. If the address belongs to an existing user, sign into that account first and explicitly link the provider. An unlinked Google ID token returns `409 ACCOUNT_LINK_REQUIRED` in that case. Device revocation cancels outstanding link authorization. Listing returns an array of `id, provider, providerEmail, createdAt` entries. Unlinking returns `{ok:true, success:true}`.

Use a shared database, primary origin and JWT key for all replicas. Migration `0183` adds temporary encrypted handoffs. Deploy the schema first and restart unfinished legacy authorization flows during cutover. The scheduler purges expired entries, and all readers check expiry independently.

## Device Sessions

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/api/auth/sessions` | User bearer token | Lists current and historical login sessions/devices. |
| `DELETE` | `/api/auth/sessions/:sessionId` | User bearer token | Revokes a session and emits `auth:session-revoked` to that device. |

Refresh tokens are bound to a session and rotated on refresh. Revoked sessions cannot refresh and
their access tokens are rejected by authenticated routes once the server observes the session state.

First-party clients can review and remove bindings with `business.linkedIdentities()` and `business.unlinkIdentity(accountId)`. Establishing the binding still requires the separate authenticated federation flow. Change a password with `business.changePassword` or `PUT /api/auth/password`. Changing a password preserves the initiating device, revokes all other device sessions and invalidates outstanding recovery links. Completing a recovery revokes every device. Neither operation implicitly changes independently scoped authorizations. The classic password minimum remains eight characters. New bcrypt passwords must fit in 72 UTF-8 bytes.

## Delegating access to an application

These routes use the same account ID. The external sign-in provider does not grant an application any permissions.

- A live human device uses `/api/v1/business/oauth/apps` to manage its own clients and `/api/v1/business/oauth/authorize` to inspect or approve requested scopes. The compatible full-service prefix is `/api/oauth`. Creating an application requires the existing membership capability. A public client has no client secret and must use S256 PKCE. A confidential client using PKCE must present the verifier as well as its secret.
- Use `POST /oauth/authorize/silent` within the business API for a subset of an existing grant. An explicit new decision replaces the consent. Reducing its scope invalidates previously issued credentials. The device can inspect `GET /oauth/consents` and withdraw one application via `POST /oauth/revoke` with `appId`.
- Applications exchange a single-use code or rotate a refresh token at `POST /api/oauth/token`. Access lasts one hour and refresh lasts 30 days. A new grant cannot expand an old token on refresh. `GET /api/oauth/userinfo` requires `user:read` and returns the address only with `user:email`. Both server profiles enforce current consent and resource access.
- Rotating a confidential client's secret discards pending codes and tokens. Deleting the application clears all grants through its foreign keys. Apply migration 0189 before deploying these handlers. It retains the most recent explicit consent for each user and client, removes superseded credentials and stores digests for remaining codes.
