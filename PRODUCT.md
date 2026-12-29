# Shadow · Ninoid cloud services

Shadow runs Ninoid’s cloud services. Ninoid keeps and integrates Shadow’s existing instant messaging, friends, marketplace, membership and admin console. The [service decision](docs/decisions/infrastructure-and-creative-runtime.md) defines ownership and acceptance criteria. The [deployment guide](apps/cloud/deployment.md) describes what the gateway serves today.

## Users

Creators and teams use Ninoid Studio to create and edit projects. They sign in with the same account in Studio and Hub. Developers can use Shadow's SDKs and APIs to integrate online services.

## Product Purpose

Shadow manages identity, cloud projects, collaboration, community, commerce and compute. A shared account identifies the user. Project roles, friendships, purchases, membership benefits, administration and device access have separate authorization rules. Persistent workspaces, isolated jobs, cloud computers, hosted Harness workers and applications have separate resource lifecycles. Studio owns the editing experience, document formats, desktop environment and local runtimes.

## Hosting user programs

Creators bring a Bot, a personal assistant or an app. The [compute design](docs/decisions/rfc-0002-machine-connector.md) covers user-owned machines and hosted Linux environments. The [development runtime](apps/cloud/compute/README.md) runs a user's program, tracks its releases and reports health. Users can deploy a message handler or a private HTTP service directly. An interactive Linux computer is optional. Services started only inside a computer depend on that computer.

A personal assistant can be deployed if it implements a supported entry protocol. If a provider already runs it, Studio can connect an authorized assistant to a project. In that case the provider controls execution, availability and model charges. A connection alone allocates no compute. Ninoid Cloud does not bundle an agent or a model subscription. Separate approval is required for tools, secrets and outbound access.

## Design Principles

1. Keep the account consistent across Studio and Hub. Access to a shared project and access to a personal workspace have separate grants.
2. Show which project, device or runtime an action affects. A workspace can be available while compute is disabled.
3. Distinguish queued and running work. Include clear recovery steps for failed saves and stale versions.
4. Keep project discussions tied to project membership. Make public publishing and commerce actions explicit.

## Accessibility & Inclusion

Use accessible labels for icon-only actions, visible focus states, sufficient contrast for muted text, standard modal semantics, and reduced-motion-safe state transitions.
