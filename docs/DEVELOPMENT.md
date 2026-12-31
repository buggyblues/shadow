# Development

This guide covers local development, documentation ownership, and CI-aligned checks for the current
Shadow monorepo. Start with [Ninoid cloud service responsibilities](decisions/infrastructure-and-creative-runtime.md). Verify each affected deployment entry point and its clients before retiring duplicate code.

## Prerequisites

- Node.js 22.14+
- pnpm 10+
- Docker and Docker Compose v2
- For the Ninoid release build, use Node.js 24 and the [isolated staging workflow](../apps/cloud/deployment.md).

Install dependencies:

```bash
pnpm install
cp .env.example .env
```


## Local Startup

Run the full stack in Docker:

```bash
docker compose up --build
```

Run local hot reload against Docker infrastructure:

```bash
pnpm dev
```

`pnpm dev` starts PostgreSQL, Redis, and RustFS through Docker Compose, stops any compose-managed app
containers that could occupy dev ports, then runs the server, web app, and admin app through package
`dev` watchers.

Run the compose-managed server stack without frontend containers:

```bash
pnpm compose:dev
```

Useful compose helpers:

```bash
pnpm compose:db
pnpm compose:server
pnpm compose:db:stop
pnpm compose:down
```

For split terminals, start shared infrastructure first and then run package-local dev watchers:

```bash
pnpm compose:db
pnpm --filter @shadowob/server dev
pnpm --filter @shadowob/web dev
pnpm --filter @shadowob/admin dev
```

Local service ports:

| Service | URL |
|---|---:|
| Web + website | `http://localhost:3000` |
| Admin | `http://localhost:3001` |
| API | `http://localhost:3002` |
| RustFS S3 | `http://localhost:9000` |

## Package Commands

| Package | Common commands |
|---|---|
| `@shadowob/server` | `pnpm --filter @shadowob/server test`, `pnpm --filter @shadowob/server db:migrate` |
| `@shadowob/web` | `pnpm --filter @shadowob/web dev`, `pnpm --filter @shadowob/web typecheck` |
| `@shadowob/admin` | `pnpm --filter @shadowob/admin dev`, `pnpm --filter @shadowob/admin typecheck` |
| `@shadowob/website` | `pnpm --filter @shadowob/website dev`, `pnpm --filter @shadowob/website build` |
| `@shadowob/sdk` | `pnpm --filter @shadowob/sdk build`, `pnpm --filter @shadowob/sdk test` |
| `@shadowob/cli` | `pnpm --filter @shadowob/cli build`, `pnpm --filter @shadowob/cli test` |

## Formatting And Linting

Use Biome. Do not use Prettier in this repository.

```bash
pnpm lint
pnpm lint:fix
pnpm format
pnpm exec biome check --write <paths>
```

For changed docs/code files, prefer targeted formatting while iterating:

```bash
pnpm biome format --write README.md docs/ARCHITECTURE.md docs/DEVELOPMENT.md
```

## Typecheck, Tests, And CI Parity

Focused local checks are useful during implementation:

```bash
pnpm typecheck
pnpm test
pnpm --filter @shadowob/server test
pnpm --filter @shadowob/web typecheck
pnpm test:cloud-images
```

Before relying on results for CI, run the Docker Compose stack that matches CI:

```bash
docker compose -f docker-compose.ci-tests.yml up --build --abort-on-container-exit --exit-code-from ci-tests
docker compose -f docker-compose.ci-build.yml up --build --abort-on-container-exit --exit-code-from build-check
docker compose -f docker-compose.e2e.yml up --build --abort-on-container-exit --exit-code-from e2e-runner
```

E2E session state defaults to `.tmp/e2e/session.json`. Reusable product screenshots live under
`docs/e2e/screenshots`; the website build copies the referenced artifacts into
`website/doc_build/screenshots`.

## Database

Server schema and migrations live in `apps/server/src/db`.

```bash
pnpm db:generate
pnpm db:migrate
pnpm db:studio
```

When changing schema or API behavior, update migrations, server tests, SDK types, CLI commands,
website platform docs, and Web consumers.

## Documentation Ownership

`website/docs` contains public product and platform documentation. Service contracts live in `docs/api`.

- English product docs: `website/docs/en`
- English platform/API docs: `website/docs/en/platform`
- Chinese product docs: `website/docs/zh`
- Chinese platform/API docs: `website/docs/zh/platform`
- Public doc assets: `website/docs/public`

Root `docs` is for repository-level engineering material:

- `docs/api` for engineering contracts
- `docs/ARCHITECTURE.md`
- `docs/DEVELOPMENT.md`
- `docs/development`
- `docs/design-system`
- `docs/decisions`
- `docs/e2e/screenshots`

Do not recreate wiki, onboarding, branding, PRD, research, or loose attachment directories under
root `docs`. Keep development plans, design-system notes, decision records, and reusable E2E
screenshot assets in their existing directories.

## API And SDK Sync

For API changes, update every affected surface:

1. Server handlers, validators, services, DAOs, and tests.
2. Website platform docs under `website/docs/*/platform`.
3. TypeScript SDK in `packages/sdk`.
4. Python SDK in `packages/sdk-python` when the endpoint is exposed there.
5. CLI commands in `packages/cli` when the endpoint is part of automation.
6. Web consumers when user-facing behavior changes.

## UI And i18n

All user-facing UI copy must go through the relevant i18n system. This applies to web,
admin, Hub and website pages.

Keep UI consistent with the existing component systems and avoid hardcoded labels,
placeholders, errors, notifications, tooltips, and page titles.

## Security Checklist

Security-sensitive changes need explicit actor/resource/action/capability/data-class thinking.

- Auth middleware must populate an actor; services should not rely only on handler-level checks.
- Resource access must combine scope/capability and resource membership/access.
- Wallet mutations must flow through `LedgerService`.
- Media downloads must remain behind app authorization or signed grants. Identity images such as user avatars, server icons, and Bot avatars are public display assets and should use stable avatar URLs instead.
- Cloud/provider URLs need SSRF guards and redirect protections.
- Cloud runtime env must reject reserved key collisions.
- Execution hosts select trusted images. Validate workload inputs and account capabilities at the API.
- JSON/config inputs need size, depth, key, and array limits.
- AI generation endpoints need capability checks, rate/budget controls, token estimates, and audit entries.
- Secrets and provision state must be redacted before logging or persistence.

Run:

```bash
pnpm check:security-pr
```

## Cloud development

Use the [Ninoid release guide](../apps/cloud/deployment.md) to stage the Hub and Studio
gateway. The generic Compose stack runs the messaging API and web app. It does not start compute workers.

- Each account can manage private storage and stopped computers. Configure a dedicated private `SHADOW_WORKSPACE_BUCKET` for files.
  [Workspaces](api/sandbox-jobs.md) count retained data against the account quota.
- For compute, prepare a separate local host and follow [the runtime image guide](../apps/cloud/README.md).
  [Cloud computers](api/cloud-control.md), [interactive access](api/computer-access.md),
  [Harness](api/harness-hostings.md) and [application hosting](api/workspace-apps.md)
  have independent grants and host configuration.
- Run `pnpm test:cloud-images` for offline image and lease tests with Node, npm and Python 3 with pip.
  The container probes require a local Docker daemon.

## Release-Oriented Checks

Use the aggregate checks before publishing or opening a high-risk PR:

```bash
pnpm check:all
pnpm build
pnpm check:security-pr
```

For package publication, keep versions aligned:

```bash
pnpm check:sdk-versions
pnpm publish:packages
```
