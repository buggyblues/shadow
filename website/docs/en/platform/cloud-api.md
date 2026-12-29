# Cloud API reference

All paths use the `/api/cloud` prefix. Check [account access](./cloud) first. For creation, lifecycle and interactive access, see [Cloud computers](./cloud-computers).

Use `?limit=30` for workspaces, hosting instances and cloud computers. Pass the returned `next`
as the next request's `cursor` until it is `null`. Pages contain at most 100 items. Workspace
history uses a separate `before` parameter.

## Workspaces

Retained versions can still consume quota. On `409` read the latest revision and reconcile local changes before submitting again.

| Method | Relative path | Details |
| --- | --- | --- |
| GET, POST | `/sandbox-workspaces` | List workspaces or create one. |
| GET, PUT | `/sandbox-workspaces/:id` | Read a revision or replace its file list against the current `revision`. |
| GET, PUT, DELETE | `/sandbox-workspaces/:id/file` | Supply `revision` and URL-encoded `path`. Upload and download raw bytes. |
| GET | `/sandbox-workspaces/:id/history` | Page through retained versions with `before` and `limit`. |
| POST | `/sandbox-workspaces/:id/restore` | Use `revision` and `from` to create a new head from an older version. |
| GET | `/sandbox-workspaces/quota/usage` | Read byte usage, quota, versions, objects and maximum transfer. |

## Sandbox jobs

Code execution needs an additional grant. A job only writes declared output paths back to its workspace.

| Method | Relative path | Details |
| --- | --- | --- |
| POST | `/sandbox-jobs` | Submit a job with an `Idempotency-Key`. |
| GET | `/sandbox-jobs/:id` | Read job state and completion time. |
| POST | `/sandbox-jobs/:id/cancel` | Request cancellation. Check the final state before retrying. |
| GET | `/sandbox-jobs/:id/artifact` | Read the result of a successful job. |

## Hosted Harness

All hosting POST requests require an `Idempotency-Key`. A rollback also needs the target `revision`.

| Method | Relative path | Details |
| --- | --- | --- |
| GET | `/hostings/releases` | Read the approved release catalog. |
| GET, POST | `/hostings` | List instances or create a stopped instance with `name` and `releaseId`. |
| GET | `/hostings/:id` | Read desired state, observed state and revision history. |
| POST | `/hostings/:id/revisions` | Submit `generation` and `releaseId` to publish a revision. |
| POST | `/hostings/:id/actions` | Use `generation` and `action`. Supports `start`, `drain`, `stop` and `rollback`. |

## Applications

A release pins a snapshot. Application rollback leaves the working files unchanged.

| Method | Relative path | Details |
| --- | --- | --- |
| PUT | `/computers/:id/app` | Publish the current workspace `revision` with the current app `generation` and `entry`. |
| POST | `/computers/:id/app` | Use `generation` and `rollbackTo` to switch to a previous release. |
| DELETE | `/computers/:id/app` | Unpublish with the current app `generation`. |
| GET | `/computers/:id/app/logs` | Read recent sampled output by generation. |
| PUT, POST, DELETE | `/computers/:id/app/domain` | Request, verify or remove a custom domain. |
