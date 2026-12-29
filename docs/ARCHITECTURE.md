# Architecture

Shadow runs Ninoid’s cloud services. The [service decision](decisions/infrastructure-and-creative-runtime.md) covers messaging, friends, marketplace, membership and administration. All five remain part of Ninoid. Studio handles interactive creation and local projects.

## Deployment entry points

Use the [service rollout guide](architecture/service-rollout.md) to check module ownership, existing accounts, billing, deployment order and recovery.

- The [full server](../apps/server/src/bootstrap/application.ts) serves the web client and admin console. Its [Socket.IO setup](../apps/server/src/ws/index.ts) includes user rooms, presence, chat and voice.
- The [account process](../apps/server/src/platform-api.ts) serves selected [platform APIs](api/platform-services.md) behind the [Ninoid gateway](../apps/cloud/deployment.md). It registers the notification center, session rooms and authorized conversation subscriptions. Check event delivery as well as HTTP routes when integrating another feature.
- The creative process serves Studio, Hub and creative APIs. Current image build locations are documented in the deployment guide.

The diagram and local ports below describe the full development stack. See [computers, Bots and application hosting](decisions/rfc-0002-machine-connector.md) for resource ownership, access and recovery.

## System Overview

```text
                  Browser / CLI / SDK
                                |
                                | REST, OAuth, Socket.IO
                                v
                         apps/server :3002
               Hono handlers -> services -> DAOs -> Drizzle
                  |          |           |          |
                  |          |           |          +-- PostgreSQL
                  |          |           +------------- Redis
                  |          +------------------------- MinIO
                  |
                  +-- Socket.IO gateways
                  +-- workspace revisions, compute grants, worker leases
                  +-- model proxy and commerce/economy flows

        website : Rspress docs and public site
        apps/cloud : sandbox, interactive, hosted worker and application images
        packages/* : shared types, SDKs, CLI, OAuth, UI
```

Local Docker ports:

| Service | Port | Role |
|---|---:|---|
| `web` | `3000` | Website plus web app under `/app` |
| `admin` | `3001` | Admin dashboard |
| `server` | `3002` | REST API and Socket.IO |
| `postgres` | `5432` | Primary database |
| `redis` | `16379` | Cache, transient state, pub/sub support |
| `minio` | `9000`, `9001` | S3-compatible object storage and console |

## Workspace Structure

| Path | Responsibility |
|---|---|
| `apps/server` | API, websocket gateways, auth, policy, services, DAOs, migrations, media, commerce, cloud resource control. |
| `apps/web` | Main React product client. |
| `apps/admin` | Admin dashboard. |
| `apps/cloud` | Execution images, gateway, deployment, recovery and isolated integration checks. |
| `packages/shared` | Shared TypeScript types, constants and utilities. |
| `packages/sdk` | TypeScript API and Socket.IO SDK. |
| `packages/sdk-python` | Python API and Socket.IO SDK. |
| `packages/cli` | `shadowob` CLI. |
| `packages/oauth` | OAuth integration helpers. |
| `packages/ui` | Shared React UI primitives. |
| `website` | Rspress product/platform/legal/blog documentation site and public doc assets. |

## Backend

`apps/server` is organized around explicit boundaries:

```text
Hono handler
  -> validator / auth middleware
  -> service
  -> DAO
  -> Drizzle schema / PostgreSQL
```

Both deployment profiles use the same service registrations. The account profile selects business operations from the [versioned contract](api/account-business.md). The full profile also mounts classic HTTP and realtime APIs. Keep private worker routes, scheduler jobs and payment callbacks in their configured deployment scopes.

| Directory | Purpose |
|---|---|
| `src/entrypoints` | API, account, worker and scheduler processes. |
| `src/bootstrap` | Route registry, dependency assembly, deployment profiles, realtime and lifecycle. |
| `src/platform-api.ts`, `src/index.ts` | Process startup and failure handling for the account and full deployments. |
| `src/modules/<domain>` | Domain-owned routes, validation, services, realtime handlers and data access. The [module check](../scripts/check-cloud-modules.mjs) verifies imports and service registration against [the container](../apps/server/src/bootstrap/services.ts). |
| `src/db/schema` and `src/db/migrations` | PostgreSQL schema and ordered migration history. |
| `src/middleware` and `src/security` | Verified actors, credential scope, origin, logging and rate limits. |
| `src/infrastructure` and `src/lib` | Shared dependencies and protocol helpers. |
| `src/ws` | Socket.IO assembly and computer gateway. |

Major API domains include auth, OAuth, tokens, servers, channels, messages, DMs, mentions, search,
friends, media, notifications, Bots, invites, membership, admin, tasks, shop, economy, rental,
profile comments, voice, recharge, model proxy, config, discover, workspaces, cloud computers and hosting.

## Security Model

Authentication and authorization are separate concerns.

- Auth middleware resolves the actor as `user`, `pat`, `oauth`, `bot` or `system`.
- Sensitive services should accept an actor or call `PolicyService`.
- Resource authorization combines scope/capability and resource access.
- Wallet mutations go through `LedgerService`; direct balance writes outside the ledger boundary are
  blocked by security checks.
- Media downloads stay behind application authorization or short-lived signed grants. Identity images such as user avatars, server icons, and Bot avatars are the exception: APIs return stable public image URLs for direct rendering.
- Provider/cloud URLs pass SSRF guards and must not redirect into private networks.
- Cloud runtime env handling rejects reserved key collisions and must not inject full user tokens.
- The API validates job types, runtime specifications and release identifiers. Execution hosts control images and runtime secrets.
- JSON and AI-generated config inputs need explicit byte, depth, key, and array limits before use.
- Secrets and provision state must be redacted before logging or persistence.

