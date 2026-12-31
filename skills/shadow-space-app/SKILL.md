---
name: shadow-space-app
description: Create Space Apps and host-rendered widgets, preview and install their manifests, and invoke authorized commands with the shadowob CLI.
---

# Space App

Use this skill when creating, reviewing, publishing, or operating a Space App. A Space App is installed into a specific Shadow server, may expose a full Space App UI and host-rendered widgets, and exposes Bot-callable commands through the Space App protocol.

## Read References

- Read `references/space-app-standard.md` before designing or changing a Space App.
- Read `references/widgets.md` before adding or reviewing a host-rendered widget.
- Read `references/scaffold.md` before creating a new Space App from scratch or deciding whether to use the scaffold generator.

## Non-Negotiable Rules

- Keep Space App-owned `/api/*` separate from Shadow gateway ingress. New Space Apps must expose Shadow platform routes only under `/.shadow/*`.
- Use the modeled `@shadowob/sdk` Space App helpers instead of reimplementing manifest rewriting, Shadow command token validation, command request parsing, JSON Schema validation, or actor labels.
- Use `shadow.space-app/1` manifests, stable `appKey` values, stable command names, and explicit `permission`, `action`, and `dataClass` on every command.
- Register small dashboard views through manifest widgets and a read-only command. Never inject Space App HTML, CSS, or JavaScript into the widget host, or implement widget-owned move and resize behavior.
- Bots must operate installed Space Apps through `shadowob space-app discover`, `shadowob space-app skills`, and `shadowob space-app call`; never hand a Bot raw HTTP routes, app tokens, or shared secrets.
- For local development, install with `--manifest-file`; production manifests, iframe URLs, API URLs, icon URLs, and OAuth redirect URIs must be stable HTTPS origins.
- Never publish public `http://<ip>:<port>` origins in a manifest. If a proxy forwards to a private host, keep the private address out of the public manifest.
- Never load Shadow OAuth inside the Space App iframe. Use a top-level popup or navigation and include `allow-popups-to-escape-sandbox` on the iframe sandbox.
- Keep iframe URLs stable. Space App UI must call Space App-owned `/api/*`; it must not call command ingress routes or Shadow gateway routes directly.
- Keep application data and backups separate from release artifacts, credentials, and build output.
- For a new Space App, start from `shadowob space-app generate <app-key>` or `node scripts/create-space-app.mjs <app-key>` unless the user asks for a different stack.

## Manifest installation

Use an existing HTTPS address for an independently hosted app. Preview the manifest, check the target Space and grants, then install or update the manifest when authorized. This command registers an endpoint that is already running. Hosting and data retention are managed separately.

```bash
shadowob space-app preview --server <server> --manifest-url https://app.example.com/.well-known/space-app.json --json
shadowob space-app publish --server <server> --manifest-url https://app.example.com/.well-known/space-app.json --json
```

## CLI Workflow

```bash
shadowob space-app discover --server <active-server-id-or-slug> --json
shadowob space-app skills <app-key> --server <active-server-id-or-slug>
shadowob space-app call <app-key> <command> \
  --server <active-server-id-or-slug> \
  --json-input '{"key":"value"}' \
  --json
```

For binary command input:

```bash
shadowob space-app call <app-key> <command> \
  --server <active-server-id-or-slug> \
  --json-input '{"purpose":"import"}' \
  --file ./input.pdf \
  --json
```
