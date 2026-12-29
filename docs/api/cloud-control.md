# 云电脑控制面

同一台电脑的独立应用、访问授权及版本管理见 [RFC 0002](../decisions/rfc-0002-machine-connector.md) 与[应用库接口](independent-computer-apps.md)。

一台云电脑关联一个持久工作区。交互式 Linux、沙盒任务、后台 Agent 与[已发布应用](workspace-apps.md)可独立运行。休眠只关闭交互式容器。通过 `/api/cloud/computers` 管理电脑。Ninoid 云项目通过[项目服务](platform-services.md#项目群聊和云电脑)关联用户获准使用的电脑。项目成员不会因此获得私人工作区权限。[旧计算接口迁移](platform-services.md#旧接口迁移)仅适用于表中列出的入口。

## 权限和运行条件

Ninoid 网关使用[同源设备会话](platform-services.md#工作区和计算权限)，独立通用虾豆 API 也支持用户 Bearer 凭证。电脑控制面要求 `SHADOW_SANDBOX_USERS` 授权。仅配置 `SHADOW_WORKSPACE_USERS` 可以独立使用[持久化工作区](sandbox-jobs.md#持久化工作区)，访问电脑列表仍返回 403。执行代码还需要 `SHADOW_SANDBOX_CODE_USERS`，托管还需要 `SHADOW_HARNESS_USERS`。未获托管授权时返回空发行版列表和空托管视图。用户无法通过控制面选择物理节点、注入凭证或指定镜像。

启用 [工作区存储和沙盒执行器](sandbox-jobs.md) 和[交互网关](computer-access.md)。交互电脑使用 RustFS 与 SHADOW_ACCESS_USERS，账号无需 Harness 授权。要使用独立 Agent，按 [Harness 托管](harness-hostings.md) 配置共享数据库、RustFS、发行版目录和各宿主机的协调进程。在宿主机配置绑定之前可先创建停止状态的托管实例。绑定文件中的 hostingId、userId、workspaceId、revision 必须与实例、所有者、工作区和固定的 seedRevision 对应。各候选节点仍需独立配置受信任的绑定文件、镜像和网络。

## GET /api/cloud/computers

账号启用 `appLibrary: true` 后，通过 `/api/cloud/computers/apps?computerId=<id>` 分页获取独立应用，省略电脑 ID 可管理所有来源。应用由各自的 ID 定位，电脑响应内的 `app` 字段仅描述历史单应用。

基础电脑列表需应用 `0145_workspace_accounting`。Studio 同机多 Bot 需迁移至 `0152`。按工作区 ID 升序读取当前账号的有效电脑，已销毁的回执不会进入列表。单页在同一数据库快照内读取，响应禁止缓存。每一页的 usage 均为账号总量。

`GET /api/cloud/computers` 始终返回 `computers`、用量等摘要和 `next`。下一页将 `next` 原样作为 `cursor` 传回，值为 `null` 时结束。首屏省略 `cursor`，`limit` 默认 30，取值 1 到 100。非法值、重复参数和未知参数返回 400。SDK 的 `getComputerControl()` 和 `get_computer_control()` 自动取完整列表，可改用 `getComputerControlPage({ limit, cursor })` 和 `get_computer_control_page(limit=30, cursor=cursor)` 按页读取。

- `usage` 沿用工作区账户配额统计，含 bytes、quota、versions、objects 和 maxTransfer。工作区历史与托管检查点共享去重后的字节用量。
- `canLaunch` 表示此账号可申请独立交互电脑。需要 API 配置工作区桶、网关路由和执行权限。无匹配节点时进入 queued。
- `runtime` 为 null 或独立电脑的 generation、spec、desired、status、ready、issue、lastActiveAt、lastSyncAt。desired 可为 running、sleeping、stopped。status 可为 queued、starting、ready、draining、recovering、stopped、failed。issue 可为 null、start_failed、save_failed、lease_lost。只在 ready 为 true 时申请[访问票据](computer-access.md)，租约密钥不可见。
- `canAgent` 和 `computers[].agentEnabled` 仅用于[云电脑项目轮次](project-agents.md#用户-api)。Studio 原生 Bot 通过[项目专属的托管目标](project-agents.md#studio-托管目标)选择执行位置。
- `canRunCode`、`canHost` 和 `releases` 分别表示执行权限、托管权限和可选的 Ninoid releaseId。
- `computers[]` 包含稳定的 id、workspace、jobs、hosting、studioBots。workspace 为当前工作区头部元数据。jobs 包括最近五条及全部未结束任务，按创建时间倒序，仅返回 id、task、status、createdAt、workspace、writeStatus。任务、日志和输出内容仍从沙盒 API 获取。
- `computers[].studioBots` 为该电脑的 Studio Bot 绑定数组，无绑定时返回 `[]`。每项包含 `projectId`、`botId`、`computerAccess`（`isolated`、`workspace` 或 `desktop`）和布尔值 `ready`。每个 Bot 独立持有执行租约，请按 `projectId` 和 `botId` 读取对应的 `ready`。同一台电脑可以同时有已就绪和等待启动的 Bot。
- `hosting` 保留独立托管的原有语义。即使 `hosting` 为 `null`，也应读取 `studioBots`。托管摘要增加 seedRevision、releaseId、placement、eligible、available、leaseExpiresAt 和 checkpoint。checkpoint 仅含 revision、createdAt，存在租约时限定到该执行身份。eligible 是匹配发行版和当前租约身份的在线宿主机数量，available 是其中同时满足槽位与运行时资源预算的宿主机数。ready 需要有效租约、近期心跳和匹配的发布版本及操作代次。

| placement | 含义 |
| --- | --- |
| stopped / draining | 期望停止或排空，实际进度见 status |
| unavailable | 尚无租约且没有匹配的在线宿主机 |
| queued | 有候选节点，等待分配 |
| assigned | 已持有有效租约，Worker 可能仍在启动 |
| recovering | 租约过期，等待重新分配 |

两套 SDK 的整页和全量查询均返回 `ShadowManagedComputer.studioBots`。下例节选同一台电脑的两个独立绑定，具体授权范围见[原生 Bot 创建向导](project-agents.md#studio-托管目标)。

```json
{
  "id": "d2ddae09-a749-41e9-be8c-699772473b04",
  "hosting": null,
  "studioBots": [
    { "projectId": "P_01", "botId": "agent-cbe655d865824333820c26326823c056", "computerAccess": "workspace", "ready": true },
    { "projectId": "P_02", "botId": "agent-427cded4dc1241a2b36d2add9ee7f9d3", "computerAccess": "desktop", "ready": false }
  ]
}
```

## POST /api/cloud/computers

提交 `{"name":"项目 A"}` 或 `{"workspaceId":"<uuid>"}`。必须提供 Idempotency-Key，允许 1 至 128 个英文字母、数字、点、下划线、冒号和连字符。成功返回 201 和 `{id,workspaceId}`。同一用户重复相同请求返回 200。更改请求内容或重复导入已关联的工作区返回 409。不存在或其他用户的工作区返回 404。配额不足返回 413。

创建时可选填 template，取值为 blank、static、node 或 python。导入已有工作区时禁止指定模板。两种请求均支持 `launch:true` 和可选的完整 spec。默认仅创建工作区。提供 spec 必须同时启用 launch。交互电脑默认 1 核、1536 MiB 内存、512 MiB 运行盘和 30 分钟空闲休眠。启动请求不等待 Docker 创建完成。没有交互权限时返回 403，事务不会遗留空项目。

```ts
const project = await client.createManagedComputer({name: 'Demo', template: 'node', launch: true}, crypto.randomUUID())
```

```python
project = client.create_managed_computer(key, name="Demo", template="node", launch=True)
```

## PUT /api/cloud/computers/:id/runtime

为已有工作区添加独立电脑。提交 `{}` 或 `{"spec":{"cpu":2,"memoryMiB":3072,"diskMiB":1024,"idleMinutes":30}}`。旧绑定需先停机。返回 201 和 `{id,generation}`，重复调用返回 200 和现有代次，调整配置使用 resize。SDK 方法为 `provisionComputerRuntime` 和 `provision_computer_runtime`。

## PUT /api/cloud/computers/:id/hosting

提交 `{"releaseId":"ninoid-lease-1","revision":1}`。首次调用需指定工作区当前版本，事务内创建停止状态的 ninoid-deepseek 托管和首个发行版本，返回 201 和 `{hostingId}`。相同配置重放返回 200。版本过期或已有其他配置返回 409。未知或不兼容的发行版返回 400。托管发布接口拒绝切换至其他类型的 Harness。

固定种子版本受回收保护。托管 Worker 从最新工作区加载项目，私有状态从检查点恢复。其他写入方提交后，协调器排空轮次再重载。

## POST /api/cloud/computers/:id/actions

有 runtime 时使用 runtime.generation，操作独立电脑。使用 `POST /api/cloud/computers/:id/agent/actions` 和 hosting.generation 单独控制 Agent，支持 start、sleep、wake、stop、resize。SDK 方法为 `controlComputerAgent` 和 `control_computer_agent`。没有 runtime 的旧项目仍通过 actions 和 hosting.generation 管理托管。两种资源的代次各自递增。

独立电脑支持 start、sleep、wake、stop、resize、restart 和 destroy。restart 先断开连接、同步工作区并释放旧租约，随后自动重新调度。sleep 与 stop 同样执行最后同步。保存失败时恢复到运行状态，保留旧盘并报告 save_failed。用户确认文件和配额后可重试。非正常宿主机故障只能恢复上次成功提交的数据。销毁要求电脑和 Agent 均已停止，应用已下线，任务已完成。旧电脑和 Agent 的动作语义见下表。

请求体包含 action、generation，只有 resize 携带完整的 spec。成功返回 `{id,action,generation}`。运行状态变化异步返回 202，调整规格和销毁返回 200。更新前锁定实例并检查代次，过期请求返回 409。网络中断后先刷新状态，再决定是否重新操作。销毁后的原 ID 和原创建幂等键返回 410。

| action | 前提与效果 |
| --- | --- |
| start | 已配置托管且完全停机。进入调度队列 |
| sleep | 正在运行或排队。停止接收新轮次，等待当前轮次与检查点完成，移除容器并释放租约 |
| wake | 已休眠且租约已释放。重新调度，加载最新工作区和匹配的私有检查点 |
| stop | 请求立即停止。进行中的轮次及未提交数据可能丢失 |
| resize | 仅在停机或休眠且无租约时修改规格，下一次启动生效 |
| destroy | 停机或休眠，无租约且无排队或运行中的关联沙盒任务。未创建托管时传 generation 0 |

销毁永久删除托管、版本及检查点记录，释放种子版本保护。工作区仍可重新导入，沙盒任务历史保留。未引用的 RustFS 对象由存储回收任务清理。系统保留原创建回执以防重试复活。旧版宿主机上的命名卷不自动删除。

### 运行时规格

```json
{"action":"resize","generation":1,"spec":{"cpu":2,"memoryMiB":3072,"diskMiB":1024,"idleMinutes":30}}
```

- cpu 为 1 至 16 个整数核，memoryMiB 为 1536 至 65536，diskMiB 为 512 至 memoryMiB 减 768。独立电脑和原生项目 Worker 新建时默认 1、1536 和 512。手动配置的独立托管仍默认 2、1536 和 512。Docker 禁用额外交换空间。受限的 /state 是内存运行盘，占用实例内存。/tmp 另有限额。工作区、检查点及单次传输仍遵循存储服务配额。独立沙盒任务继续使用原有隔离限额。
- idleMinutes 为 0 至 10080 的整数，默认 0 关闭自动休眠。协调器从就绪心跳计时，活动轮次、检查点和重新启动会重置计时。仅就绪且无活动轮次时触发自动排空。轮询控制面不续期。自动休眠不会删除数据或自动唤醒。
- GET 的 hosting 新增 spec、lastActiveAt、sleeping。sleeping 表示休眠意图，需要同时满足 status 和 desired 均为 stopped 且无租约才可唤醒。休眠保存已提交的项目、记忆和插件检查点，不保存进程内存或任意临时文件。检查点失败时排查存储和配额后再操作。
- TypeScript 使用 `client.controlManagedComputer(id, {action:'sleep', generation})`，Python 使用 `client.control_managed_computer(id, generation, "sleep")`。调整规格时 Python 传 `spec` 字典，字段同 JSON。

### 调度与升级

升级前排空旧托管，确认最后的检查点已经发布。停止旧协调器后迁移至 0135，再升级 API 和所有协调器。旧版独立 Harness 仍使用原有卷。新托管每次启动使用空运行盘，依赖 RustFS 恢复。

节点每次公告读取 Docker CPU 和总内存。可设置整数预算 SHADOW_HARNESS_CPU、SHADOW_HARNESS_MEMORY_MIB 和 SHADOW_HARNESS_DISK_MIB，分别不超过 Docker 核数、总内存 MiB 和总内存 MiB。未设置时使用对应上限。建议按宿主机其他进程和沙盒的需要预留容量。协调器依据有效租约的预留量调度，不采集操作系统实时利用率。槽位和三类预算都满足时才允许放置。优先故障转移至其他匹配节点，再选择放置后各维度中最高占用率较低的节点。缩减预算不驱逐已有租约。

## 复用运行接口

- 将 workspaceId 和 revision 传给 `POST /api/cloud/sandbox-jobs`。Web 填写输出路径后启用 writeBack，SDK 可指定 outputs 和 writeBack。通过任务 ID 查看日志或取消。
- 使用 hosting.id 和 generation 调用 `POST /api/cloud/hostings/:id/actions`，支持 start、drain、stop。提交任务和托管操作时分别使用新的幂等键。遇到代次冲突需刷新后重新确认操作。

TypeScript SDK 提供 getComputerControl、createManagedComputer、provisionComputerHosting。Python SDK 提供 get_computer_control、create_managed_computer、provision_computer_hosting。

```ts
const { id } = await client.createManagedComputer({ name: '项目 A' }, creationKey)
const view = await client.getComputerControl()
const computer = view.computers.find(item => item.id === id)
const release = view.releases[0]
if (computer && release) {
  await client.provisionComputerHosting(id, computer.workspace.revision, release)
}
```

## 宿主机统一预算

迁移 0141 后同步升级同一数据库下的沙盒 Worker、应用协调器、访问网关和托管协调器。四个进程按 Docker daemon ID 识别物理资源池。共享 PostgreSQL 分配锁仅覆盖选择与预留，镜像检查、容器启动和文件传输在事务外。每个进程须指向固定 Docker context，禁止跨库复用同一台已满载的宿主机。

可选的 `SHADOW_HOST_CPU`、`SHADOW_HOST_MEMORY_MIB`、`SHADOW_HOST_DISK_MIB` 在同一宿主机的所有进程中保持一致。未设置时兼容同名的 SHADOW_HARNESS 前缀，最后取 Docker 可用的 CPU、内存与内存盘上限。建议显式为系统和网关留余量。更改预算后重启进程。当前统计预留额度，无法感知其他数据库或手动启动的容器。

| 负载 | CPU 核 | 内存 MiB | 内存盘 MiB | 释放条件 |
| --- | ---: | ---: | ---: | --- |
| 云电脑、托管 Worker | 按规格 | 按规格 | 按规格 | 租约释放或到期 |
| 单个沙盒 | 1 | 448 | 272 | 容器清理确认，失联时保留至执行期限加 15 秒 |
| 每个应用版本 | 1 | 1024 | 448 | 清理确认或 30 秒租期到期 |

应用的旧版本、候选版本和仍在处理旧请求的容器各占一份容量。预算不足时旧版本继续服务，待其他负载释放后再发布。沙盒未分配到容量时保留输入，继续排队。预算仅用于调度，没有触发计费。

## 运维检查

在虾豆仓库根目录运行。使用与 API 一致的 `DATABASE_URL`、`SHADOW_ACCESS_ROUTES`、`SHADOW_ACCESS_USERS`、`SHADOW_SANDBOX_USERS`、`SHADOW_SANDBOX_CODE_USERS` 和 `SHADOW_WORKSPACE_BUCKET` 环境配置。缺少授权、路由或工作区配置时，即使有网关心跳也不会报告可用。

```sh
cd apps/server
node --import tsx scripts/computer-status.ts
node --import tsx scripts/computer-status.ts --json --check
```

命令用一个 PostgreSQL 只读事务查询当前状态，不申请租约，不访问 Docker 或 RustFS，不对外发送告警。节点用 Docker daemon ID 的 SHA-256 前 12 个十六进制字符标识。结果不含账号、原始节点名、路由地址、令牌、文件名或工作区内容。检查只证明数据库中的调度条件，终端连接、容器启动和文件恢复仍需单独验收。

| 指标 | 判读 |
| --- | --- |
| `healthyNodes` / `availableNodes` | 前者要求有效网关公告、API 路由、两侧准入名单有交集，且总预算支持 1 核、1536 MiB 内存和 512 MiB 运行盘。后者还要求当前有空闲槽位和足够的剩余预算。满载本身不算故障。 |
| `nodes` / `expiredNodes` | 仅列仍在公告期内的网关。文本按预留量/上限显示。槽位只计交互电脑，CPU、内存和运行盘合计同一宿主机上四类有效预留。过期公告单独计数。即使还有健康节点，其他可接单节点缺路由也会报告 `missing_route`。 |
| `machines` | `queued` 为尚未持租的启动请求。`ready` 要求租约有效、运行意图和代次一致。心跳丢失但租约仍有效记为 `disconnected`，已有租约缺路由或授权记为 `inaccessible`。这些异常可与 `ready` 重叠。租约过期等待处理记为 `recovering`，已清理失效租约且留有故障标记记为 `leaseLost`。 |
| `queue` | 统计已到调度时间的启动、重试和恢复请求。`dispatchable` 表示单独看该请求有空位，多个请求可能竞争同一份容量。`busy` 表示规格可满足但暂时满载，`blocked` 表示没有符合准入、路由和总预算的节点。`oldestWaitSeconds` 从本次允许重试或租约过期两者中较晚的时刻计算。 |
| `sync` | `lastSyncAt` 是未销毁电脑最近一次成功回写的时间。`oldestReadySyncAt` 是就绪实例各自最近一次回写时间中的最早值，`readyNeverSynced` 为尚无成功记录的就绪实例数。时间为空表示没有记录，不能据此断言文件没有变化。 |

默认成功输出报告返回 0。`--json` 输出同一报告的 JSON。`--check` 在无健康节点、路由缺失、超预算、无法放置、失联、恢复中、就绪状态与代次或意图不符、租约丢失、启动失败或保存失败时返回 1。参数、配置或数据库错误返回 2，仅输出固定错误分类。若 `saveFailed` 非零，先保留运行盘，检查工作区配额和 RustFS，确认修复并成功同步后再停止电脑。

另有独立的本机恢复演练。在仓库根目录构建 `@shadowob/sdk`，准备 `shadow-computer-access:local`、`postgres:18.6-alpine` 和 `rustfs/rustfs:latest` 本地镜像，清除 `DOCKER_CONTEXT`，将下方路径改为本机 Docker 套接字。演练会创建临时 PostgreSQL、RustFS 容器和两个逻辑节点，不能证明跨物理机恢复。可通过 `NINOID_LOCAL_ACCESS_IMAGE`、`NINOID_LOCAL_POSTGRES_IMAGE` 和 `NINOID_LOCAL_RUSTFS_IMAGE` 指定其他本地镜像。

```sh
DOCKER_HOST=unix:///var/run/docker.sock NINOID_LOCAL_WORKERS=1 node apps/cloud/testing/local-recovery.mjs
```
