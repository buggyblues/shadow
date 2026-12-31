# 云电脑

一台云电脑关联一个持久工作区，可以按需添加交互环境、Agent 和已发布应用。它们分别管理运行状态。独立部署的 Web 客户端可从 `/app/computers` 打开列表。

## 创建或关联

已开通计算的账号先读取 `GET /api/cloud/computers`。根据 `canLaunch`、`canAccess`、`canHost`、`canRunCode` 和 `canPublish` 显示可用操作。

```http
POST /api/cloud/computers
Content-Type: application/json
Idempotency-Key: sample-project-1

{"name":"示例项目","template":"node"}
```

响应包含 `id` 和 `workspaceId`。每次创建使用新键，重试时沿用原来的键和请求内容。默认只创建工作区。要关联已有工作区，请只提交 `workspaceId`。新工作区的初始内容可选 `blank`、`static`、`node` 或 `python`。

## 运行与保存

向 `PUT /api/cloud/computers/:id/runtime` 提交空对象可以创建交互环境，也可以在创建时指定 `launch: true`。连接前检查 `runtime.ready`。已排队的请求可能还在等宿主机释放资源。

向 `POST /api/cloud/computers/:id/actions` 提交当前的 `runtime.generation` 和操作。支持 `start`、`sleep`、`wake`、`stop`、`restart`、`resize` 和 `destroy`。调整规格时传入完整配置。遇到 `409` 时，先重新读取状态再决定是否重试。

```json
{"action":"resize","generation":1,"spec":{"cpu":2,"memoryMiB":3072,"diskMiB":1024,"idleMinutes":30}}
```

休眠会同步文件并释放交互环境。进程内存和临时文件不会保留。托管的 Agent 和已发布应用单独控制。

## 连接

使用 `POST /api/cloud/computers/:id/access` 申请票据。`mode` 支持 `terminal`、`files`、`desktop`、`preview` 和 `port`。后两种模式需传入容器内的服务端口。返回 `url`、`protocol` 和 `expiresAt`。打开 WebSocket 时依次传入 `binary` 和返回的 `protocol` 两个子协议。票据有效期 30 秒，只能使用一次，重连需重新申请。不要把票据写入日志或 URL。

参阅[工作区与托管接口](./cloud-api)。
