# Cloud services

Choose a resource based on what needs to stay available after the client closes.

| Need | Resource | What persists |
| --- | --- | --- |
| Store project files | Workspace | Versioned files and retained history |
| Process one input | Sandbox job | Task status, outputs and explicit writes to the workspace |
| Work interactively | [Cloud computer](./cloud-computers) | Saved workspace files after sleep or shutdown |
| Continue agent work | Hosted Harness | Approved release, project revision and private checkpoints |
| Serve an application | App release | Pinned workspace revision and independent deployment state |

## Access

A Ninoid client uses its signed-in device session. A standalone Shadow deployment also accepts
user Bearer credentials. Storage, sandbox execution, interactive access, hosting and publishing
have separate grants. A project invitation does not grant access to another person's computer.

A workspace can be enabled without a compute host. For an account with storage only, start with
`GET /api/cloud/sandbox-workspaces` and `GET /api/cloud/sandbox-workspaces/quota/usage`.
An account without compute access receives `403` on the computer control endpoint.
Deployments with execution enabled also need a matching worker to pick up queued work.

## Saving and sharing

A terminal and desktop inside one running computer share a live filesystem. Other runtimes exchange
workspace revisions. Save changes and verify the returned revision before handing work to a job or
another host. A host failure can lose edits since the last completed sync.

A published application can read its release snapshot. Visitors can reach its public endpoint
without a Shadow session. Exclude private files, supply credentials separately and implement any
required visitor authentication in the app.

See the [cloud API reference](./cloud-api) and [SDK examples](./sdks).
