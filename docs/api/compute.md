# Ninoid Compute v1

[RFC 0002](../decisions/rfc-0002-machine-connector.md) · [安装与运维](../../apps/cloud/compute/README.md) · [TypeScript](../../packages/sdk/src/compute.ts) · [Python](../../packages/sdk-python/shadowob_sdk/compute.py)

**从 Ninoid 电脑发布应用**　账号侧使用[独立应用接口](independent-computer-apps.md)，由服务器选择计算项目和隔离规格。下文的 `app.*` 直接面向持有计算项目授权的服务端。不要把项目令牌分发给终端用户。

**托管 Ninoid Bot**　请从项目的「创建 Bot」选择云电脑和原生执行器，参见[原生托管接口与 SDK](harness-hostings.md)。本页的 `bot.*` 是独立运行消息程序的实验接口，使用不同的身份、任务协议与计量。

本页描述 Ninoid Cloud 的 Rust 开发版接口。它使用独立集群授权。现有平台账号、Desktop 登录、Connector 配对和计算授权分别校验。当前不会将平台登录自动兑换成设备权限。API 前缀与 RFC 中的拟议公共平台路由分开，尚未发布到现有云服务。

## 传输与约定

- `GET /api/compute/v1/openapi.json` 提供 [OpenAPI 3.1](https://spec.openapis.org/oas/v3.1.0.html)。运行 `./cloud schema` 可离线输出相同文档，`./cloud schema task.submit` 导出单个请求结构。以 `op` 区分请求，`x-compute-roles` 描述调用者，`x-compute-response` 对应成功数据类型。节点私有 WSS 协议另见文末。权限、余额和代次等动态条件由服务端核对。
- `GET /healthz` 仅返回服务身份和协议版本。完整健康状态需管理员调用 `cluster.status` 并核对 `node.list`。
- `POST /api/compute/v1/request` 使用 HTTPS、`Content-Type: application/json`、`Authorization: Bearer <token>`。请求体为含 `op` 的 JSON 对象。禁止 URL 参数、跨源浏览器调用、凭据重定向和 Cookie 授权。HTTP 请求上限 200,000 字节。
- `WSS /api/compute/v1/connect` 在 `address` 接受客户连接，独立的 `node.address` 只接受节点注册与心跳，两者均拒绝浏览器 Origin。客户端逐帧请求、逐帧应答。项目或管理客户端每次传入 `token`，服务端移除后才查询摘要。节点首帧另行鉴权。最大帧 2 MiB，业务请求序列化后仍限 200,000 字节。空闲 40 秒需重连或发送保活。客户通道最多 480 个连接，节点通道另有 16 个连接，超过后可直接关闭。每次最多 256 个并行客户请求进入数据库等待，余者返回 `overloaded`。
- 身份、电脑名、项目名、任务键和快照名均为 1–64 个 ASCII 字母、数字、`_-.`，首字符须为字母或数字。节点名最多 24 个字符。时间为带时区时间戳，时长按字段后缀计，CPU 资源单位为 mCPU，内存为 MiB。游标 `after` 是已处理的最后一个 ID，默认 0。分页操作每页最多 100 条，按递增 ID 返回 `items`。
- 成功返回对象。拒绝返回 `{"error":"tenant_full","retryAfterMs":500}` 一类对象。WSS 同样返回业务错误，HTTP 还附对应状态码，可重试时响应头 `Retry-After` 为上取整的秒数。调用方记录错误代码与操作键，日志不得记录令牌、输入、文件或任务结果原文。

## 身份与运维

凭据为本地生成的 32 字节随机数编码成 64 位小写十六进制。签发时仅发送令牌文本的 SHA-256 十六进制摘要 `digest`。CLI 用 0600 临时文件承接生成值，收到明确响应后才改名。若网络在签发时中断，保留 `.pending`，先核对目标授权再轮换。管理员可以签发项目权限。管理接口不提供直接读取项目内容的方法。`whoami` 返回当前角色与范围，节点凭据不能调用客户 API。

| 管理员操作 | 参数及结果 |
| --- | --- |
| `policy.export` | 读取版本、集群标识和可编辑策略，不含凭据 |
| `policy.plan` | `policy`，检查配置与当前容量，返回差异和确认摘要，不写入 |
| `policy.apply` | `policy, confirm`，确认摘要需与已审核提议和当前配置匹配。重新检查队列后在单一事务提交 |
| `cluster.status` | `name, paused, controllerTerm, schedulerTerm, schedulerOnline, nodes, tenants, computers, placed, pending, ready, running, queued, queue_cap, reservedQueue, unusedReservedQueue, pendingRemoval, oldestQueuedMs, pressure`，其中 ready 仅统计在线且核对通过的实例 |
| `budget.get` | 管理员传 `tenant, project?`。项目持有者不带参数只读自身额度。委托凭据无权访问 |
| `budget.set` | 管理员传 `tenant, project?, version, currency, limitMicros`。省略项目设置租户上限。空字符串和 null 无效。低于已占额度时拒绝 |
| `budget.clear` | 管理员传 `tenant, project?, version, confirm`，重复输入项目名或租户名确认。清除上限，历史金额保留 |
| `cluster.configure` | `paused?`、`limit?`，限额 1–4096，仅影响后续入队。暂停仍接单，已运行任务继续执行，超时与撤销仍生效 |
| `tenant.put` | `tenant` 必填。全量替换策略，默认 `pool=default, weight=1, machines=2, active=2, pending=16, reservedPending=0, cpu=1000, mem=288, monthlyLimit=0, allowRunc=false`。权重 1–100，活跃 1–128，排队 1–1024，月任务限额 0 表示不限制。降低上限不强杀现有环境 |
| `tenant.list / tenant.enable / tenant.disable` | 启停传 `tenant`。停用会停止电脑并取消该租户未完成任务。重新启用不会自动开机 |
| `project.configure` | `tenant, project` 必填。全量替换 `machines, active, pending, cpu, mem, monthlyLimit`，缺省或 0 继承租户上限。项目限制与租户合计限制同时生效，配置较高也不能扩大团队额度。凭据轮换保留策略，降低限额不强杀旧任务 |
| `project.issue` | `tenant, project, digest, ttl?, rotate?`。60–2,592,000 秒，默认 86,400 秒。已有有效凭据需显式 `rotate=true`。换证停止该项目电脑、撤回子授权 |
| `project.list / project.revoke` | 列表可按 `tenant` 过滤。撤销传 `tenant, project`。项目凭据失效后旧连接下一次请求被拒绝 |
| `node.put` | `node, pool?, tenant, runtimes, digest, cpu?, mem?, slots?, rotate?`。默认 2000 / 576 / 2。原生 runc 必须指定租户，受控共享需省略 tenant 并传 `sharedPreview=true`。重新登记前先排空并回收原实例，令牌更新需要显式轮换 |
| `fleet.list` | `node?, tenant?, project?, kind?, after?`。kind 可选 computer、bot 或 app。分页返回尚未删除的所有资源的 ID、kind、代次、归属、节点、运行时、限额、运行状态、接管状态与积压。无电脑名、容器 ID、文件和任务结果 |
| `fleet.move` | `node, id, generation, destination, confirm`。管理员排空源节点后迁移空闲实例。`confirm` 重填 ID。冷启动会短暂中断服务。`fleet.list` 用 `movingTo` 查看预留目标，`diskPinned` 为真时拒绝。`node.list` 用 `incoming` 查看迁入数量 |
| `fleet.replan` | 参数同 `fleet.move`。只允许已确认退出、`pending` 且 `node=null` 的实例。请求中 `node` 是当前预留目标。改派及实际放置各增加一次代次。见[运维说明](../../apps/cloud/compute/README.md#迁移空闲实例) |
| `fleet.sleep` | `node, id, generation, confirm`。确认值重复电脑 ID。仅在排空中的原节点上休眠在线空闲电脑。运行中、已接管或仍有队列时拒绝。返回 removing，等待 `fleet.list` 确认释放 |
| `node.list` | 注册容量、节点上报、可用运行时、资源池、归属、代次、心跳、预留量和任务数。无节点凭据 |
| `node.slots / node.drain / node.resume / node.disable` | `node` 必填，设置槽数另传 `slots`。排空后拒绝新增任务及放置，已接收任务允许完成。注销前需无绑定。停用后需重新注册 |
| `usage` | 可传 `tenant`、`project`、`kind`（computer、bot、app）和非负十进制单价字符串 `hourlyPrice`，最多 6 位小数。`items` 按租户、项目、运行时、kind 汇总。total 为 Agent 作业和 Bot 消息的数量，应用请求走网关，未计入异步任务数。`measured` 标记有 CPU 样本的任务数。`reservedSeconds` 累加环境就绪至回收的区间，`busyNodeSeconds` 按节点合并重叠区间，`busyNodeCost` 为合并秒数乘单价再除 3600。未给单价时返回 null。各租户分表可能重叠，不要把各自的节点成本相加。该值不含空闲和附加费用。可相加的分摊值见下方 |
| `audit` | `tenant?, after?`，独立的管理审计流 |

`controllerTerm` 和 `schedulerTerm` 分别表示两个控制角色获授的当前任期，0 表示调度器尚未取得任期。任期只在同一个集群内比较。`schedulerOnline` 要求调度器会话仍存活、租约未过期且本任期最近 3 秒内确实提交了心跳。`doctor` 同时检查控制面、节点与调度状态。任期变化后客户端应重新鉴权和获取会话，尚未收到响应的写入按原幂等键对账。

`./cloud metrics` 或 `./cloud --json metrics` 从管理端读取 `cluster.status`。`oldestQueuedMs` 由数据库中最早的排队时间计算，空队列为 0。`pressure` 提供进程在线时长 `uptimeSeconds`，独立节点通道标识 `dedicatedNodeChannel`，当前连接与上限 `clients/clientLimit, nodeConnections/nodeLimit`，因连接满载而关闭的 `droppedClients, droppedNodes`，请求数与上限 `inflight/requestLimit`，任务首次接收、幂等命中、背压、永久拒绝和暂不可用计数 `accepted, replays, backpressure, rejected, unavailable`。`appInflight/appLimit` 记录当前应用请求和上限。`appResponses` 是取得有效上游响应的数量，包含应用本身的非 2xx 响应。`appThrottled`、`appUncertain` 和 `appDeclined` 分别统计网关限流、结果不确定和其他拒绝。连接数包括当前管理请求，计数在 Controller 重启时归零。数据库任务与用量不随计数器重置。

`usage` 以 `allocationBasis=reserved_mcpu` 按预留 CPU 比例分配同时占用的节点时间，返回 `allocatedNodeSeconds` 和 `allocatedCost`。每行有 `reserved_seconds, allocated_node_seconds, allocated_cost`。无单价时费用为 null，零单价为 0。无任务的已就绪环境也产生占用。分摊先核对全节点，再按范围过滤。按资源占用结束时间、实例 ID 和代次排序，先对每个累计端点取整再相减汇总，秒保留三位，费用六位。后续产生的独立工作负载不能改变已结束区间的分摊。单独计算过滤范围的占用费用与累计端点相减可能存在尾数差异。同一结束时刻的分摊可以相加。`busyNodeSeconds` 仍表示筛选出的环境在节点上覆盖的时间，筛选结果之间允许重叠。详见[计量与恢复](../decisions/rfc-0002-machine-connector.md#计量与恢复)。

`reservedPending` 属于租户总排队上限的一部分，仅接受从 0 到 `pending` 的整数。其他租户不能使用这些位置，停用租户保留原策略。管理员应显式释放不再需要的保留位。`reservedQueue` 和 `unusedReservedQueue` 分别为保留总数和未占用数。在队列已有保留位时，调整配置必须容纳现有排队任务和所有未用保留位。即使未配置保留位，已经入队的任务也不会因缩容被移除。月任务限额统计当前数据库自然月内已开始或仍排队的任务，按创建时间归月。

TypeScript 管理端可用 `clusterStatus()`、`putTenant(policy)`、`configureProject(policy)`、`fleet(filter)`、`sleepIdle(target, confirm)` 和 `usage({ tenant, project, kind, hourlyPrice })`。Python 对应 `cluster_status()`、`put_tenant(name, reserved_pending=2, ...)`、`configure_project(tenant, project, active=1)`、`fleet(node=...)`、`sleep_idle(target, confirm=...)` 及 `usage(tenant=..., project=..., kind=..., hourly_price=...)`。签发和轮换凭据时优先使用 CLI。任何凭据都不应放进前端包或配置模板。

### 预算和实际费用

`monthlyLimit` 限制任务数。`maxMonthlyMicros` 是单次批准的单台月估算上限。`budget.set` 则限制每个 UTC 自然月的累计授权金额，同时作用于租户和项目。所有金额使用币种的百万分之一为单位，取 0 到 9007199254740991 之间的整数。`0` 禁止新增正数金额，只有显式 `budget.clear` 才取消上限。批量配置、项目换证不会改变金额策略。

`budget.get` 返回 `tenant, project, period, version, currency, limitMicros, committedMicros, activeMicros, availableMicros, unpricedActive, otherCurrencyUnits`。`project=null` 表示整个租户，仅管理员可查。`period` 形如 `2026-12`。初始版本为 0。`limitMicros=null` 表示没有上限，`availableMicros` 也为空。`currency=null` 时不给出金额。未定价的存量实例、同月其他币种分别列出数量，存在这两类情况时不能新增上限。设置了预算的集群拒绝改变币种或撤销报价。使用新集群恢复数据后先核对并重新设置相同币种的报价。

1. 每笔分配按当时的价格和资源量记账，先合并 CPU、内存、存储三项再四舍五入到微单位。每个 UTC 月取各个实例当月的最高估算求和。`activeMicros` 对应未删除实例的当前估算，含休眠及关机。删除或缩容只影响下月结转。替换发布会创建独立实例，计入新实例。未进入分配事务的失败请求没有占额，分配后启动失败仍占用本月授权。
2. 已定价的创建提案和成功回执可包含 `projectBudget`。返回预览或提交时的项目快照。其他项目金额、租户余量和账号凭据不进入 Studio 面板。审批重新校验单台、当前项目和租户余额。价格或授权策略变更后重新预览，移除预算也会增加版本。相同请求重放返回原回执，可另查最新余额。
3. 查询累计金额不能代替核对实际使用时长、折扣、续费或退款。假设下例管理员已配置 CNY 报价，项目每月可申请累计月估算 30 元的资源。

```ts
const scope = { tenant: 'art', project: 'game' }
const current = await admin.budget(scope)
const saved = await admin.setBudget({ ...scope, version: current.version,
  currency: 'CNY', limitMicros: 30_000_000 })
const own = await client.budget()
```

```python
current = admin.budget("art", project="game")
saved = admin.set_budget("art", project="game", version=current["version"],
                         currency="CNY", limit_micros=30_000_000)
own = client.budget()
```

### 声明式策略

从 `policy.export` 开始，文档为 `{version:1, cluster, clusterId, limit, tenants, projects, nodes}`。结构与普通管理操作共享数值范围，三组数组必填，合计最多 512 条，受请求大小上限约束。缺少的记录保持原状，已列记录必须完整。未知字段和同类重复目标会被拒绝。

- `tenants` 的每项包含 `tenant, pool, machines, active, pending, reservedPending, weight, cpu, mem, monthlyLimit, allowRunc`。支持新建，不授予项目访问权。
- `projects` 的每项包含 `tenant, project, machines, active, pending, cpu, mem, monthlyLimit`。仅可调整已签发项目的限制。0 沿用租户策略。
- `nodes` 的每项只包含 `node, slots`，必须已登记。批量操作不改变节点归属、运行时、排空、启停或凭据。运行中的实例仍受现有限制。

预览返回 `{cluster, clusterId, fingerprint, applied:false, changes:[{op,before,after}]}`。新记录的 `before` 为 null。批准时提交同一份文档和 `confirm=fingerprint`。摘要绑定本集群当前可编辑配置与提议。无差异返回空数组。批量切换保留位先释放再增加。审批期间任务可能继续入队，应用前会再次检查，容量不足时整批拒绝。成功后 `applied=true`，有变更时写入各目标事件和 `policy.applied`。恢复备份得到新的集群标识，需要重新导出。该摘要用于防止误覆盖，授权仍由管理员凭据决定。

TypeScript 调用 `exportPolicy()`、`planPolicy(document)`、`applyPolicy(document, reviewedFingerprint)`。Python 调用 `export_policy()`、`plan_policy(document)`、`apply_policy(document, confirm=reviewed_fingerprint)`。出现 `stale_policy` 或连接中断时重新导出并比较差异，不要自动批准新提议。

### 地区和报价

管理员通过 `cluster.status` 读取 `offer = {region, version, rates}`。`cluster.offer` 完整替换地区和单价，需要带上读到的 `version`。版本冲突返回 `stale_offer`，需重新取得价格并让用户复核。一个控制器声明一个实际部署区，地区标识不搬迁节点。`rates=null` 表示没有设置价格。否则传大写三字母 `currency` 及非负整数 `vcpu, memoryGib, storageGib`，分别表示每月每 vCPU、GiB 内存、GiB 主目录的单价，单位为百万分之一货币单位。预计整月价格由各项资源乘单价求和后四舍五入到整数微单位。示例中三项单价分别为 10000000、5000000、1000000，500 mCPU、256 MiB、16 MiB 返回 `6265625`。此结果供确认资源使用。没有下单、扣费或续期的副作用。

## 项目操作

项目范围由服务端验证后的凭据决定。越权传入 tenant 或 project 会被拒绝。创建成功可以仍处于 pending，调用 `computer.get` 观察 `state=ready` 且 `online=true` 后再提交。可用工具取电脑上报的 `tools` 与调用者授权的交集。断连不等同于删除。对结果不明的写入，须先核对状态。

| 操作 | 参数及语义 |
| --- | --- |
| `computer.options` | 项目凭据查询可创建的环境，返回 `os, offer, storageMiB, remaining, paused, items`。管理凭据与 Agent 子授权不可用。候选项与选择约束见下表 |
| `computer.quote` | `os?, region?, offerVersion?, preset?, runtime?, cpu?, mem?, storageMiB?`。只读预检。`supported` 是能力与配额是否允许该规格，`free` 表示当前有空位，`monthlyMicros=null` 表示未定价。传入过期区域或价格版本返回 `stale_offer` |
| `computer.create` | `computer` 及与报价相同的可选字段。交互式创建应透传确认过的 `region, offerVersion`。默认 custom、systrap。省略 CPU 或内存时分别采用预设默认值，可调整到 100–4000 mCPU、64–4096 MiB。拒绝外部传入镜像、工具清单或初始文件。同名重试要求预设、资源和运行时均相同。已删除名称保留，运行时不会自动降级 |
| `computer.list / computer.get` | 列表支持 `after`。单项传 `computer`。返回状态、期望状态、代次、资源、队列、修订和接管状态。`workspaceBytes` 为完整 JSON 编码大小 |
| `computer.start / computer.stop / computer.sleep` | `computer`。停止或休眠取消未完成任务并回收实例，保留逻辑工作区。若旧实例失败且未核对，先停止再启动 |
| `computer.resize` | `computer, cpu, mem, storageMiB, version, offerVersion`。使用 `computer.get` 的 `config_version` 和最新报价版本。在已完全停止或休眠时提交。拒绝缩小主目录、过期配置、无可用规格和超配额。成功后配置版本 +1，须另行启动 |
| `computer.restart` | `computer, generation`。仅接受当前代次，必须在线、无排队和运行中任务、无人工控制。等待新一代实例在线。旧会话和进程终止 |
| `computer.select / computer.bind` | `context, tool, computer?, preset?, input?`。预览或建立选机关系，返回 `context, computer, generation, preset, reason, binding`。尚未绑定时 `binding=null` |
| `computer.bindings / computer.unbind` | 当前调用身份的绑定列表支持 `after`，每页至多 100 项。解绑传 `context, id`，校验原绑定 ID，仍有排队或运行中作业时返回 `busy` |
| `task.dispatch` | `context, key, tool, input?, computer?, preset?, waitMs?, observeMs?`。首次成功入队时可自动绑定，返回的任务携带 `selection`。使用 `task.get / cancel` 查询和取消 |
| `computer.hold / computer.release` | `computer`。等待活动任务结束后申请人工控制，冻结后拒绝新提交，已有排队任务仍受截止时间限制。有工作区变更时交还是异步的，须等 `owner_mode=false`、`workspace_state=idle` 及新实例在线 |
| `session.open` | `computer, mode`。先取得 `computer.hold`。`terminal` 可传 `columns` 24–240 和 `rows` 10–100，默认 100×28，tmux 状态行占 1 行。只允许使用返回的 `sessionModes`。`desktop` 与 `ssh` 不带行列数 |
| `computer.autosave` | `computer, everySeconds, version`。只限项目授权与启用了主目录的电脑。传入当前 `config_version`，滞后时返回 `stale_version`。间隔可用 30、60、300、900 秒，0 表示关闭。保存中修改会返回 `busy` |
| `session.save` | `computer`。在保持接管的情况下异步保存，成功后 `workspace_state=live` 且 revision 递增 |
| `session.discard` | `computer, confirm`，可选 `ifMatch`。重复电脑名确认，丢弃未保存变更、释放控制权并重建实例 |
| `computer.delete` | `computer, confirm`，确认值需等于电脑名。清理文件、快照和作业输入输出，保留状态、计量与审计。等待 `state=deleted` 才视为完成 |
| `access.issue` | `computer, access, digest, tools, ttl?`。项目所有者给一台电脑签发指定工具子授权。60–86,400 秒，默认 3600 秒，上限不超过父授权。每台电脑最多 32 个活跃子授权 |
| `access.list / access.revoke` | `computer`，撤回另传 `access`。子授权只能读指定电脑、提交获准工具、查询或取消自己的任务。不能签发授权、访问父任务结果、切换电脑、管理快照或控制生命周期。撤销或过期取消该子授权的排队及运行中任务，后者触发电脑实例回收 |
| `task.submit` | `computer, key, tool, input?, waitMs?`，排队期限默认 120,000 ms，允许 100–3,600,000。输入为对象，数据库 JSON 文本上限 150,000 字节。`key` 在项目内唯一，指纹包括电脑 ID、工具、输入和排队期限。同键同参数返回原 ID 与 `replayed=true`，不同参数 409 |
| `task.get / task.cancel` | `id`。终态为 succeeded、failed、expired、cancelled、unknown。运行中取消会回收实例。等待移除证明后重建。结果只在单项响应返回。`unknown` 不自动重做 |
| `task.list / events` | `after?`，任务列表另支持 `computer?`。事件仅限项目所有者，任务清单不携带输入、结果或指纹 |
| `snapshot.list / snapshot.create / snapshot.restore / snapshot.delete` | `computer`，变更另传 `snapshot`。恢复和删除需 `confirm` 等于快照名。恢复和删除还可传 `snapshotId` 防止误操作同名替换件，控制台和 SDK 的具名方法默认携带。仅在 sleeping 或 stopped 时恢复。快照只含已提交的文件修订，每台 8 份。创建返回 `Computer.snapshot`，列表返回 `items`，每项有 `id, name, revision, created, paths`，不返回文件原文 |

### 按用途选择配置

`computer.options` 只返回当前项目能在同一个在线节点满足的候选项。`items[]` 包含 `preset, cpu, mem, requires, initialFiles, choices`，初始文件只返回路径。每个 `choices[]` 包含 `runtime, free, drive, plans`。每个可选档位包含 `tier, cpu, mem, storageMiB, free, monthlyMicros`。可用档位为 `compact, balanced, performance` 的子集。当前系统为 `linux`，其他系统会被拒绝。默认资源按租户和项目上限筛选，`custom` 允许把资源调小。`remaining` 是还可创建的实例数，休眠实例仍占名额。调度暂停、名额耗尽或默认 CPU / 内存不足时 `free=false`。该提示不预留资源，不能保证启动时延。多次并发创建时控制器和调度器重新检查权限、代次与余量。排空的节点不再贡献候选项。无可用配置时返回空列表。

| preset | 默认 mCPU / MiB | 同一节点要求 | 初始文件 |
| --- | ---: | --- | --- |
| `terminal` | 500 / 256 | terminal、python | `report.py` |
| `desktop` | 750 / 384 | desktop、terminal | 无 |
| `media` | 1000 / 512 | ffmpeg | 无，上传 JPEG / PNG 后可生成预览 |
| `site` | 500 / 256 | terminal、static | `index.html` |
| `bot` | 500 / 256 | terminal、python | `notes.py` |
| `game` | 750 / 384 | terminal、python | `room.py`，带表单和回合编号校验的双人 HTTP 房间 |
| `render` | 1000 / 768 | terminal、blender | `scene.py`，CPU 渲染预览到 `orbit.png` |
| `workspace` | 250 / 144 | files | `outline.txt` |
| `custom` | 500 / 144 | 无附加要求 | 无 |

预设固定初始文件和调度要求，不会自动执行脚本、对外开放端口或持续发布服务。`computer.get` 和列表返回 `preset` 与 `requirements`。用户可编辑初始文件，重放创建、重启或恢复不会再次写入模板。`site`、`game` 和 `bot` 仍是云电脑，使用快照发布时才产生独立的服务版本。

### 工作区、主目录和监控

`/tmp/work` 保存可在工具和人工会话之间交接的项目文件。`storageMiB` 默认 0，启用持久主目录时可选 8、16、32、64 MiB，内存至少是所选容量的 4 倍。`drive` 能力需要节点镜像支持。`/data` 为人工会话的 `HOME`，挂载受限的内存文件系统。可保存 Python 用户包、配置和正常关闭的 SQLite 数据库。限制为 4096 个条目、32 层、每条相对路径不超过 192 字节，拒绝链接与特殊文件。文件没有可执行位，不能在此安装依赖特权的系统软件。定时保存、`session.save` 或 `computer.release` 时和项目文件共同提交，读取 `drive_bytes` 查看已保存的内容量。重建只恢复已提交内容。`session.discard` 放弃未提交更改。项目文件 API、项目快照、发布清单都不含主目录。回滚项目快照不回滚主目录。

启用持久主目录后，首次打开交互工作区时默认设置 60 秒自动保存。`autosave_seconds`、`autosave_due`、`autosaving`、`saved_at` 分别表示间隔、下次计划、正在自动保存和上次完整保存时间。只有电脑在线且保持接管才会运行，断开查看器不停止计时。控制面离线、同节点排队和文件正在变化都可能推迟保存。自动保存没有变化时更新保存时间并复用旧版本。项目变化时推进 `revision`，主目录没有变化时 `drive_version` 不变。手动保存或交还仍完整提交。内存、打开的文件描述符和进程没有序列化。数据库需要应用自行保证一致性。

```ts
const status = await client.ready('desk')
const saved = await client.setAutosave('desk', 300, status.config_version)
console.log(saved.autosave_seconds)
```

```python
row = client.ready("desk")
saved = client.set_autosave("desk", every_seconds=300, version=row["config_version"])
print(saved["autosave_seconds"])
```

`computer.get` 返回 `started, workspaceBytes, storage_mib, drive_bytes, config_version, sessionModes, metrics`。`metrics` 包含 `sampled, intervalMs, cpuMilli, memoryBytes, processes`，代表同一代次的容器采样。CPU 是两次累计用量之差除以采样间隔，短时间内可能略超配置。样本超过 5 秒、心跳超过 3 秒、实例或节点代次不符时返回 null。缺测时显示“暂无数据”。`workspaceBytes` 是序列化工作区的字节数，`drive_bytes` 是已保存的主目录内容。两者都不代表宿主磁盘的空闲容量。

### 为会话选择电脑

`context` 为 1–64 字符的标识，遵循项目名规则，勿发送原始聊天文本。项目授权和每个工具子授权分开保存绑定，每个身份每个项目最多 256 条。`automatic` 按工具、可选预设、输入文件或已完成的素材进行筛选，优先未完成作业数少的实例。`manual` 表示用户指定，`grant` 表示子授权限定，`bound` 表示已有绑定。预览不占位。若需保证落到已展示的电脑，提交时同时传 `computer`。上下文冲突返回 `binding_conflict`。已绑定的电脑离线或被接管时拒绝派发，恢复后重试或显式解绑。选机不隐式启动、购买或读取本地文件。重试使用原始参数和原键，即使之后换机也返回首次作业。

```ts
const target = { context: 'review-7', tool: 'file.list' } as const
const suggested = await client.select(target)
const result = await client.run({ ...target, computer: suggested.computer, key: 'review-7-step-1' })
```

```python
pick = client.select("review-7", "file.list")
job = client.dispatch("review-7", "file.list", computer=pick["computer"], key="review-7-step-1")
done = client.wait(job["id"])
```

### 交互会话

仅项目身份可显式接管。终端、SSH 与桌面共用环境内的 `/tmp/work`，不可从登录状态推导用户设备或本地目录权限。`session.open` 返回 `computer, generation, ticket, expiresIn, path, protocol, mode`。在 20 秒内连接同源 `WSS /api/compute/v1/session`，按顺序发送两个子协议 `ninoid.session.v1` 和 `ticket.<64位十六进制值>`。票据一次有效，禁止放进 URL、访问日志或可持久化缓存。浏览器请求校验 Origin。终端传递 PTY 字节，桌面传递 RFB 字节，单次输入最多 64 KiB。同一实例代次只允许一个输入通道。控制面定期重查权限和代次，空闲输入上限 30 分钟。断线后凭同一项目权限重新取票。断开不触发交还或持久化。原实例仍在时可重新附着到 tmux 和桌面。

`computer.get` 的 `workspace_state` 依次可为 `idle → opening → live → checkpoint → live`，交还时进入 `saving`。`workspace_seq` 标明工作区操作序号，拒绝旧回执。保存整个已验证的文件树，禁止链接、特殊文件和越界路径。保存前应暂停会写文件的程序。若 `issue` 提示超限、不支持的条目或扫描期间出现变化，保留上次已提交版本及当前控制权。修复后重试，未保存的现场可能随实例丢失。快照只含已提交文件。休眠恢复、接管、快照和素材分别管理。

`session.discard` 前应向用户展示即将放弃的工作区和数据损失范围。确认时建议同时带上 `ifMatch`，由刚才展示的 `computer.get` 结果中的 `id`、`generation`、`workspace_seq` 三个整数构成。字段不全或版本变化时停止并返回 `409 stale_target`，由用户重新确认。省略它时只有原有的名称确认和授权检查，无法排除旧页面操作新会话。此版本号表示工作区生命周期操作，不能判别同一终端内的每次按键。

```json
{"op":"session.discard","computer":"studio","confirm":"studio","ifMatch":{"id":7,"generation":2,"workspace_seq":4}}
```

当已确认运行的临时实例退出且 Docker 明确记录内存耗尽时，`computer.get` 可能返回 `state=failed`、`issue=guest_oom`。若持有交互控制权，可用上述操作从最后一次保存的内容重建。TypeScript 为 `client.discardSession(previous.name, previous.name, previous)`，Python 为 `client.discard_session(previous["name"], confirm=previous["name"], expected=previous)`。新一代实例不会恢复未保存修改和旧进程。内存不足未解决时请先减少并行任务或调整规格。

终端和桌面都是有序字节流，应用层不得依赖一条 WebSocket 消息对应一个按键或一行命令。输入单帧上限为 64 KiB。网关可在 2 ms 的窗口内合并至多 256 帧，达到 16 KiB 时停止收集，下发前按 64 KiB 分块。过载时结束该会话，重连需新票据。未确认的键盘输入不会自动重放。

TypeScript 的 `connectSession(computer, 'terminal', { columns: 100, rows: 28, signal })` 返回正在建立的 WebSocket，等待 open 事件再写入。`saveAndWait`、`releaseAndWait` 等待对应操作完成。Python 使用 `connect_session`、`save_and_wait`、`release_and_wait`。原始取票、保存和明确丢弃分别见 `openSession / open_session`、`saveSession / save_session`、`discardSession / discard_session`。断线重试获取新票，不能重发无法确认是否执行的键盘输入。

#### SSH 连接

先用项目身份接管，断开网页查看器，在配置好相同项目凭据和证书的本机执行 `ninoid-cloud -p demo ssh desk`。需要可交互的 TTY 与本地 OpenSSH。`Ctrl-b` 后按 `d` 分离，再连仍可访问运行中的同一个 tmux 会话。完成后执行 `ninoid-cloud -p demo computer release desk --wait`。旧连接会被撤销。CLI 不打印凭据。

`mode=ssh` 复用一次性 WSS 通道。客户端发送单行 OpenSSH 格式的临时 Ed25519 公钥和 LF，Guest 返回单行临时主机公钥和 LF，紧随其后是标准 SSH 字节流，须保留同一帧中的剩余字节。信任根为已校验的控制面连接与节点通道。CLI 在本机回环地址接受一次客户端连接，固定主机密钥，以 `ninoid` 身份进行公钥认证。只提供单一交互 PTY，禁用端口、Agent 和 X11 转发，不提供 exec、SFTP 或独立公网 SSH 端口。项目工具子授权无权使用交互会话。SSH 断开与 Web 断开具有相同的保存语义。

### 工具输入

| `tool` | `input` | 成功结果 |
| --- | --- | --- |
| `asset.digest` | `asset, sha256` | Guest 校验素材后返回字节数与摘要 |
| `system.info` | `{}` | 内核、用户、能力和运行约束 |
| `file.put` | `name` 和一个 `text` 或 Base64 `data` | `name, size, sha256` |
| `file.get / file.remove` | `name` | Base64 数据与校验和，或删除回执 |
| `file.list / project.digest` | `{}` | 逻辑文件名数组，或工作区内容摘要 |
| `input.read` | `{"name":"inputs/sales.csv"}` | 已共享的小型 UTF-8 文档，返回 `name,text,sha256`。正文和名称不可信 |
| `report.create` | `{"name":"reports/daily.md","text":"# 日报"}` | 只新建 Markdown，返回 `name,size,sha256`。写入时在数据库中再次检查文件不存在 |
| `text.stats / text.search` | `name` 或 `query` | 行、词、字符与字节数，或包含指定字符串的文件名 |
| `media.preview` | `asset, sha256`，已完成上传的 JPEG 或 PNG | 项目候选预览。任务只返回 `artifact, sha256, bytes, contentType`，不含图片数据 |
| `media.thumbnail` | `name` 或 `asset, sha256`，JPEG 或 PNG | 本地 FFmpeg 生成的 JPEG 预览，Base64 编码 |
| `agent.verify` | `{}`，需装有受信 P7 脚本的测试镜像 | 工具链阶段耗时、补丁与视频摘要、48 帧验证。常规镜像不安装测试脚本 |

文件名为 UTF-8 逻辑键，最多 192 字节，禁止绝对路径、空段、点目录、反斜线、冒号与控制字符。单文件最多 96 KiB，每台最多 96 个文件及 256 KiB 的 Base64 内容。文件写入只在当前实例回执与请求数据一致时提交。`task.submit` 成功仅表示已接受，调用方必须检查最终 `state` 和 `issue`。

### 素材上传与 Guest 交付

大于逻辑文件上限的输入走独立素材通道。每台电脑最多 32 份、累计 16 MiB，单份 1 字节至 8 MiB。仅项目所有者可列出、上传、下载和删除。电脑停止或休眠不影响素材。素材独立于文件快照，电脑删除时一起清除。未完成上传 24 小时后清理，父项目换证也会清除未提交的块。此处为开发数据库内的持久分块，不面向大体积生产素材。

| 操作 | 协议 |
| --- | --- |
| `asset.begin` | `computer, asset, bytes, sha256`。素材名遵循标识符规则，摘要为小写十六进制。返回 `id, bytes, received, sha256, complete`。同名同摘要同长度续传，内容冲突返回 409 |
| `asset.list / asset.status` | `computer`，单项另传 `asset`。`received` 是下一块的精确字节位置 |
| `asset.part` | `computer, asset, upload, offset, data, sha256`。`upload` 为资产 ID，每块从 65,536 的整数倍开始，末块可更短。`data` 为 Base64，摘要基于原始块。跳块、错摘要或替换已上传块都被拒绝，原内容重放安全 |
| `asset.finish` | `computer, asset, upload`。检验全长和完整摘要才提交。提交后的对象不可覆盖 |
| `asset.read` | `computer, asset, upload, offset`，返回 `offset, data, sha256`。下载方另需校验整份摘要 |
| `asset.delete` | `computer, asset, upload, confirm`，确认值需等于素材名。排队或运行中任务引用时返回 busy |

`asset.digest` 和 `media.thumbnail` 的任务输入可以指定 `{ "asset": "source.png", "sha256": "..." }`。前者返回已验证字节数与摘要。后者也可以传原来的 `name` 引用小文件。服务端冻结素材 ID，节点在同一 WSS 心跳上每轮最多读取 4 个块，逐一重核授权、连接代次、环境、实例和在途任务。Guest 再验每块和整份摘要。Node 断线后未交付完的任务从首块重取，客户端上传断点可跨数据库重启。

TypeScript 使用 `uploadAsset(computer, name, bytes)` 与 `downloadAsset(computer, name)`，Python 使用 `upload_asset(computer, name, data)` 与 `download_asset(computer, name)`。网络中断后用同名同内容重新调用上传即可。下载仅在完整验证后返回。

### 产物审核

项目持有人通过以下操作读取或审核当前项目的产物。被委托的 Agent 可以获得 `media.preview` 工具权限。此权限不包含审核、下载或列表。用于运维的管理员身份也不能直接调用这些操作。项目信任边界与单机运维限制见[运行手册](../../apps/cloud/compute/README.md)。

| 操作 | 输入 | 结果 |
| --- | --- | --- |
| `artifact.list` | `status?, after?` | `items`，每页 100 条。可选 pending、approved、rejected、removed |
| `artifact.get` | `id` | 单份清单，不含字节 |
| `artifact.read` | `id, sha256` | 清单及 Base64 `data`。仅限 pending、approved |
| `artifact.approve` | `id, sha256` | 从 pending 到 approved，按项目顺序分配 `version` |
| `artifact.reject` | `id, sha256` | 从 pending 到 rejected，删除内容 |
| `artifact.remove` | `id, sha256, confirm` | 从 approved 到 removed，确认值为数字 ID，清除内容并保留记录和版本号 |

清单包含 `id, tenant, project, computer, job, attempt, generation, runtime, image, tool, tool_version, source, sha256, bytes, content_type, status, version, created, reviewed, reviewer_revision`。`attempt` 为本轮调度序号。`source` 固定素材 `id, name, bytes, sha256`。审核与下载用输出摘要。审核记录的 `reviewer_revision` 标识项目凭据修订号，无法区分共用凭据的个人。相同决定返回同一状态及 `replayed=true`。不同决定冲突。删除电脑会拒绝仍在等待审核的产物，已接收的版本独立保留。每份 JPEG 上限 96 KiB，每项目最多 128 项在途、待审核和已接收预览合计。删除内容不会清除既有备份中的历史副本。

### 错误与重试

| HTTP | 常见错误 | 建议 |
| --- | --- | --- |
| 400 / 413 / 415 | `invalid_request, invalid_resources, invalid_reservation, invalid_input, invalid_policy, confirmation_required, payload_too_large, invalid_type, asset_unavailable, checksum_mismatch` | 修正输入或减小请求 |
| 403 / 404 | `denied, tool_denied, runtime_denied, not_found` | 核对当前凭据、目标及授权范围 |
| 409 | `conflict, reservation_conflict, move_in_progress, disk_pinned, budget_currency, budget_below_committed, stale_proposal, wrong_cluster, stale_policy, stale_target, busy, human_control, draining, drain_first, rotation_required, reconcile_first, stop_first, deleted` | 核对现有操作，等待或显式调整 |
| 429 | `project_full, tenant_full, cluster_full, capacity_reserved, move_capacity, project_spend_limit, tenant_spend_limit, overloaded, project_quota, quota, project_budget, budget, artifact_quota` | 有正值重试提示时按提示退避并加抖动。硬性配额或预算需调整策略 |
| 503 | `offline, unavailable, runtime_unavailable, no_eligible_node, tool_unavailable` | 先核对节点能力、服务状态与旧回执，禁止自动更换信任等级 |

## 双语言 SDK

使用受信 CA 建立 HTTPS，开发机可通过 `NODE_EXTRA_CA_CERTS` 指定本地 `cert.pem`。Python 给 `ssl.create_default_context` 传相同证书。示例在已有 `demo` 项目下为专属节点显式选择 runc，令牌通过外部安全配置提供。SDK 不会自动把凭据传给其他地址。轮询超时不取消原任务。

```ts
import { NinoidCompute } from '@shadowob/sdk'

const compute = new NinoidCompute(origin, projectCredential)
const catalog = await compute.computerOptions()
const site = catalog.items.find(option => option.preset === 'site')
if (catalog.paused || !catalog.remaining || !site?.choices.some(c => c.runtime === 'runc')) {
  throw new Error('The requested site environment is unavailable')
}
const pc = await compute.create('draft', 'runc', { preset: site.preset })
await compute.ready(pc.name)
const task = await compute.run({
  computer: pc.name, tool: 'file.put', key: 'notes-01',
  input: { name: 'notes.txt', text: '第一版' }
}, { retries: 2, timeoutMs: 30000 })
if (task.state !== 'succeeded') throw new Error(task.issue ?? task.state)
await compute.computer(pc.name, 'sleep')
```

```python
import ssl
from shadowob_sdk import NinoidCompute

context = ssl.create_default_context(cafile=ca_path)
with NinoidCompute(origin, project_credential, context=context) as compute:
    catalog = compute.computer_options()
    site = next((opt for opt in catalog["items"] if opt["preset"] == "site"), None)
    if (catalog["paused"] or not catalog["remaining"] or site is None
            or not any(c["runtime"] == "runc" for c in site["choices"])):
        raise RuntimeError("The requested site environment is unavailable")
    computer = compute.create("draft-two", "runc", preset=site["preset"])
    compute.ready(computer["name"])
    task = compute.run("draft-two", "project.digest", key="digest-01", timeout=30)
    if task["state"] != "succeeded":
        raise RuntimeError(task.get("issue") or task["state"])
    compute.computer("draft-two", "sleep")
```

两种 SDK 均提供低层 `request` 访问全量操作。TypeScript 传 `{ op, ...fields }`，Python 传 `op` 和关键字参数。`run` 只在调用方显式设置重试次数且服务端给出正值 `retryAfterMs` 时重试。CLI 的 `task run --retries N` 与 SDK 使用同一策略。以服务端提示作为下限，每次指数延长到 8 秒附近并加抖动。若服务端下限更长，仍遵循下限。默认 0 次重试。连接中断后用同一签名查询或重放，禁止为同一未知写入立即生成新键。

### 预览与审核示例

下例用项目凭据在已就绪的电脑上提交一份预览，调用者传入本地读取的 `png` 字节和稳定的 `key`。`item.id` 交给审核者，另行核对并决定是否接收。不要自动批准 Agent 提交的内容。

```ts
const source = await compute.uploadAsset(pc.name, 'frame.png', png)
const render = await compute.run({
  computer: pc.name, key, tool: 'media.preview',
  input: { asset: source.name, sha256: source.sha256 },
})
if (render.state !== 'succeeded') throw new Error(render.issue ?? render.state)
const item = await compute.artifact((render.result as { artifact: number }).artifact)
const jpeg = await compute.downloadArtifact(item.id, item.sha256)
```

```python
with NinoidCompute(origin, project_credential, context=context) as compute:
    item = compute.artifact(artifact_id)
    jpeg = compute.download_artifact(item["id"], item["sha256"])
    if item["status"] == "pending" and reviewer_approved(item, jpeg):
        version = compute.review_artifact(item["id"], item["sha256"], "approve")
```

`reviewer_approved` 由应用实现，必须展示该清单和预览并取得独立决定。TypeScript 对应 `reviewArtifact(id, sha256, decision)`。两种 SDK 都提供 `artifacts` 分页、`removeArtifact` 或 `remove_artifact` 显式确认删除。

## 节点通道

节点以 `register` 首帧提交 `token, version=1, node, driver, runtimes, features, cpu, mem, slots`，可用能力取管理登记与本机能力的交集，返回 `epoch`。后续 `beat` 在同一条 WSS 上携带 `version, epoch, active, acks, reads`。控制面回传 `items`，包括 `id, gen, runtime, cpu, mem, state, cid`，必要时附 `job`。旧 epoch 失效，环境接管须核对实例与 Guest。这条 WSS 还多路传输 `link` 会话帧和带关联 ID 的应用请求与回包。节点根据代次、实例和激活状态打开独立通道。心跳不等待长连接结束，通道拥塞或关闭时释放对应资源。服务端在 3 秒无心跳后拒绝新任务。节点主动连接，不接收用户指定的命令、挂载或镜像。跨主机身份分发和强制隔离仍待后续验收。

## Bot 与应用托管

用户提交可运行代码。按程序入口选择 `bot`（消息和会话状态）或 `app`（静态内容或 HTTP），与是否使用 AI 无关。符合消息协议的个人助理（PA）可按 Bot 发布。运行环境不附带模型、个人账号、第三方密钥或通用出网能力。PA 已在其他平台运行时使用 Studio 的外部助理连接，无须调用计算发布接口。云电脑内的自启动服务随电脑启停，独立发布的服务有单独的生命周期。

独立的项目凭据可以直接部署服务，Agent 的单机委托、集群管理员和节点凭据没有这项内容权限。当前面向受信项目开发，应用默认私有。发布不继承交互电脑的工作区、环境变量、会话、凭据或存活状态。服务也占用租户与项目的电脑数、CPU 和内存。首次发布要预留一个实例，滚动更新需要额外的候选实例。资源不足、未通过健康检查或版本冲突时保留旧版。

| 操作 | 参数、状态与约束 |
| --- | --- |
| `bot.deploy`、`app.deploy` | `name, version, key, entry, files, runtime?, cpu?, mem?`。name 为最长 48 位的小写字母、数字、中划线，首尾字母或数字。version 为已知最新版本，首次为 0。files 是相对文件名到 UTF-8 文本的映射，含入口，最多 96 个，文件名和内容合计 96 KiB。默认 250 mCPU、128 MiB 和 systrap，受信专属节点可显式选 runc。返回版本、摘要、候选状态及是否重放 |
| `bot.publish`、`app.publish` | `name, version, key, computer, snapshotId, entry, include?, runtime?, cpu?, mem?`。按同项目电脑的不可变快照 ID 发布。只复制 `entry` 和 `include` 指定的路径，拒绝重复、缺失、非 UTF-8、越界、超限和本地 `files`。内容与资源上限同 deploy |
| `bot.list`、`app.list` | 可选 `after` 为上一页最后一个名称。每页最多 100 项，返回最新版本、`activeVersion` 和 `activeReady` |
| `bot.get`、`app.get` | `name`。`latest` 为最新尝试，`active` 为实际服务版本或 null。`ready` 表示当前活跃版本持有有效租约且通过近期探针。最新发布失败时仍可服务 |
| `bot.history`、`app.history` | `name`，最多 100 个版本，按版本倒序。`recoverable` 代表当前仍保留发布文件。仅通过切换的版本可作为回滚源 |
| `bot.logs`、`app.logs` | `name, version?`。最近采样的输出末尾约 4 KiB，Bot 标准输出为协议专用。带变量的应用隐藏进程输出。不要在程序中打印凭据 |
| `bot.rollback`、`app.rollback` | `name, version, target, key`。重新部署目标版本的内容与规格，产生新版本，通过探针才切换 |
| `bot.stop`、`app.stop` | `name, version, confirm`，确认字段须重复资源名称。下线全部活动与候选实例，保留版本记录，旧版次被拒绝 |
| `app.delete` | `name, version, confirm`，确认字段重复资源名称。须先下线。抹去文件、来源、环境配置和日志，保留计量标识及防重放记录。旧名称不能再发布，使用新名称建立新应用 |
| `bot.send` | `name, session, text, key`。会话、消息键沿用标识符规则。消息最长 8 KiB。每个 Bot 的键唯一，重复提交相同请求返回已有 ID，修改会话或内容返回冲突。切换时暂停接单 |
| `bot.receipt` | `name, key`。读取任务 ID、状态、所在版本、排队 `waitMs`、执行 `runMs` 和回复。一次业务回执只提交一次。`unknown` 需要核对外部效果 |
| `app.request` | `name, path?, method?, data?, contentType?`。默认 GET /。固定请求目标为应用内环回 8080，允许 GET、HEAD、POST、PUT、PATCH、DELETE。请求体为 Base64，解码后最多 96 KiB。接受 application/json、text/plain、application/octet-stream 和 application/x-www-form-urlencoded。返回应用状态码、版本、内容类型和 Base64 数据，解码后最多 512 KiB。网关不会透传账号凭据、Cookie 或任意目标地址 |

### 从云电脑发布

仅 `app.deploy`、`app.publish` 和 `app.rollback` 可附加 `environment` 字段，值为本次使用的完整变量映射。计算接口本身不从历史恢复密钥。账号层先应用增删补丁，再传入当前配置。控制器用独立的 `app.key` 加密，要求目标节点有入口所需的执行能力，带变量的应用还需要 `app-env`。服务下线后，清除计算层的密钥副本。

已停止的应用可运行 `ninoid-cloud -p demo app delete garden --version 3 --confirm garden`。先以项目身份查询真实的最新尝试序号。SDK 为 `deleteApp(name, version, confirm)` 和 `delete_app(name, version=version, confirm=name)`。已擦除服务的同版删除可重试，该名称上的延迟发布会被拒绝。

两条发布路径彼此独立。`deploy` 随请求上传显式文件，`publish` 在服务端复制已保存文件，浏览器无需下载整个工作区。不会从来源电脑继承环境变量，也不会带入未明确选择的文件。`origin` 记录使用的电脑名、快照名、快照 ID、修订、入口及按字节排序的路径。独立上传的版本为 null。回滚沿用原版本内容和来源。删除或重建同名快照后，旧 ID 的新请求得到 `404 not_found`，已提交请求使用原键和相同参数仍返回原回执。快照名可重用，服务版本号随每次发布或回滚递增。执行以下示例前，先交还控制权并保证对应文件已写入工作区。

```ts
const pin = await client.createSnapshot('edit', 'web-first')
const app = await client.publish('app', {
  name: 'garden', computer: 'edit', snapshotId: pin.id, entry: 'index.html',
  include: ['css/site.css'], key: 'release-1', version: 0, runtime: 'runc',
})
const state = await client.waitForRelease('app', app.name, app.version)
if (state.state === 'active') console.log(state.origin?.paths)
```

```python
pin = client.create_snapshot("edit", "bot-first")
result = client.publish("bot", "notes", computer="edit", snapshot_id=pin["id"],
                        entry="notes.py", key="bot-1", version=0, runtime="runc")
active = client.wait_for_release("bot", "notes", result["version"])
print(active["state"])
```

列举快照用 `snapshots(computer)`。操作已选对象时传入完整快照对象与确认名称。TypeScript 方法为 `restoreSnapshot` 和 `deleteSnapshot`，Python 为 `restore_snapshot` 和 `delete_snapshot`。恢复前必须先休眠或停机。

### 应用访问和 Bot 消息

网关一次最多接收 192 个应用请求，每个发布在途总量上限 128，实际转发并行上限 24，排队上限 650 ms。排队后重新验证凭据和目标代次。转发前限流返回 `429 overloaded` 并提供退避时间，网关不能确定上游是否执行时返回 `503` 类错误，写入方需按业务键查证。不要盲重试 POST。有效的应用响应由 `status` 表示，独立于控制请求的 HTTP 状态。`./cloud -p demo app serve site --port 0` 为本机创建独立回环地址，拒绝跨站访问，不在用户应用中注入项目凭据。

同一项目内，Bot 的键空间和会话状态按 Bot 名称划分。升级后状态保留。程序收到一行 `{"type":"hello","protocol":1}` 后回复一行 `{"type":"ready","protocol":1}`，随后每次接收 `type=message`、数值 `id`、`key`、`session`、`text` 和上一次提交的 `state` 对象，输出同一 `id`、非空 `reply` 字符串和下一份 `state` 对象。每行输出后立即刷新。回复与状态各最多 8 KiB，单行最多 32 KiB，进程不得把日志混入标准输出。平台核验代次后在同一事务写入状态和回执。进程内私有内存只有在返回 state 后才可恢复。

示例项目使用明确授权的专属节点。HTML 为内置 Rust 静态站点服务。动态入口支持镜像内的 Python 3 或 JavaScript 解释器，按镜像实际内容选择。HTTP 程序监听 127.0.0.1 的 PORT 环境变量，并对 GET / 返回 2xx 或 3xx。原始应用可执行代码只在本租户专属开发环境或通过验收的共享环境内运行。

```ts
const release = await client.deploy('app', {
  name: 'garden', version: 0, key: 'garden-1', runtime: 'runc',
  entry: 'index.html', files: { 'index.html': '<h1>Garden</h1>' },
})
const switched = await client.waitForRelease('app', release.name, release.version)
if (switched.state === 'active') {
  const res = await client.appRequest(release.name)
  console.log(res.status, res.version)
}
```

```python
turn = client.send_bot("reviewer", "scene", "Review take 4", key="review-4")
receipt = client.wait_for_bot("reviewer", turn["key"], timeout=60)
print(receipt["state"], receipt.get("reply"))
```

TS 还提供 `listHosted`、`releaseHistory`、`releaseLogs`、`rollback`、`stopHosted`、`sendBot` 和 `botReceipt`。Python 同步提供 `deploy`、`hosted`、`list_hosted`、`release_history`、`release_logs`、`rollback`、`stop_hosted` 和 `app_request`。等待终态使用 `waitForRelease / wait_for_release` 和 `waitForBot / wait_for_bot`，按原版本或消息键查询。调用方等待超时不会取消服务端工作。

## Studio 私有对话和 Agent 工具

在测试租户的电脑就绪后，项目管理员可签发短期授权。请在受信的主机上创建私有目录。以下示例中 `CLOUD` 指向同一版本的 `ninoid-cloud` 可执行文件。`OWNER` 是已有的客户端目录，`CLIENT` 是仅存放该授权的新目录。跨主机部署时由运维分别配置经过认证的隧道、证书和受保护的子授权。客户端仅连接回环地址并验证 TLS。不要复制项目或管理员凭据。

```sh
umask 077
mkdir -m 700 "$CLIENT"
"$CLOUD" --home "$OWNER" -p editor access issue workshop studio-read \
  --tools system.info,file.list,project.digest --ttl 3600 --save studio-read
cp "$OWNER/address" "$OWNER/cert.der" "$CLIENT/"
mv "$OWNER/studio-read.token" "$CLIENT/reader.token"
"$CLOUD" --home "$CLIENT" -p reader studio-link --directory "$LINKS" \
  --actor "$MEMBER" --project "$PROJECT" --bot "$BOT"
"$CLOUD" --home "$CLIENT" -p reader agent-config \
  --actor "$MEMBER" --project "$PROJECT" --bot "$BOT" > "$CLIENT/tools.json"
```

`MEMBER` 和 `PROJECT` 使用 Studio 的账号与项目 ID，`BOT` 为已注册的 Bot。`LINKS` 是创作服务独占的绝对目录，服务环境中配置 `NINOID_COMPUTE_LINKS`。`studio-link` 独占新建链接，轮换配置前应先撤销旧授权并移走该链接。它不会给外部工具授权。`agent-config` 只接受隔离目录内的短期只读子授权，输出包含私有路径和绑定摘要，仅供可信 Bot 宿主使用。对话和工具使用同一授权才共用绑定。宿主需独立保存和配置自己的私有目录，不信任项目内的脚本、链接和配置。

```sh
ninoid device bot-tools --connection "$CONNECTION" --input "$CLIENT/tools.json"
```

该命令替换所选 Bot 的本地工具清单。已有工具时先合并清单，并确认成员完全一致。支持外部工具的原生执行器重新公布配置后，在私有对话工具设置中显式启用 `ninoid_cloud`。上面只读示例允许模型从授权子集调用 `computer_tools`、`computer_project_files` 和 `computer_project_digest`。每次操作传入独立的 `operationId`，超时重试保留原值。工具读取仍须经过任务准入和计量。文件名视作不受信的内容。人工接管、额度不足、授权到期或撤销时会阻止新的执行。用项目凭据运行 `access revoke workshop studio-read` 可以立即撤销，旧进程无法继续调用。撤销后还应移除本地链接和工具设置。

### 明确共享输入和新建报告

另开一个私有目录，按所需权限签发独立授权。只读输入或只写报告可各自签发。不要把新的目录提供给 `studio-link`，也不要沿用旧的授权清单。`input.read` 会开放此电脑 `inputs/` 下所有符合条件的文件，放入之前先确认内容可以与模型共享。

```sh
umask 077
mkdir -m 700 "$REPORT_CLIENT"
"$CLOUD" --home "$OWNER" -p editor access issue workshop reports \
  --tools input.read,report.create --ttl 900 --save reports
cp "$OWNER/address" "$OWNER/cert.der" "$REPORT_CLIENT/"
mv "$OWNER/reports.token" "$REPORT_CLIENT/reports.token"
"$CLOUD" --home "$REPORT_CLIENT" -p reports agent-config --reports \
  --actor "$MEMBER" --project "$PROJECT" --bot "$BOT" > "$REPORT_CLIENT/tools.json"
```

用上文的注册命令导入审核过的新清单，重新选择对话工具。`computer_read_input` 接受 `{"operationId":"read-1","file":"sales.csv"}`。`computer_create_report` 接受 `{"operationId":"write-1","file":"daily.md","text":"# 日报"}`。MCP 只接收文件名，不接收目录、电脑 ID 或其他位置参数。文件名主干以英文字母或数字开头，后续可用字母、数字、短横线和下划线，主干至多 48 字符。输入扩展名为 `csv,txt,md,json`，输出只接受 `md`。单文件上限为 8192 个 UTF-8 字节，不含 NUL，报告不允许全空白。文件内容不能决定下一项授权。新建限制只约束这份授权，有更广权限的所有者仍可编辑文件。

### 短暂等待结果

`task.dispatch` 的 `observeMs` 为 0–1500 毫秒的整数。默认 0。它只影响首次响应，排队期限仍由 `waitMs` 控制。变更观察时间不改变幂等键，通知丢失、没有等待名额、过载或超时均可能拿到非终态。按原 ID 查询，不能凭未返回终态判断执行失败。命令行可用 `task dispatch sales file.list --key first --observe-ms 1000 --detach`。

```ts
const receipt = await client.dispatch({
  context: 'daily', key: 'sales-1', tool: 'input.read',
  input: { name: 'inputs/sales.csv' }, waitMs: 5000, observeMs: 1000,
})
```

```python
receipt = client.dispatch("daily", "report.create", key="report-1",
                          data={"name": "reports/daily.md", "text": "# 日报"},
                          wait_ms=5000, observe_ms=1000)
```

### Studio 命令边界

`POST /api/v1/studio/projects/{projectId}/native/conversation-compute` 使用 Studio 登录会话、同源写请求和项目编辑权。请求体包含 `bot`、可选的 `branch` 与 `request`。默认对话省略分支。下表列出 `request` 的完整字段，拒绝额外字段。

| action | 其他字段 | 结果 |
| --- | --- | --- |
| `list` | `tool` | `linked`、候选、当前绑定或推荐。无权限的电脑不返回 |
| `bind` | `tool, computer` | 保留电脑，返回绑定 ID，不运行工具 |
| `dispatch` | `tool, operationId`（UUID），可选 `computer` | 原子选机与派发。返回绑定和任务，等待中可查状态 |
| `status` | `id`（任务 ID） | 仅同身份和同对话可读取任务与裁剪后的结果 |
| `unbind` | `id`（当前绑定 ID） | 校验上下文和绑定后释放，不销毁电脑 |

`tool` 限 `system.info`、`file.list` 和 `project.digest`。Agent 的本地授权和 Studio 的登录会话独立校验。配置缺失时返回 `{"linked":false}`。网关不可用时原任务状态可能未知，不能换键重放。返回数据只包含必要的任务和机器信息，禁止缓存。

## Linux 开发机

在空的独占开发集群初始化时显式开启 `NINOID_TRUSTED_LOCAL_DISK=1`。已有节点只能由运营方离线配置 `service configure-node --disk-tenant TENANT`，需与注册的专属租户一致。仅用于互相信任的项目。普通本地卷没有独立硬配额。可在专属节点配置 `NINOID_DISK_POOL`，详见[开发盘配置](../../apps/cloud/compute/README.md#给每台电脑预留开发盘)。普通控制面不接受任何卷路径、脚本或 Docker 参数。

`computer.get` 和 `computer.list` 的 `homeUsage` 只为在线、读数有效的本地开发盘返回对象，其余为 `null`。`allocatedBytes`、`logicalBytes`、`files` 是去重后的文件扫描结果，`partial` 表示扫描不完整，`sampled` 为采样时间。只有启用硬配额时 `limitBytes` 才是整数。节点还可以返回项目配额统计 `usedBytes`、`usedInodes`、`limitInodes`，这些读数包含目录与元数据，不等于可见文件大小。按任一硬上限拒绝写入，实际错误可为 `EDQUOT` 或 `ENOSPC`。

管理接口 `node.list` 中 `diskCapacity` 为 `null` 或 `{slots, reserved, mib, inodes}`。`reserved` 包含休眠和等待清理的电脑。其余字段是可分配盘总数、每盘 MiB 和每盘 inode 上限。探针不占可分配名额。容量耗尽时隐藏该开发配置，并发创建可能收到 `429 disk_pool_full`。复用已有电脑或等管理员扩容，避免紧密重试。

`computer.options` 中出现 `development` 后可选择 `runtime=runc` 和 `preset=development`。该预设的 `storageMiB` 固定为 0，此字段只控制小容量检查点目录。`home` 可以是 `temporary`、`checkpoint`、`local` 或 `none`。`recoveries` 记录因实例丢失发起的自动重建次数。在线本地盘电脑的 `homeService` 提供 `state`、`starts` 和 `exit`。服务状态可为 `disabled`、`starting`、`running`、`backoff`、`failed` 或 `invalid`。离线或其他类型电脑返回 `null`。

```sh
./cloud -p demo computer options
./cloud -p demo computer create dev --preset development --runtime runc --wait
./cloud -p demo computer hold dev
./cloud -p demo terminal dev
# 在电脑终端中执行以下命令
cd "$HOME"
python3 -m venv --without-pip .venv
printf '%s\n' 'exec .venv/bin/python -m http.server 8000 --bind 127.0.0.1' > start.sh
ninoid-service install start.sh
ninoid-service show
# 停用时执行 ninoid-service disable
```

脚本需为非空 UTF-8 普通文件，最多 32 KiB。前台进程由 Guest 监督。示例仅在该电脑内部监听。`/workspace` 持久保存，`/tmp/work` 用于交还时与 Agent 交换项目文件。丢弃会话、项目快照和回滚不影响开发盘。确认删除电脑会同时删除开发盘。请在删除前另外备份需要保留的数据。

### 定时计划状态

在线开发盘电脑的 `computer.get` 可以返回 `homeService.schedule`。该对象包含 `total`、`enabled`、`failed`、`running`、`next` 和 `invalid`。`failed` 是最后一次执行失败、超时或中断的计划数。`next` 是下一次等待执行的 UTC 秒时间戳，无等待项时为 `null`。无法读取本地计划时返回 `invalid=true`。不支持时状态为空。项目接口只收到汇总数据。任务管理需要用户进入已授权的终端，详见[定时任务](../../apps/cloud/compute/README.md#在-linux-开发盘运行定时任务)。

```ts
const status = (await client.computer('dev')).homeService?.schedule
if (status?.next) console.log(new Date(status.next * 1000).toISOString())
```

```python
status = (client.computer("dev").get("homeService") or {}).get("schedule")
if status:
    print(status["enabled"], status["failed"])
```

## 从对话选择或申请 Linux 电脑

`computer.picker` 接受 `context` 和 `tool`。工具限定为 `system.info`、`file.list` 或 `project.digest`。返回当前绑定、至多 256 个可见目标和未绑定时的建议。`recommended` 可能为 `null`。`computer.plan` 和 `computer.approve` 仅向项目所有者开放。管理凭据和受限 Agent 均不能代替项目确认。

```sh
./cloud -p demo --json computer picker work file.list
./cloud -p demo --json computer plan work python
# 阅读返回的 action、computer、region、runtime、monthlyMicros 和 expires 后，只选一条
./cloud -p demo --json computer approve work "$PROPOSAL" --confirm "$COMPUTER"
./cloud -p demo --json computer approve work "$PROPOSAL" --confirm "$COMPUTER" --currency CNY --max-monthly-micros 8000000
./cloud -p demo --json computer approve work "$PROPOSAL" --confirm "$COMPUTER" --accept-unpriced
```

三行分别表示复用、接受单台每月估算不超过 8 元、明确接受未定价。必须使用与预览匹配的形态，不能自动降级为未定价。可选用途为 `documents`、`python`、`development`、`automation`、`desktop`、`media`、`website`、`bot`、`game`、`render`。`proposal` 是 32 位小写十六进制，最多有效 120 秒。确认前不占用容量。每项目同时保留 32 个待批计划，同一上下文的新预览替换原计划。

下面的 `review` 由宿主展示完整报价并采集用户确认。示例只允许复用或指定币种的封顶报价。未知价格停止，宿主必须另设明确入口才可允许。

```ts
const plan = await client.planComputer('work', 'python')
if (await review(plan)) {
  const approval = { context: plan.context, proposal: plan.proposal, confirm: plan.computer }
  if (plan.action === 'reuse') {
    await client.approveComputer(approval)
  } else if (plan.currency === 'CNY' && plan.monthlyMicros !== null && plan.monthlyMicros <= 8_000_000) {
    await client.approveComputer({ ...approval, currency: 'CNY', maxMonthlyMicros: 8_000_000 })
  }
}
const current = await client.picker('work', 'file.list')
```

```python
plan = client.plan_computer("work", "python")
if review(plan):
    if plan["action"] == "reuse":
        client.approve_computer("work", plan["proposal"], confirm=plan["computer"])
    elif plan["currency"] == "CNY" and plan["monthlyMicros"] is not None and plan["monthlyMicros"] <= 8_000_000:
        client.approve_computer("work", plan["proposal"], confirm=plan["computer"],
                                currency="CNY", max_monthly_micros=8_000_000)
current = client.picker("work", "file.list")
```

成功返回 `action, context, computer, binding, replayed`。已定价创建还返回项目范围的 `projectBudget` 快照。应答丢失时在 24 小时内原样重试，凭据和绑定必须仍然有效。遇到 `stale_offer`、`stale_target` 或超时失效须重新预览，再次获得同意。持有者可通过 `computer.unbind` 解除关联。申请和解绑均不执行任务，解绑不销毁电脑。待目标就绪，再显式发起 `task.dispatch`。月估算上限只约束单次批准，不限制多个电脑的合计账单。

## 独立应用域名与 Bot 回调

`endpoint.*` 通过现有计算 HTTPS 或 WSS 请求接口调用。单域名凭据由客户端随机生成，保存为 64 个小写十六进制字符，登记其 ASCII 文本的 SHA-256 十六进制摘要。服务端只存摘要。请使用专门的客户端实例和身份。证书、渠道签名密钥、入口令牌和项目令牌均须分别保管。入口是受信的渠道验签方。

| 操作 | 身份与请求 | 结果 |
|---|---|---|
| `endpoint.issue` | 项目持有者。`kind` 为 app 或 bot，指定活动服务 `name`、小写 ASCII 域名 `host`、摘要 `digest`、`ttl` 60–2592000 秒、可选 `allowWrite` | `ok, id, expires`。仅应用可允许写入。到期不晚于项目，每项目最多同时有效 64 项 |
| `endpoint.list` | 项目持有者 | `items` 列出有效授权的 id、服务、域名、写权限与截止时刻，不含密钥和摘要 |
| `endpoint.revoke` | 项目持有者指定 `id` | `ok, id`。可重试。服务停止时也撤销 |
| `endpoint.fetch` | 站点凭据。`host, name` 和 `app.request` 的可选 method、path、data、contentType | 与 `app.request` 相同。GET 和 HEAD 默认可用，允许写时增加 POST、PUT、PATCH、DELETE |
| `endpoint.event` | 渠道入口凭据。`host, name, key, session, text`，可选 `observeMs` 0–1500 | `id, key, state, reply` 和可选 `replayed`。未完成时用同一业务键和内容重试 |

```ts
// secret 存在受信入口的密钥存储中。owner 只需它的摘要。
const grant = await owner.issueEndpoint({
  kind: 'app', name: 'garden', host: 'site.example.test', digest: tokenDigest, ttl: 3600
})
const page = await siteClient.endpointFetch('site.example.test', 'garden', { path: '/' })
await owner.revokeEndpoint(grant.id)
```

```python
grant = owner.issue_endpoint("bot", "inbox", "bot.example.test", token_digest, ttl=3600)
event = channel_client.endpoint_event("bot.example.test", "inbox", "one", "你好",
                                      key="event-1", observe_ms=1250)
owner.revoke_endpoint(grant["id"])
```

**渠道的 HTTPS 协议**　使用入口监听器的 `POST /events`，`Content-Type: application/json`，明确 Content-Length，正文不超过 16 KiB。只接受 `key`、`session` 和 `text` 三个字段，前两者是 1–64 位标识符，消息为 1–8192 个 UTF-8 字节，不含 NUL。时间戳为十进制 Unix 秒，容差正负 90 秒。签名密钥按文件中 64 字符的 ASCII 文本使用，签名覆盖包含换行符的前缀和实际发送字节。下面代码只生成请求数据。

```python
import hashlib, hmac, json, time
domain = "bot.example.test"
raw = json.dumps({"key":"event-1","session":"one","text":"你好"},
                 separators=(",", ":"), ensure_ascii=False).encode()
ts = str(int(time.time()))
signed = f"ninoid.v1\n{domain}\n{ts}\n".encode() + raw
tag = hmac.new(signing_key.encode("ascii"), signed, hashlib.sha256).hexdigest()
headers = {"Content-Type":"application/json", "X-Ninoid-Timestamp":ts,
           "X-Ninoid-Signature":"v1="+tag}
```

200 表示处理成功，202 表示已接收但结果待定，返回 `key, state, reply`。重查时保持事件与业务键不变，时间戳过期后重新签名。401 为签名或时间无效。409 表示业务键冲突或已终止的未成功任务，`unknown` 需要核对业务结果。429 表示压力限制。502 表示上游通信不确定，应用写请求不能盲目重试。服务端不会把外部请求的认证头转交应用。当前没有通用用户登录转发、WebSocket 升级、分块请求或长流响应。
