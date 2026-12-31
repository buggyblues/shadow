# Harness 托管与 Ninoid Worker

迁移至 0132 后，关联云电脑的托管 Worker 按[共享工作区规则](workspace-apps.md)装载并回写项目。下文从固定种子或整个检查点恢复的说明适用于独立 Harness。

虾豆维护用户级常驻服务和不可变版本。每个 Docker daemon 运行一个协调进程，多个协调进程通过 PostgreSQL 调度 Ninoid Worker。probe 镜像仅提供本地自检。Ninoid 镜像使用原生 CLI 轮次协议，接入方式见下文。Ninoid 的 turnId、claimId 和 generation 仍决定 Bot 轮次归属，不能用本文的托管 generation 提交 Bot 结果。

## 从 Ninoid 创建与管理原生 Bot

在项目中选择「创建 Bot → 电脑 → 云端电脑与执行器 → 授权并创建」。已有云电脑可同时提供多种执行器。用户只选择已审核的档案，无需上传程序。默认独立目录。以下接口使用同源第一方账号会话，遵循平台的 Origin 校验。原生 Bot 的写操作用请求体中的 `intent` 去重。文后独立 Harness 的 Bearer、发布和幂等协议不适用于这些接口。

| 操作 | 路径 | 语义 |
| --- | --- | --- |
| GET | `/api/v1/studio/projects/{projectId}/native/hosting-targets` | 返回 `targets[]`。同一电脑可多行。以 `computerId` 和 `profile` 联合选择。展示 `label, provider, version, model, activeBots, computerAccess, authorization` |
| PUT | 同上 | 重新授权已完全停止的原生 Bot。成功返回 `{botId}`，不启动、不重放 |
| POST | 同上 | 提交 `intent`、`bot: {name,body}`、`computerId`、`revision`、`profile` 和 `computerAccess`。`body` 是头像键。成功只返回 `botId`。重复提交同一意图必须得到同一 Bot |
| GET / POST | `/api/v1/studio/projects/{projectId}/bots/{botId}/messages` | 沿用项目的会话协议。发送 `{clientId, text, visibility}`，私聊用 `private`。保存返回的 `turnId`，按该标识查原会话结果。消息重试沿用同一 `clientId` |
| GET | `/api/cloud/computers` | 查看 `computers[].studioBots[]` 内的 `projectId, botId, computerAccess, ready`，手动完全停止时另有 `paused: true`，自动待机为 `standby: true`。缺少有效的项目授权时隐藏绑定 |
| GET / POST | `/api/cloud/computers/{computerId}/studio-bots/{projectId}/{botId}` | 按云电脑所有者、项目写权限、Bot 注册人和有效绑定共同授权。GET 查询状态与计量，POST 变更一个 Bot |
| GET / PUT | `/api/cloud/computers/{computerId}/private-home` | 仅账号本人操作，GET 查看保存状态，PUT 以电脑代次确认开启或关闭并删除。无下载凭据接口 |

创建时的 `revision` 是电脑工作区版本，`profile` 是服务端提供的 64 位小写十六进制档案摘要。新客户端必须回传所选档案。`isolated` 只授权项目内工作。`workspace` 和 `desktop` 需要电脑支持和用户分别批准，电脑工具只允许具备私聊授权的本人使用。节点或账号提供多个执行器不会增加任何工具范围。

`authorization.kind=required` 表示当前档案缺少可用授权。引导用户前往 Ninoid 模型设置，新建或选择个人、团队连接并仅向当前项目授予此模型的 `model.text.fast`，返回后重新读取。可用档案的 `authorization` 形如 `{"kind":"apiKey","label":"个人连接","vendor":"deepseek","billing":"account"}`。供应商为 `openai | deepseek`，费用归属为 `account | team`。只展示连接名称和用量归属。请求中禁止携带模型密钥、自选端点或登录文件。个人连接仅所有者可绑定，团队连接另须项目所有者权限。

