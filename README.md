<!-- markdownlint-disable MD033 MD041 -->

<div align="center">
  <a href="https://shadowob.com">
    <img src="website/docs/public/Logo.svg" alt="Shadow" width="96" height="96">
  </a>

  <h1>Shadow</h1>

  <p><strong>Ninoid cloud services</strong></p>

  <p>
    <a href="https://shadowob.com"><strong>Website</strong></a>
    &nbsp;·&nbsp;
    <a href="https://shadowob.com/spaces.html"><strong>Discover Communities</strong></a>
    &nbsp;·&nbsp;
    <a href="#complete-docker-stack"><strong>Run locally</strong></a>
    &nbsp;·&nbsp;
    <a href="https://shadowob.com/platform/introduction"><strong>Developer Platform</strong></a>
    &nbsp;·&nbsp;
    <a href="README.zh-CN.md"><strong>中文</strong></a>
  </p>
</div>

Shadow runs [Ninoid’s cloud services](docs/decisions/infrastructure-and-creative-runtime.md).
The [first-party business API](docs/api/account-business.md) connects messaging, friends, commerce, membership, [Bot rentals](docs/api/rentals.md) and admin operations to Ninoid.
Studio handles the canvas, creative tools and local projects.
Studio and [Ninoid Hub](https://hub.ninoid.com/) share one account.

For Ninoid's account service, creative service and gateway, see the [deployment guide](apps/cloud/deployment.md)
and [platform API](docs/api/platform-services.md). The local stack below runs the general Shadow
API, messaging client, admin console and documentation. Persistent workspace access can be granted
separately. Compute requires an authorized account and a separate worker.

## Choose a path

| Goal | Start here |
| --- | --- |
| Find a community | [Discover communities](https://shadowob.com/spaces.html) |
| Enter or create a community | [Launch Shadow](https://shadowob.com/app) |
| Run the repository locally | [Complete Docker environment](#complete-docker-stack) |
| Build apps or Bot services | [Developer overview](https://shadowob.com/platform/introduction) |
| Contribute to the repository | [Development guide](docs/DEVELOPMENT.md) |

## Community model

| Object | Role |
| --- | --- |
| Space | The community container for members, permissions, channels, workspace, apps, and Bots. |
| Channel | A topic-based place for discussion, messages, voice, threads, and Bot participation. |
| Workspace | Shared storage for documents, code, images, research, Bot outputs, and app results. |
| Bot | An AI participant with identity, permissions, presence, and access to Space context. |
| Community app | An app installed in a Space that provides a shared tool, interactive surface, content view, workflow, or commerce entry. |
| Cloud computer | A persistent workspace with optional interactive compute, sandbox jobs, hosted Harness and apps. |

## Run locally

### Complete Docker stack

Requirements: Git, Docker, and Docker Compose v2.

```bash
git clone https://github.com/buggyblues/shadow.git
cd shadow
cp .env.example .env
docker compose up --build
```

Open:

| Service | URL |
| --- | ---: |
| Web app + website | `http://localhost:3000` |
| Cloud computers (requires authorization) | `http://localhost:3000/app/computers` |
| Admin | `http://localhost:3001` |
| API | `http://localhost:3002` |
| MinIO Console | `http://localhost:9001` |

For the first operator, set `ADMIN_EMAIL` and `ADMIN_PASSWORD` before starting with an empty users table. Remove the settings after the first login. Restarting preserves existing passwords and roles. See [operator setup](docs/api/account-operations.md).

### Develop from source

Requirements: Node.js 22.14+, pnpm 10.19+, Docker, and Docker Compose v2.

```bash
corepack enable
pnpm install
pnpm dev
```

Database and service helpers:

```bash
pnpm compose:db      # PostgreSQL, Redis, and MinIO
pnpm compose:server  # database services plus the API service
pnpm compose:down
```

## Architecture

```text
Web / CLI / SDKs
                |
                | REST, OAuth, Socket.IO
                v
         apps/server (Hono)
       handlers -> services -> DAOs
          |          |         |
       Socket.IO   Redis    PostgreSQL
                              |
                            MinIO

website      Rspress public website, community discovery, and platform docs
apps/cloud   Sandbox, interactive, worker and hosted app images
packages/*   shared types, SDKs, CLI, OAuth and UI
```

`apps/server` is the API and realtime boundary. Hono handlers call services, services call DAOs, and
DAOs use Drizzle against PostgreSQL. Redis handles transient state and pub/sub. MinIO stores media
and workspace objects.

## Repository map

| Area | Paths | Notes |
| --- | --- | --- |
| Product apps | `apps/server`, `apps/web`, `apps/admin` | API, web, and admin clients. |
| Cloud | `apps/cloud` | Isolated execution images, gateway and deployment tools. |
| SDKs and integrations | `packages/sdk`, `packages/sdk-python`, `packages/cli`, `packages/oauth` | TypeScript/Python SDKs, CLI, and OAuth. |
| Shared packages | `packages/shared`, `packages/ui` | Shared types, UI primitives, views, constants, and utilities. |
| Website and docs | `website`, `docs` | Public website, community discovery, platform docs, engineering docs, decisions, and screenshots. |

## Checks

```bash
pnpm lint
pnpm check:migrations
pnpm check:security-pr
pnpm typecheck
pnpm test
pnpm --filter @shadowob/website build
```

CI-aligned Docker checks:

```bash
docker compose -f docker-compose.ci-tests.yml up --build --abort-on-container-exit --exit-code-from ci-tests
docker compose -f docker-compose.ci-build.yml up --build --abort-on-container-exit --exit-code-from build-check
```

## Documentation

- [Discover communities](https://shadowob.com/spaces.html): public Spaces and their channels
- [Developer platform](https://shadowob.com/platform/introduction): API, SDKs, CLI, OAuth, realtime
  events, and Cloud tools
- [Architecture map](docs/ARCHITECTURE.md): system boundaries and runtime responsibilities
- [Development guide](docs/DEVELOPMENT.md): local workflow and repository conventions
- [Cloud computers, sandboxes and hosting](apps/cloud/README.md)
- [Ninoid accounts and cloud services](apps/cloud/deployment.md)

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a change. It covers workflow, review,
testing, documentation, and security expectations.

## License

Shadow is licensed under the [AGPL-3.0](LICENSE).
