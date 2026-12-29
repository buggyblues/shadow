# Studio 原生 Bot 托管与云电脑项目轮次

## Studio 托管目标

按[云电脑执行环境的配置步骤](../../apps/cloud/deployment.md#让项目-bot-使用私人云电脑)完成目标发行版的全部数据库迁移，包括 0154 多驱动契约。协调器发布可用托管目标后，原生 Bot 创建向导才会提供云电脑选项。一台电脑可同时托管多个 Studio Bot。每个 Bot 都有独立的绑定、执行租约和授权范围。已连接的桌面 Bot 保持原来的运行位置。

Studio 原生机器人插件提供 Bot 创建与对话界面。虾豆运行云端 `ninoid.agents`，按项目协议维护 Bot 身份、会话、历史和任务，并负责托管执行。默认按 Studio 会话隔离文件。只有电脑所有者本人在与该 Bot 的私聊里，才能使用创建时明确授权的电脑能力。群聊、其他项目成员和其他 Bot 都不会继承这份授权。模型凭据始终由服务端管理。

使用当前账号的[第一方登录会话](platform-services.md#账号)。POST 携带精确的 `Origin` 和 JSON 请求体。画布委托凭据和 Worker 令牌无法代替账号登录。`projectId` 取真实云项目 ID，允许 1 至 120 位英文字母、数字、下划线或连字符。原生插件使用受信资源 `nativeHostingTargets`（`/api/native/hosting-targets`），宿主补齐项目路径。直接调用平台 API 时使用下列完整路径。

### GET /api/v1/studio/projects/{projectId}/native/hosting-targets

成功返回 200。`targets` 仅列出当前账号可在该项目中使用的私人云电脑。没有可用目标时返回 `{"targets":[]}`。同一台电脑可列出多个档案，`provider` 为 `opencode`、`codex` 或 `claude`。`profile` 为绑定电脑、工作区版本、镜像、协议版本和模型的 64 位十六进制摘要，创建和重试时原样回传。旧请求省略时仅允许唯一的 OpenCode 档案。每个目标还包含两个必填字段。

| 字段 | 含义 |
| --- | --- |
| `activeBots` | 这台电脑当前尚未撤销的 Studio Bot 绑定数。非零时仍可选择该目标。每个 Bot 的就绪状态见[电脑列表](cloud-control.md#get-apicloudcomputers) |
| `computerAccess` | 布尔值。`true` 表示当前可以申请使用或启动本人的工作站，仍须在创建向导中明确授权。`false` 时仅可选择隔离模式 |

```json
{
  "targets": [
    {
      "computerId": "d2ddae09-a749-41e9-be8c-699772473b04",
      "label": "工作站",
      "revision": 5,
      "activeBots": 2,
      "computerAccess": true,
      "provider": "opencode",
      "profile": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "version": "2.6.7",
      "model": "openai/example"
    }
  ]
}
```

### POST /api/v1/studio/projects/{projectId}/native/hosting-targets

项目所有者或编辑者选择目标后，必须提交 `intent`、`bot`、`computerId` 和 `revision`。`intent` 为本次创建生成的 UUID，`computerId` 和 `revision` 原样取自选中的目标。`revision` 为 1 至 2147483647 的整数。`bot.name` 是最多 50 个 UTF-16 单元且含非空白字符的显示名。`bot.body` 是原生 Bot 头像标识，例如 `cloud`。提供方、模型和版本由服务端确认。

可选的 `computerAccess` 是本次创建的授权范围。向导默认选中 `isolated`。仅当目标支持电脑访问且本人明确选择后，才可提交 `workspace` 或 `desktop`。这两种模式会在需要时启动或唤醒工作站。GET 的布尔值不能直接作为 POST 的授权参数。

| `computerAccess` | 本人在私聊中授权给该 Bot 的能力 |
| --- | --- |
| `isolated` 或省略 | 仅使用隔离的会话文件，无法访问工作站的私人文件与桌面 |
| `workspace` | 读写同一台工作站的实时持久目录 `/work`，文件变更对本人及同样获授权的 Bot 可见 |
| `desktop` | 在 `workspace` 基础上，操作本人远程桌面中的同一个 Chromium 和桌面会话。人工与多个 Bot 的桌面输入互斥，避免同时抢占键鼠 |

以下示例适用于电脑所有者已经确认共享工作区的情况。

```json
{
  "intent": "450e8400-e29b-41d4-a716-446655440004",
  "bot": { "name": "小云", "body": "cloud" },
  "computerId": "d2ddae09-a749-41e9-be8c-699772473b04",
  "profile": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "revision": 5,
  "computerAccess": "workspace"
}
```

成功返回 200 和 `{"botId":"agent-cbe655d865824333820c26326823c056"}`。Studio 使用这个 ID 继续原生对话。原生模型接口 `GET /api/v1/studio/projects/{projectId}/bots/{botId}/models` 返回执行状态、已批准的模型和运行时版本，仅授权者能看到电脑名。托管模型由执行环境锁定，提交其他模型或配置返回 409。

网络重试保留原请求体和授权范围。同一项目和账号下，相同 `intent` 与参数会返回已注册的同一个 Bot。更改授权范围后复用 `intent` 或重放已撤销的授权，均返回 409。向同一台电脑添加另一个 Bot 时，重新读取目标并生成新的 `intent`。项目写权限或 Bot 注册失效后，协调器撤销相应 Bot 的绑定并清理它的租约。

| 状态 | 处理 |
| --- | --- |
| 400 | 核对项目 ID、UUID、版本、原生 Bot 资料和授权范围 |
| 401 | 恢复当前账号会话 |
| 403 | 检查项目写权限及请求来源 |
| 404 | 项目或云电脑不可见，或当前部署未提供托管服务 |
| 409 | 目标、工作站可用性、版本或注册状态已变化，或相同 `intent` 复用了不同参数。刷新目标并请用户重新确认授权 |

### 平台 SDK

以下示例使用已登录的 `ShadowPlatformClient`。`selectedProfile` 或 `selected_profile` 来自用户选择的运行档案，`intent` 在用户确认时一次性生成。TypeScript 的两个方法均支持传入末尾的 `AbortSignal`。示例中的 `access` 来自向导，默认值为 `isolated`。两套 SDK 均使用 `ShadowStudioComputerAccess` 表示授权范围。

```ts
const { targets } = await client.listNativeHostingTargets(projectId)
const target = targets.find(item => item.profile === selectedProfile)
if (target && (access === 'isolated' || target.computerAccess)) {
  const { botId } = await client.createNativeHostedBot(projectId, {
    intent, bot: { name: '小云', body: 'cloud' },
    computerId: target.computerId, revision: target.revision, computerAccess: access, profile: target.profile,
  })
}
```

```python
targets = client.list_native_hosting_targets(project_id)["targets"]
target = next((item for item in targets if item["profile"] == selected_profile), None)
if target and (access == "isolated" or target["computerAccess"]):
    bot_id = client.create_native_hosted_bot(project_id, {
        "intent": intent, "bot": {"name": "小云", "body": "cloud"},
        "computerId": target["computerId"], "revision": target["revision"],
        "profile": target["profile"],
        "computerAccess": access,
    })["botId"]
```

## 云电脑项目轮次

以下为既有云电脑项目管理接口，SDK 由通用 `ShadowClient` 提供。`ShadowPlatformClient` 只通过上面的项目托管接口接入原生 Bot。`canAgent` 仅代表下面这套轮次管理能力。

## 启用

按[目标版本的迁移清单](../../apps/server/src/db/migrations/meta/_journal.json)完成升级。API 需要 RustFS 工作区、相同的 SHADOW_HARNESS_RELEASES 目录、SHADOW_AGENT_RELEASE 指定的 ninoid-deepseek 0.3.0-rc.4 发行版（SDK 0.1.41）和三个授权列表的交集（SHADOW_SANDBOX_USERS、SHADOW_SANDBOX_CODE_USERS、SHADOW_HARNESS_USERS）。未启用时不开放新轮次。已绑定外部平台的实例独立保留，不自动接管。

每台协调机额外设置 SHADOW_AGENT_ORIGIN（Worker 可达且证书可信的虾豆 API HTTPS 源，不带路径）、SHADOW_AGENT_NETWORK（已限制出口的 `shadow-workload-` 前缀网络，已有 `shadow-ninoid-` 网络仍兼容）、SHADOW_AGENT_MODEL 和 SHADOW_AGENT_MODEL_KEY。模型密钥只交给协调进程，由它通过标准输入为容器引导。禁止把它写入工作区、API 服务的环境、日志或镜像。网络策略须由运维限制至 API 与批准的模型端点，网络名称本身不实施出口限制。所有候选机须有一致的 origin 和批准的镜像。按宿主机配置一次，项目无需人工提供 Bot 凭据。新项目默认使用 1 核、1536 MiB 内存和 512 MiB 临时盘，空闲 15 分钟休眠。交互电脑另行分配。

## 用户 API

所有相对路径前缀为 `/api/cloud/computers/{id}`。使用项目所有者的登录 JWT。传入 JSON。每次发送应生成新的 UUID 作为 clientId，网络重试沿用原值。revision 为发送时看到的工作区版本，入队后串行执行，运行时读取最新提交的共享工作区。

| 方法和路径 | 输入 | 返回值 |
| --- | --- | --- |
| PUT /agent | `{revision}` | `{hostingId,replayed}`，按需预热 |
| POST /turns | `{clientId,text,revision}`，非空文本最多 8192 个 UTF-16 单元 | `{turn,replayed}`，自动启用或唤醒 |
| GET /turns | 可选 before 为上一页的 next | `{turns,next}`，按时间倒序每页 30 条 |
| POST /turns/{turnId}/cancel | `{}` | `{turn}`，取消排队或执行中任务，撤销运行租约 |

新任务返回 202，相同 clientId、来源、内容及版本重试返回 200。400 为格式错误，403 为能力未开通，404 为项目或轮次不可见，409 包括版本过期、标识冲突、排空中、已有外部绑定、已进入保存阶段或已终结。每个项目最多 20 个未结束轮次，超过返回 429。操作 Worker 请使用 /agent/actions，受托管项目的底层 /api/cloud/hostings 写入返回 409。未结束时不允许休眠、停止 Worker 或销毁项目。

turn 包含 id、clientId、origin、input、revision、status、activity、reply、checkpoint、createdAt、updatedAt。queued → running → saving → completed。其他终态为 failed、cancelled、interrupted。checkpoint 是本轮保存后共享工作区的版本号。私有 memory 和 plugins 保存在独立检查点内。取消可以阻止之后的共享文件提交，无法撤销先前已经发出的外部请求。对有外部副作用的任务应另行保证业务幂等。

```ts
const {turn} = await client.sendProjectTurn(project.id, {
  clientId: crypto.randomUUID(), text: '检查 README', revision: project.workspace.revision
})
const page = await client.listProjectTurns(project.id)
```

TypeScript 另有 enableProjectAgent 和 cancelProjectTurn。Python 对应 enable_project_agent、send_project_turn、list_project_turns、cancel_project_turn。

## Ninoid 平台协议 2

Worker 使用 `/api/v1/studio/projects/{id}/bot-runtime`。只接受与当前宿主机、托管实例、项目和有效租约绑定的 Bearer 凭据。旧租约或被撤销的账号返回 401。支持 GET /whoami，POST /runtime、/runtime/one-shot、/runtime/admission、/turns/claim、/turns/{id}/renew 和 /turns/{id}/events。此配置只接收单通道文本任务，未声明工具、对话转交和高级控制能力。注册后固定 runtimeOwner，claimId 处理领取重试，generation 和递增 eventSeq 隔离旧事件，最后一条事件可原样重试。工作区落后时暂停接单并重新装载。

Ninoid 在执行前强制续约。失去租约后，尚未续约且无事件的任务至多领取三次。已续约或已发布事件的任务在新 Worker 接管时转为 interrupted，人工确认后才能重新提交。完成事件先进入 saving，RustFS 对象上传、租约和配额校验成功后，在同一数据库事务内提交工作区头部、私有检查点和完成记录。无新文件时可复用旧版本。测试使用离线 SSE 模型响应和真实无桌面 Worker，覆盖账号隔离、丢失回执、取消、租约替换与配额故障。

## 自动化和 IM 群聊

0137 起，下表路径均相对 `/api/cloud/computers`。用户操作按项目所有权验证。创建触发器与发送轮次需要同一组授权。每个项目最多 10 个触发器。暂停或移除只阻止后续触发，已排队的工作可单独取消。销毁项目会移除关联触发器。

| 方法和路径 | 输入 | 输出 |
| --- | --- | --- |
| GET /rooms | 无 | `{rooms}`，最多 500 个当前有权限且未归档的群组文字频道，已关联的优先 |
| GET /{id}/triggers | 无 | `{triggers}`，不返回密钥或其摘要 |
| POST /{id}/triggers | 下列三类输入之一 | 201，`{trigger,secret?}` |
| POST /{id}/triggers/{triggerId} | `{version,action}`，action 为 pause、resume、rotate、remove | `{trigger,secret?}` 或 `{removed:true}`，过期版本返回 409 |
| POST /{id}/triggers/{triggerId}/messages | `{messageId,text}`，text 为界面显示的完整原文 | `{turnId,replayed}`，首次 202，重复 200 |

- `{"kind":"im","channelId":"<uuid>"}` 将项目绑定到现有群聊。每个项目及同一账号下的每个频道最多一份关联。进入频道后回复自己发出的顶层文字消息，点选交给项目的按钮。服务端重新验证频道访问权限、消息归属和原文。编辑冲突返回 409。按消息 ID 去重，只传文字，不转发群历史、附件或他人发言。结果由项目所有者查看，不自动发送到群聊。
- `{"kind":"schedule","prompt":"检查项目","intervalMinutes":60}` 从创建或恢复时间开始按固定间隔触发，限 5 到 10080 分钟。API 进程每五秒最多扫描 25 条，按数据库时钟和行锁调度。漏掉的周期合并成一次，前一次尚未完成则跳过本次。入队和更新下次时间在同一事务提交。
- `{"kind":"webhook","prompt":"检查项目"}` 创建仅能执行已保存指令的事件入口。secret 只在创建和 rotate 时返回。轮换立即废止旧值，丢失时请重新轮换。密钥不得进入 URL、版本库或日志。

触发器包含 id、computerId、kind、prompt、channelId、intervalMinutes、active、version、nextRunAt、lastRunAt、lastTurnId、issue 和 createdAt。只有用户配置更改才增加 version。轮次包含可空的 triggerId 和 messageId，原触发器移除后仍能追溯。频道记录含 channelId、channelName、serverSlug、serverName、computerId、projectName、triggerId 和 active。

独立入口为 `POST /api/cloud/events/{triggerId}`，以 `Authorization: Bearer <secret>` 鉴权，每个事件传入新的 UUID 作为 `Idempotency-Key`。请求体为空或 `{}`。相同事件重复提交返回同一 turnId。新事件每个触发器限每分钟一次，超限返回 429。密钥错误、已暂停、已删除或授权过期返回 404。该入口无法读取任何任务的结果。

TypeScript 提供 listProjectRooms、listProjectTriggers、createProjectTrigger、changeProjectTrigger、delegateProjectMessage、fireProjectWebhook，Python 对应 list_project_rooms、list_project_triggers、create_project_trigger、change_project_trigger、delegate_project_message、fire_project_webhook。