仅在[本人自有的 Linux 电脑](../../apps/cloud/deployment.md#自有-linux-电脑的个人-codex-套餐)上，独立授权服务可以提供 `{"kind":"subscription","label":"我的 ChatGPT","billing":"account","vendor":"chatgpt"}`。该档案仅供本人个人项目中的 Codex。服务端重验所有者、项目、模型、授权版本和有效期。用量限制、断联或撤权后停止，不能自动改用 API Key 或共享给项目成员。恢复时仍需用户确认。服务端不接受客户端提交的登录档案、会话或上游 URL。

同一工作区可以提供同名模型和不同连接。界面需让用户选定唯一档案，服务器在项目写锁内重查实时授权。创建只追加该 Bot 到所选授权。撤销、轮换、成员变化、范围收窄时旧绑定不可继续推理。创建时档案失效返回 409，重新读取并再次确认。超时重试复用原始意图和完全相同的请求体。

### 替换失效的模型授权

原电脑所有者、项目写入者和注册人必须为同一账号。查询 Bot 的 `generation`，等待 `modelAuthorized=false`、`desired=stopped` 且 `phase=stopped`，此时 `canStart` 仍为 false。列出该项目的档案，仅展示与原 `computerId`、`model` 和 `provider` 匹配且已授权的选项。用户审阅具体连接和归属后，提交以下五个字段。不可附带密钥或启动动作。以 `intent` 去重，网络失败请复用原始请求。409 时重新获取状态并核对。重新授权不改变会话、版本、历史或未决费用，启动操作单独确认。

```ts
const renewal = { intent: crypto.randomUUID(), computerId, botId,
  generation: state.generation, profile: selected.profile }
await client.reauthorizeNativeBot(projectId, renewal)
const stopped = await client.getNativeHostedBot(projectId, computerId, botId)
```

```python
from uuid import uuid4
renewal = {"intent": str(uuid4()), "computerId": computer_id, "botId": bot_id,
           "generation": state["generation"], "profile": selected["profile"]}
client.reauthorize_native_bot(project_id, renewal)
stopped = client.get_native_hosted_bot(project_id, computer_id, bot_id)
```

### 状态和版本操作

GET 返回 `botId, provider, version, model, releaseId, revision, generation, desired, phase, modelAuthorized, standby, ready, canStart, releases, revisions, usage`。`version` 是原生 CLI 版本，`releaseId` 是不可变镜像发行标识。此处 `revision` 指托管镜像历史，`revisions` 按新到旧返回至多 50 条 `{revision,releaseId,createdAt}`。`generation` 是托管操作的并发前置条件，与 Studio 任务代次分开。`desired` 为 `running / draining / stopped`，`phase` 为 `starting / ready / draining / stopped / failed`。以 `ready` 判断租约和心跳是否有效，不能仅判断进程是否存在。 `modelAuthorized=false` 时保留历史与账本，停止接单和续租。重新授权不会自动开机。仅凭 `phase=ready` 无法确认授权有效。

`standby=true` 表示容量紧张时已自动释放空闲槽位，`desired=running`、`phase=stopped`、`ready=false`、`canStart=false`。新消息到达时按队列和容量重新获取租约，无需用户启动。此时仍可用 `drain` 明确停用，之后不会自动唤醒。变更镜像仍须人工停用。模型授权丢失时未开始的轮次取消，运行中的轮次中断并保留原始回执，恢复授权也不自动重放。

每次 POST 带新的 UUID `intent`、最近读取的 `generation`，再带下表字段。响应为 `{operationId, botId, revision, generation}`，代表操作已记录。轮询 GET 验证最终状态。超时先查状态，确需重发时复用完整原请求。

| action | 额外字段 | 条件和结果 |
| --- | --- | --- |
| `drain` | 无 | 运行中停止接新任务，等当前任务完成并释放执行权。以 `canStart=true` 确认停稳 |
| `start` | 无 | 已停止且原发行仍获准，按原版本启动 |
| `publish` | `releaseId` | 已停止，从 `releases` 选择同执行器且受节点和目录共同批准的新镜像。追加版本并启动 |
| `rollback` | `revision` | 已停止，恢复更早且仍获准的版本。回退版本号，继续增加 `generation` |

不接受任意镜像、命令、模型地址、单价、密钥或更大的目录访问权。参数错误返回 400，缺少第一方会话返回 401，账号未开通返回 403，找不到有效的项目与电脑绑定返回 404。409 表示请求键冲突、版本变化、未停稳或发行已失效。重新读取后再决定是否发起新操作。模型代理另用 402 表示月预算不足，429 表示并发限制。

### 用量与核账

- `usage.unit` 为 `credit`，1 积分按 1,000,000 个计量单位记录。所有 `*Micros`、`reservedMs`、`inputTokens`、`outputTokens` 均为十进制整数字符串。客户端用大整数计算。当前只写隔离计量账本，账户余额保持不变。
- `intervals`、`active`、`reservedMs` 表示租约段数、当前是否占用和累计毫秒。每段按实际秒数乘以小时单价（单位为百万分之一积分）除以 3600 再向上取整。`computeMicros` 包含有效租约内的空闲和准备时间。到期、撤权、切版或释放后停止累加。
- 模型终态回执按输入与输出 Token 各自的签约单价累计到 `modelMicros`。`settled` 包含达到输出上限的 `limited`。`rejected` 不收费。`pending` 为进行中，缺失终态、撤权中断或挂起超过五分钟的请求计入 `uncertain`。`heldMicros` 记录未决预留。`totalMicros = computeMicros + modelMicros`。 预留后未在 30 秒内取得发送许可的请求会由协调器转为 `rejected`。已获许可但五分钟内缺失回执的请求转为 `unknown`，保留预留并拒绝同一回合自动重放。BYOK 上游按供应商账单结算，示例内部模型计量只用于配额和对账。
- 每个托管绑定有独立的 UTC 自然月模型预算。`monthCommittedMicros` 包含本月结算及未决预留。`maxRequestMicros` 是上下文上限乘以较高 Token 单价，`modelBudgetMicros` 是当前模型额度，未配置单价时两项为空。费用取决于网关收到的终态用量，CLI 提供的诊断数据不参与扣费。未决请求按托管与任务标识阻止重复推理，不因更换请求 UUID 而重新计费。

### SDK 示例

以下 `client` 代表已完成第一方会话认证的 Ninoid 平台客户端。`projectId`、`computerId` 、`driver` 和 `selectedProfile` 来自用户当前选择，`createIntent` 在用户确认时生成并随请求保存。

```ts
const { targets } = await client.listNativeHostingTargets(projectId)
const target = targets.find(t => t.computerId === computerId &&
  t.provider === driver && t.profile === selectedProfile)
if (target?.authorization.kind !== 'apiKey') throw Error('请重新确认模型授权')
const { botId } = await client.createNativeHostedBot(projectId, {
  intent: createIntent,
  bot: { name: '青禾', body: 'cloud' },
  computerId, revision: target.revision, profile: target.profile,
  computerAccess: 'isolated',
})
const state = await client.getNativeHostedBot(projectId, computerId, botId)
console.log(state.provider, state.version, state.ready, state.usage.totalMicros)
```

Python 的 `list_native_hosting_targets` 与 `create_native_hosted_bot` 使用相同的字段。下例仅在用户确认停用后执行。后续回滚需要用户选择仍获准的旧版本，并使用另一个已保存的请求 UUID。

```python
state = client.get_native_hosted_bot(project_id, computer_id, bot_id)
if state["desired"] == "running":
    receipt = client.change_native_hosted_bot(project_id, computer_id, bot_id, {
        "intent": drain_intent,
        "generation": state["generation"],
        "action": "drain",
    })
```

```python
state = client.get_native_hosted_bot(project_id, computer_id, bot_id)
if state["canStart"] and selected_revision < state["revision"]:
    receipt = client.change_native_hosted_bot(project_id, computer_id, bot_id, {
        "intent": rollback_intent,
        "generation": state["generation"],
        "action": "rollback",
        "revision": selected_revision,
    })
```

### 私人登录与恢复

GET 仅返回 `{generation, enabled, available, canChange, savedAt, hasData}`。时间为服务器毫秒时间戳或 null，`hasData` 表示存在加密副本。页面展示最后保存时间，不能把有副本解释为站点仍接受该登录。PUT 只接受 `{generation, action:"retain"|"forget"}`，返回递增后的 `{generation, enabled}`。缺少真人会话为 401，他人或已销毁的电脑为 404，代次过期、未关机或未配置加密能力时为 409。先重读再操作。关闭并清除会删除云端记录，不会代替用户在第三方注销。

```ts
const current = await client.getPrivateHome(computerId)
if (current.canChange && current.available && !current.enabled && confirmed) {
  await client.changePrivateHome(computerId, {generation: current.generation, action: 'retain'})
}
```

```python
current = client.get_private_home(computer_id)
if current["canChange"] and current["enabled"] and confirmed_clear:
    client.change_private_home(computer_id, {"generation": current["generation"], "action": "forget"})
```

登录信息和共享工作区分开存储。确认开启时撤销已有 Bot 对该电脑的工作区和桌面权限，并拒绝新的访问授权。清除登录后，原权限不会自动恢复。终端程序在本人账号下运行，仍有机会使用这些登录信息。故障恢复使用最近一次有效副本，服务端已撤销、过期、设备绑定或只在内存中的登录可能需要重新验证。详见[部署与密钥](../../apps/cloud/deployment.md#保留个人登录)。

## 启动与自检

先配置测试库 DATABASE_URL、登录 JWT 和现有服务依赖。执行目标发行版的全部迁移（含 0164），检查点与快照遵循相同的[配额和回收规则](sandbox-jobs.md#配额和回收)。只有协调进程需要访问 Docker。使用受信任的专用主机，API 不挂载 Docker socket。以下命令在仓库根目录执行。

```sh
pnpm db:migrate
docker build -t shadow-harness:probe apps/cloud/images/harness-probe
IMAGE_ID=$(docker image inspect --format '{{.Id}}' shadow-harness:probe)
export SHADOW_HARNESS_USERS="$USER_UUID"
export SHADOW_HARNESS_RELEASES="$(printf '[{"releaseId":"probe","harnessId":"shadow-probe","harnessVersion":"1.0.0","sdkVersion":"probe-1","imageId":"%s"}]' "$IMAGE_ID")"
pnpm --filter @shadowob/server cloud:harness
```

将 USER_UUID 换成实际用户 UUID。API 和协调进程使用同一个数据库、逗号分隔的账号白名单以及相同的 JSON 发行版目录。默认白名单为空。两端都需重启才能加载环境变量变动。镜像使用本地完整 SHA-256 ID，不会自动拉取。禁止复用 releaseId 修改已发布版本，回滚前保留旧发行版和镜像。移除登录账号授权时也要更新并重启协调进程，后者会停止该账号的服务。

## HTTP 接口

Ninoid 网关使用[同源设备会话](platform-services.md#工作区和计算权限)，独立通用虾豆 API 也支持登录用户 Bearer JWT。所有 POST 使用 JSON，最大 16 KiB，要求 Idempotency-Key 为 1–128 位 ASCII 字母、数字或 `._:-`。同账号、相同键和参数重试返回 200 和首次回执，参数或目标不同返回 409。无授权返回 403，其他用户的托管返回 404。客户端不能传入命令、镜像、网络、密钥或环境变量。

| 方法及路径 | 参数或响应 |
| --- | --- |
| GET /api/cloud/hostings/releases | 允许使用的发行版列表 |
| POST /api/cloud/hostings | `{"name":"demo","releaseId":"probe"}`，创建第 1 版，默认停止 |
| GET /api/cloud/hostings | 当前用户的托管列表 |
| GET /api/cloud/hostings/{id} | 目标与观测状态，附带倒序的 revisions |
| POST /api/cloud/hostings/{id}/revisions | `{"generation":2,"releaseId":"next"}`，新增版本并切换目标，停止状态下保持停止 |
| POST /api/cloud/hostings/{id}/actions | `{"generation":1,"action":"start"}`，也支持 drain、stop 和 rollback。rollback 另需早于当前版本的 revision |

列表按创建时间和 ID 倒序，始终返回 `{items,next}`。详情按版本倒序，返回托管摘要、`revisions` 和 `next`。下一页将 `next` 原样作为 `cursor` 传回，值为 `null` 时结束。列表使用字符串游标，详情使用数字版本号，两者不能互换。首屏省略 `cursor`，`limit` 默认 30，取值 1 到 100。非法值、重复参数和未知参数返回 400。SDK 的列表和详情方法自动翻页，按需读取请用 `listHostingsPage({ limit, cursor })`、`getHostingPage(id, { limit, cursor })` 或 Python 的 `list_hostings_page`、`get_hosting_page`。

首次提交返回 202，回执包含 operationId、hostingId、revision 和 generation。操作根据 generation 进行并发控制，过期返回 409。读取详情确认结果。revision 标识目标发行版本，generation 标识操作顺序，observedRevision 和 observedGeneration 表示协调进程的最近观测。失败重试不增加 generation。回滚后再次发布继续递增版本号。

```ts
const service = await client.createHosting('demo', 'probe', crypto.randomUUID())
const start = await client.controlHosting(service.hostingId,
  { action: 'start', generation: service.generation }, crypto.randomUUID())
const state = await client.getHosting(start.hostingId)
console.log(state.status, state.ready)
```

Python SDK 对应 list_harness_releases、create_hosting、list_hostings、get_hosting、publish_hosting_revision 和 control_hosting。新操作使用新键，网络重试使用原键。

## 运行时契约

镜像需有 Node.js 和入口 /opt/shadow/harness.mjs。默认的 probe 实例以 UID 1000 运行，根文件系统只读，禁用外部网络，/tmp 提供 32 MiB 临时空间，限制 1 CPU、256 MiB 内存及 64 个进程。没有持久卷、外部凭据或端口映射。协调进程通过 docker exec 访问容器内 127.0.0.1 的 3101 端口。GET /status 和幂等 POST /drain 返回以下格式。

```json
{"protocol":1,"harnessId":"shadow-probe","harnessVersion":"1.0.0","sdkVersion":"probe-1","accepting":true,"active":0}
```

正常检查约每 5 秒一次，超过 30 秒未收到心跳则显示 stale。只有版本、代次、运行时身份均匹配且接受任务时 ready 才为 true。进程退出后按退避策略重建，连续检查失败时最长退避 60 秒。probe 和未持有租约的旧服务保留原主机绑定。只有支持租约的 Ninoid Worker 参与自动故障转移。

发布或回滚会先检查本地目标镜像，再要求旧进程停止接单。只有 accepting 为 false 且 active 为 0 时才替换。排空检查失败时保留旧容器并重试。drain 完成后转为 stopped，start 重新创建进程，stop 强制移除容器。若需要撤下仍在运行的发行版，先排空再从目录移除，避免强制停止。停止或替换都会丢弃临时文件。

## Ninoid Worker

产品发布方交付 Worker 镜像。按已审核清单核对摘要、架构、SDK 与 Harness 版本。

```sh
docker pull "$WORKER_IMAGE_BY_DIGEST"
IMAGE_ID=$(docker image inspect --format '{{.Id}}' "$WORKER_IMAGE_BY_DIGEST")
test "$IMAGE_ID" = "$EXPECTED_WORKER_ID"
export SHADOW_HARNESS_RELEASES="$(printf '[{"releaseId":"ninoid-lease-1","harnessId":"ninoid-deepseek","harnessVersion":"0.3.0-rc.4","sdkVersion":"0.1.41","imageId":"%s"}]' "$IMAGE_ID")"
```

将该发行版合并到两端的目录中。SDK 版本须与构建所用的 packages/harness-sdk/package.json 一致。先通过现有 API 创建停止状态的服务，再在协调进程配置 `SHADOW_WORKLOAD_BINDINGS_FILE`（未设置时兼容 `SHADOW_NINOID_BINDINGS_FILE`），指向该进程用户持有的普通文件，使用绝对路径和 0600 权限。以下占位符须替换为真实值。

```json
[{
  "hostingId": "<托管 UUID>",
  "userId": "<所有者 UUID>",
  "releaseId": "ninoid-lease-1",
  "imageId": "sha256:<64 位镜像摘要>",
  "workspaceId": "<工作区 UUID>",
  "revision": 1,
  "visibilityScope": "<平台轮次中的完整作用域>",
  "url": "https://studio.example.org",
  "project": "<项目 ID>",
  "agentId": "<Bot ID>",
  "agentToken": "<Bot 凭据>",
  "model": "deepseek-v4-flash",
  "apiKey": "<专用模型密钥>",
  "network": "shadow-workload-example"
}]
```

- 先配置专用 Docker 网络及出口策略，仅放行 Ninoid 平台和所需模型服务。网络名前缀本身不提供隔离。使用独立的低权限凭据，禁止多个服务同时绑定同一 Bot。容器无端口映射，使用 2 CPU、1536 MiB 内存、256 个进程和 256 MiB 临时空间。
- 发出 start 后，协调进程每次检查都重新读取绑定文件。通过标准输入传递凭据和文件，容器拿不到数据库或 RustFS 密钥。仅当平台身份验证、驱动探测和协议 v2 注册成功后才接受轮次。初始化时内部心跳会带 initializing，外部显示 starting。ready 不保证模型账户余额或外部 API 可用。
- 单通道运行 CLI 的 runHarness，沿用 runtimeOwner、claimId、generation、续租、取消、事件序号与回执。drain 等待当前轮结束。更新密钥时原子替换配置文件，旧实例排空后重建。绑定丢失、文件不可读或授权不匹配将强制停止。发布和回滚前分别准备好对应发行版的绑定。
- 首次启动验证所属用户、固定版本、路径和摘要，最多 1024 个文件、256 MiB。导入目标是指定作用域里的 project/。后续文件、会话和轮次日志留在同一 Docker 主机的 shadow-ninoid- 前缀命名卷中。更换服务、用户、平台、项目、Bot、作用域或快照版本会选择新卷。重启不覆盖修改，源快照被回收后仍可恢复。跨机恢复使用下述检查点。卷不自动销毁，运维需单独限制磁盘用量并保护本地目录。
- 在隔离测试库设置 SHADOW_TEST_NINOID=shadow-harness:ninoid 后运行 apps/server 下的 harness-hosting.integration.test.ts。测试容器禁用外网，使用本地平台与模型响应，执行真实驱动探测和轮次，并重建容器核验持久化。

## RustFS 增量回写与检查点

先迁移数据库至 0130，重建带有 `shadow.checkpoint=1` 和 `shadow.lease=1` 镜像标签的 Worker 并登记新的 releaseId。旧版首次升级在原宿主机执行，保留原卷直到确认首个检查点已提交。协调进程需要配置 SHADOW_WORKSPACE_BUCKET 和现有 RustFS 连接参数。多个宿主机必须共享同一个 PostgreSQL 数据库和私有工作区桶，各自准备相同镜像、绑定及网络策略。凭据只由协调进程注入。

1. Worker 在首次注册后、首次领取前，以及有任务的轮次退出后暂停领取。协调进程扫描绑定的 visibilityScope 下的 `project/`、`memory/`、`plugins/`，计算文件摘要。只传输上一版中不存在的内容，重命名和删除通过新清单表达。增量粒度为整个文件，每次仍需扫描目录。
2. 协调进程复核字节数与 SHA-256，沿用按用户隔离的 RustFS 对象键。持有用户配额锁时复查基线、去重计费、提交新清单，再确认 Worker 可以继续。相同内容不增加 revision，重试同一 ticket 可重复确认。失败时保留上一版本，未确认的 Worker 等待重试。平台可能已收到本轮回复，文件持久化有独立的提交时点。
3. 检查点保存在 cloud_harness_checkpoints，独立于沙盒输入快照，不修改其 revision。历史清单遵循 SHADOW_WORKSPACE_RETENTION_DAYS，回收保留每个绑定最新版本及其引用对象。三个目录合计最多 1024 个普通文件和 256 MiB，沿用沙盒路径规则。无效路径、链接和超额写入会阻止提交。空子目录及文件权限不随清单迁移。
4. 恢复包含文件和平台 runtimeOwner。其他可见性范围、模型登录信息、Provider 会话缓存、正在执行的进程及本地轮次日志留在原卷。跨机恢复从最近一次已提交状态继续，无法接续执行中的进程。未提交的改动可能丢失。强制 stop 不等待回写，计划迁移使用 drain。

## 多宿主机调度和自动故障转移

每个宿主机配置一个独立 Docker daemon、相同的数据库与工作区桶。为各节点分别配置允许用户、发行版、运维绑定和专用网络。容器镜像 ID 必须与发行目录一致。迁移旧部署时，先排空旧版 Worker 并停止旧版协调进程，再迁移至 0130、登记新版镜像并启动新版协调进程。旧版节点不识别租约，不能与启用自动切换的新节点混跑。若旧版从未生成过检查点，应先仅在原主机启动新版并验证首个检查点，再开放其他节点。

```sh
export SHADOW_HARNESS_SLOTS=4
pnpm --filter @shadowob/server cloud:harness
```

- 每台主机默认允许 4 个 Ninoid 实例，可设为 1 到 128。按单实例资源上限和宿主机余量设置。每 10 秒检查本地授权、镜像及网络，注册信息 30 秒后过期。注册表只保存调度所需的标识及工作区摘要，不保存 Bot 和模型凭据。
- 节点要同时满足槽位、CPU、内存和运行盘预算。调度优先选择放置后最大资源占用比例最低的合格节点。详见[云电脑规格与升级](cloud-control.md)。满载或缺少合格节点时等待。调度器使用数据库锁和每个托管实例唯一的租约记录处理并发竞争。调整容量不会驱逐正在运行的实例。
- 每轮续租后约 3 秒发起下一轮。协调进程先向容器请求随机挑战，再按 daemon、托管 ID 和租约令牌更新数据库。只有未到期的当前持有者可以续租。Worker 校验签名并从发起挑战时开始计时，20 秒内未取得新确认会以退出码 75 终止。旧确认不能延长本地有效期。数据库租约有效期为 30 秒，使用数据库时间。
- 租约过期且仍期望运行时，优先选择可用的其他宿主机，要求工作区身份一致。新令牌取代旧令牌，目标从最后提交的检查点恢复。尚无首个检查点时只能从原始快照初始化。停止或排空中的实例不会自动重启。租约切换不改变用户操作的 generation，也不会替代 Ninoid 的轮次租约。
- 失联和数据库不可用时优先停止接单。宿主机时钟需正常运行，禁止复制运行中的虚拟机或回滚数据库时保留在线 Worker。进程暂停、系统时间异常以及已发往外部系统的请求无法仅靠本地计时撤销。外部写入仍需按业务操作 ID 去重。故障恢复时间还包括调度、下载、探测和平台轮次重新授权。

在运维库查看节点和租约。不要把租约令牌写入日志。

```sql
SELECT n.daemon, n.slots, n.cpu, n.memory_mib, n.disk_mib, n.expires_at > clock_timestamp() AS online,
       count(l.hosting_id) AS active, coalesce(sum(h.cpu),0) AS reserved_cpu,
       coalesce(sum(h.memory_mib),0) AS reserved_memory_mib,
       coalesce(sum(h.disk_mib),0) AS reserved_disk_mib
FROM cloud_harness_nodes n
LEFT JOIN cloud_harness_leases l
  ON l.daemon = n.daemon AND l.expires_at > clock_timestamp()
LEFT JOIN cloud_hostings h ON h.id = l.hosting_id
GROUP BY n.daemon, n.slots, n.cpu, n.memory_mib, n.disk_mib, n.expires_at;

SELECT hosting_id, daemon, expires_at FROM cloud_harness_leases ORDER BY expires_at;
```

## 指定宿主机恢复

先发出 drain，等待状态变为 stopped。不要同时发送 start。在运维数据库用托管 UUID 查询候选检查点，按绑定身份选择对应行。ticket 会在新一轮确认后改变，即使文件内容没有变化也要重新读取。

```sql
SELECT DISTINCT ON (c.identity)
       h.id, h.generation, h.phase, c.identity, c.revision, c.daemon, c.ticket
FROM cloud_hostings h
JOIN cloud_harness_checkpoints c ON c.hosting_id = h.id AND c.user_id = h.user_id
WHERE h.id = '<托管 UUID>'
ORDER BY c.identity, c.revision DESC;
```

目标协调进程须已在线、登记匹配绑定且有空闲槽位。在目标 Docker 主机使用协调进程相同的环境执行。source 为上表的 daemon，generation 为托管代次。

```sh
pnpm --filter @shadowob/server cloud:harness:recover \
  --hostingId "$HOSTING_ID" --source "$OLD_DAEMON" \
  --generation "$GENERATION" --ticket "$TICKET"
```

命令会检查授权、目标镜像、空闲容器名、绑定和最新票据，在托管行锁内递增代次并指定目标 daemon。目标协调进程随后从 RustFS 拉取文件，逐个验证后启用新卷。命令返回仅表示已提交调度请求，需继续观察现有托管查询接口，直到 ready。源快照已回收也可恢复。再次切回曾经使用过的主机时会选择新卷，避免旧副本覆盖云端状态。

若需人工接管故障实例，必须先在基础设施层断电或隔离旧 Worker 和协调进程，确保它们无法重新接单。确认后才可在上述命令附加 `--fenced`。该参数是运维确认，不执行断电。有效租约不能被人工抢占。仍有绑定时，命令也拒绝最近 60 秒内有成功心跳的实例。旧主机重新联网前应确保旧容器已停用。