Run `pnpm check:security-pr` for security-sensitive changes.

## Clients

### Web

`apps/web` is a React 19 RSBuild SPA. It uses TanStack Router/Query, Zustand, Tailwind CSS 4,
Socket.IO client and shared UI primitives. The cloud computer entry is `/app/computers`.

Key areas:

- `src/components/channel`, `src/components/chat`, `src/components/server` for chat/community UX.
- `src/components/commerce`, `src/components/shop`, `src/components/recharge` for economy surfaces.
- `src/components/discover` and `src/components/workspace` for community navigation and files.
- `src/lib/locales` and i18next for user-facing copy.

### Admin

`apps/admin` is a React dashboard for operational administration. It uses the shared UI package,
TanStack Router/Query, i18next, RJSF, and dashboard-specific tabs/pages.

## Cloud services

The account API checks user grants before serving [workspace snapshots](api/sandbox-jobs.md) or
accepting [compute requests](api/cloud-control.md). Account operators can grant storage alone.
A project membership does not grant access to another person's computer or personal files.

[Worker images](../apps/cloud/README.md) run on execution hosts. The API does not need a Docker
socket, provider credentials for user workloads, or host filesystem access to project files.
Interactive sessions use [short-lived access tickets](api/computer-access.md). Sandboxes load
a selected revision. [Hosted workers](api/harness-hostings.md) keep private checkpoints separate
from files they synchronize back to a workspace.

## Website Docs

`website` is the canonical documentation site. Rspress is configured with `root: 'docs'`, bilingual
routes, product docs, platform/API docs, legal pages, blog pages, public assets, custom markdown
plugins, and SEO metadata.

Do not add product/API wiki pages under root `docs`. Add or update product/API docs in:

- `website/docs/en`
- `website/docs/en/platform`
- `website/docs/zh`
- `website/docs/zh/platform`

## Packages

| Package | Purpose |
|---|---|
| `@shadowob/shared` | Types, constants and utilities. |
| `@shadowob/sdk` | TypeScript REST and Socket.IO client. |
| `shadowob-sdk` | Python REST and Socket.IO client package. |
| `@shadowob/cli` | Command-line automation client. |
| `@shadowob/oauth` | OAuth client helpers. |
| `@shadowob/ui` | Shared React UI primitives. |

## Data And Runtime Flows

### Message Flow

1. Client authenticates and connects over REST/Socket.IO.
2. Channel membership and policy checks run in services.
3. Message service persists message records and attachments.
4. Socket.IO gateways fan out message, typing, reaction, presence, and notification events.
5. [Bots](api/bot-access-policy.md) receive channel and DM events when policy permits.

### Friends, membership and administration

The friends service manages requests and mutual relationships independently of creator follows.
The membership service checks tier capabilities. Project roles and admin privileges have separate checks.
The admin console uses `/api/admin`, where the server verifies administrator access.

### Commerce Flow

1. Product/shop/cart/order requests enter through handlers.
2. Services enforce shop scope, entitlement access, idempotency, and economy policy.
3. Wallet mutations use `LedgerService`.
4. Stripe recharge/refund/webhook paths produce audited balance movements.
5. Entitlement provisioning and paid-file access are handled by dedicated services.

### Cloud execution

1. The account API stores the desired runtime state and checks revision or generation preconditions.
2. A worker with the right capabilities and capacity takes a lease and loads the workspace from private storage.
3. Sandbox outputs and worker checkpoints use versioned writes. The latest successful save is the recovery point after a host failure.
4. [Published applications](api/workspace-apps.md) use pinned releases. Sleeping the interactive computer leaves the application lifecycle independent.

## Technology Stack

| Area | Main tools |
|---|---|
| Runtime | Node.js 22.14+, pnpm 10 |
| Backend | Hono, Socket.IO, Awilix, Drizzle ORM, Zod, Pino |
| Database/cache/storage | PostgreSQL 16, Redis 7, MinIO |
| Frontend | React 19, RSBuild, TanStack Router/Query, Zustand, Tailwind CSS 4 |
| Cloud | PostgreSQL leases, private S3-compatible object storage, Docker workers |
| Docs | Rspress, MDX, Mermaid |
| Quality | Biome, Vitest, Playwright, Docker Compose CI stacks |

## Delegation and recurring billing

Personal access tokens are checked against the [operation scope](api/personal-access.md) and current resource permissions. A user session controls token issuance and revocation.

Rental sign-up locks the listing before validating availability. Contract activation, deposit and the first charge commit together. Metered requests and scheduled workers lock the current contract, refer both wallet entries to one usage record, and advance the billing cursor in the same transaction. A failed payment leaves the period available for retry. Manual closure and expiration share the deposit refund path. Offline daily intervals observed by the scheduler advance without a charge.

The [subscription and rewards contract](api/subscriptions.md) describes renewal consent, term pricing, points and operator refunds. Standalone accounts run the business schedule. With a dedicated scheduler, set `SHADOW_SCHEDULER=external` on each API process to delegate periodic billing.

[Payment operations](api/payment-operations.md) cover payment confirmation, refunds, chargebacks, holds and wallet reconciliation. The [mail and recovery service](api/mail-and-recovery.md) owns mailbox verification, recovery tokens and transaction receipt delivery.

[Merchant services](api/merchant.md) share one catalog and order lifecycle across personal and community stores. [Community transfers](api/community-transfers.md) use the same settlement and wallet services for store-issued assets, gifts and tips.
