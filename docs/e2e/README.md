# E2E Screenshot Pipeline

This directory stores reusable screenshot artifacts for Shadow docs and README workflows.

## What it covers

The screenshot pipeline has two tracks:

- reusable website docs screenshots that are explicitly referenced by `website/docs`
- product documentation screenshots generated from an independent, seed-stable product scenario

README images should use current product screenshots from `docs/e2e/screenshots`, not the removed
legacy marketing gallery.

## Key files

- `session.json` — generated runtime session metadata for the current run
- `screenshots/` — exported PNG artifacts
- `../../scripts/e2e/seed-screenshot-env.mjs` — prepares reusable scenario data
- `../../scripts/e2e/docs-screenshot-faker.mjs` — deterministic business faker for docs screenshots
- `../../scripts/e2e/seed-docs-screenshot-env.mjs` — prepares the IM / Cloud Computers docs scenario
- `../../apps/web/e2e/00_im_navigation.spec.ts` — login, discovery, and shared channel navigation
- `../../apps/web/e2e/04_docs_screenshots.spec.ts` — product docs screenshot flow
- `../../docker-compose.e2e.yml` — dedicated screenshot/E2E compose stack

## Local usage

From the repository root:

- `pnpm e2e:screenshots:all`
- `pnpm e2e:screenshots:local`
- `pnpm e2e:screenshots:seed`
- `pnpm e2e:screenshots:web`
- `pnpm e2e:docs-screenshots:local`
- `pnpm e2e:docs-screenshots:seed`
- `pnpm e2e:docs-screenshots:web`

Use an isolated local web and API stack for screenshot generation. The seed creates sample users,
channels, files and shop records. The local Compose configuration disables request throttling for the
fixture setup. Opening the computer page does not require allocating a runtime.

The docs-specific flow uses `DOCS_SCREENSHOT_SEED` to keep generated names, avatars, server
branding, workspace files, messages, agents, and shop data stable.
It creates separate IM scenes for travel, gaming, family, drawing, and music so product
docs can show channels, files, and Bot conversations. Screenshots use a
1600x1000 CSS viewport with `E2E_SCREENSHOT_DEVICE_SCALE_FACTOR=2`, producing retina-ready
3200x2000 PNG files:

Seeded visual assets must come from `website/docs/public`: workspace photos,
server icons, Bot/user avatars, and Space App icons are uploaded from that public asset tree. The
generated session records the selected public paths in `publicAssets` so stale screenshots can be
traced back to the source assets that produced them.

```sh
DOCS_SCREENSHOT_SEED=shadow-docs-v1 pnpm e2e:docs-screenshots:local
```

The seed step writes `.tmp/e2e/docs-screenshot-session.json`. The Playwright step reads that file
and refreshes:

- `docs-im-travel-home.png`
- `docs-im-gaming-channel.png`
- `docs-im-family-file.png`
- `docs-im-art-cloud-computer.png`
- `docs-im-music-channel.png`

## Docker usage

From the repository root:

- `pnpm compose:e2e:screenshots`

This uses the dedicated compose file and writes artifacts back into this folder. The compose
screenshot stack disables rate limits by default through `SHADOWOB_DISABLE_RATE_LIMITS` and opens
the computer entry without allocating a cloud runtime.

## Notes

- registration is open for basic accounts; screenshot seeds use admin-created invite codes when they need member capabilities
- the docs seed has its own stable server, user, Bot, and file data
- screenshots are intended to be reusable in README, docs, or release materials

## README image slots

README image assets should reference authenticated product surfaces from `docs/e2e/screenshots/*`.

## Current website docs artifact set

- `21-oauth-create-form.png` — OAuth app creation form
- `23-oauth-app-card.png` — OAuth app card
- `23b-oauth-edit-form.png` — OAuth app edit form
- `23c-oauth-app-card-with-logo.png` — OAuth app card with logo
- `27-oauth-authorize-consent.png` — OAuth authorization consent screen
- `28-oauth-authorize-redirect-success.png` — OAuth redirect success
- `33-tavern-lobby-channel.png` — Tavern lobby channel
- `34-tavern-bar-channel.png` — Tavern bar channel
- `35-tavern-smithy-channel.png` — Tavern smithy channel
- `36-tavern-arena-channel.png` — Tavern arena channel
- `37-tavern-quest-board.png` — Tavern quest board
