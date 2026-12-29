# Cloud computers

A computer connects one persistent workspace to optional interactive compute, an agent and a
published app. These resources have independent lifecycles. The standalone web client opens
the computer list at `/app/computers`.

## Create or attach

For a compute-enabled account, read `GET /api/cloud/computers` and check `canLaunch`, `canAccess`,
`canHost`, `canRunCode` and `canPublish` before offering actions.

```http
POST /api/cloud/computers
Content-Type: application/json
Idempotency-Key: sample-project-1

{"name":"Sample","template":"node"}
```

The response contains `id` and `workspaceId`. Use a fresh key for each creation and reuse the same
key and body for retries. The default request creates a workspace without starting a container.
To attach an existing workspace, send only `workspaceId`. Available starters are `blank`, `static`,
`node` and `python`.

## Run and save

Create the interactive runtime with `PUT /api/cloud/computers/:id/runtime` and an empty object,
or include `launch: true` during creation. Check `runtime.ready` before connecting. A queued request
may still be waiting for host capacity.

Send `POST /api/cloud/computers/:id/actions` with the current `runtime.generation` and one of
`start`, `sleep`, `wake`, `stop`, `restart`, `resize` or `destroy`. A resize includes a complete
specification. On `409` read the latest state before retrying.

```json
{"action":"resize","generation":1,"spec":{"cpu":2,"memoryMiB":3072,"diskMiB":1024,"idleMinutes":30}}
```

Sleep saves workspace changes and releases the interactive runtime. Process memory and temporary
files are discarded. The hosted agent and application have separate controls.

## Connect

Request a ticket with `POST /api/cloud/computers/:id/access`. Use `mode` of `terminal`, `files`,
`desktop`, `preview` or `port`. For the last two modes include the container's local port.
The response contains `url`, `protocol` and `expiresAt`. Pass the two WebSocket subprotocols
`binary` and the returned `protocol` in order. The ticket is single-use and expires after 30 seconds.
Obtain a new one on reconnect. Keep the protocol out of logs and URLs.

See [workspace and hosting APIs](./cloud-api).
