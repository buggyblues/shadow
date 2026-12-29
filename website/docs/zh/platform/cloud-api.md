# 云端 API 参考

所有路径以 `/api/cloud` 开头。请先确认[账号权限](./cloud)。云电脑的创建、运行和访问见[云电脑](./cloud-computers)。

工作区、托管实例和云电脑的列表支持 `?limit=30`。客户端把响应中的 `next` 原样传入下一页的 `cursor`，直到 `next` 为 `null`。每页上限 100 条。工作区的版本历史单独使用 `before` 翻页。

## 持久工作区

历史版本仍可能占用配额。遇到 `409` 时重新读取最新版本，先合并改动再提交。

| 方法 | 相对路径 | 说明 |
| --- | --- | --- |
| GET, POST | `/sandbox-workspaces` | 列出或创建当前用户的工作区。 |
| GET, PUT | `/sandbox-workspaces/:id` | 读取指定版本，或基于当前 `revision` 整体替换文件列表。 |
| GET, PUT, DELETE | `/sandbox-workspaces/:id/file` | 传入 `revision` 和经过 URL 编码的 `path`，使用原始字节上传和下载文件。 |
| GET | `/sandbox-workspaces/:id/history` | 使用 `before` 和 `limit` 分页读取历史版本。 |
| POST | `/sandbox-workspaces/:id/restore` | 提交 `revision` 和 `from`，用旧版内容创建新版本。 |
| GET | `/sandbox-workspaces/quota/usage` | 读取用量、配额、版本数、对象数和单次传输上限。 |

## 沙盒任务

执行代码需要额外授权。沙盒只会将指定的输出路径回写工作区。

| 方法 | 相对路径 | 说明 |
| --- | --- | --- |
| POST | `/sandbox-jobs` | 携带 `Idempotency-Key` 提交任务。 |
| GET | `/sandbox-jobs/:id` | 读取任务状态和结束时间。 |
| POST | `/sandbox-jobs/:id/cancel` | 申请取消，先确认最终状态再决定是否重试。 |
| GET | `/sandbox-jobs/:id/artifact` | 读取已成功任务的结果。 |

## Harness 托管

托管的所有 POST 都需要 `Idempotency-Key`。回滚时另传目标 `revision`。

| 方法 | 相对路径 | 说明 |
| --- | --- | --- |
| GET | `/hostings/releases` | 读取获准运行的发行版目录。 |
| GET, POST | `/hostings` | 列出实例，或提交 `name` 和 `releaseId` 创建停止状态的实例。 |
| GET | `/hostings/:id` | 读取目标状态、实际状态和历史版本。 |
| POST | `/hostings/:id/revisions` | 传入 `generation` 和 `releaseId` 发布新版本。 |
| POST | `/hostings/:id/actions` | 传入 `generation` 和 `action`，支持 `start`、`drain`、`stop` 和 `rollback`。 |

## 应用托管

应用绑定固定快照。回滚应用不会修改工作区内容。

| 方法 | 相对路径 | 说明 |
| --- | --- | --- |
| PUT | `/computers/:id/app` | 使用工作区当前 `revision`、应用当前 `generation` 和入口 `entry` 发布。 |
| POST | `/computers/:id/app` | 使用 `generation` 和 `rollbackTo` 切回旧发布版本。 |
| DELETE | `/computers/:id/app` | 使用应用当前 `generation` 下线。 |
| GET | `/computers/:id/app/logs` | 按发布代次读取近期日志样本。 |
| PUT, POST, DELETE | `/computers/:id/app/domain` | 申请、验证或移除自定义域名。 |
