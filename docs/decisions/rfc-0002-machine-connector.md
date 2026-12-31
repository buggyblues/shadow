# RFC 0002 · Ninoid 电脑、Bot 与应用托管

虾豆为 Ninoid 提供云端服务。用户通过 Desktop 或 `ninoid` 连接自己的电脑，也可以申请托管 Linux 环境。电脑提供执行位置。项目保管 Bot 身份、原始会话、任务和回执。应用有自己的版本、入口与授权。关闭桌面客户端不会撤销已确认的托管授权。

[云端职责](infrastructure-and-creative-runtime.md) · [账号与资源目录](../api/account-business.md) · [部署和恢复](../../apps/cloud/deployment.md) · [升级和回滚](../architecture/service-rollout.md)

## 资源和生命周期

| 对象 | 谁负责 | 操作和保留范围 |
| --- | --- | --- |
| 节点和运行时 | 虾豆调度器或自有设备的所有者 | 节点提供算力，运行时为一次执行提供隔离环境。维护、迁移或替换节点时先排空并核对代次 |
| 电脑 | 设备所有者及获授权的项目 | [电脑控制](../api/cloud-control.md)管理配置、启动、休眠和销毁。停机释放交互算力，保留工作区和独立托管的服务 |
| 工作区和开发盘 | 工作区所属账号及电脑所有者 | 同步文件、个人开发环境、个人登录和 Bot 检查点分开存放。工作区授权只开放约定的数据 |
| Bot | Ninoid 项目和注册人 | [托管接口](../api/harness-hostings.md)绑定已有项目身份、电脑、模型与执行器。升级同一执行器的镜像保留 Bot 身份。会话能否续接还取决于检查点和原生程序 |
| 应用 | 应用所有者 | [应用库](../api/independent-computer-apps.md)从获授权的源发布不可变版本。候选健康检查通过后切换，失败保留旧版。开发电脑关机后仍可回滚 |
| 作业和租约 | 任务服务与调度器 | 作业记录一次提交和结果。租约限定执行者、资源、代次和有效期。断线后先查原始请求、领取状态和回执，防止重复提交外部写入 |

用户从 [`GET /api/v1/business/resources`](../api/account-business.md) 读取有权访问的资源。目录只提供摘要。启动、读取文件、发布应用和管理 Bot 分别由所属服务鉴权。[目录与生命周期测试](../../apps/server/__tests__/resource-directory.integration.test.ts)核对跨账号隔离、项目可见性、过期租约和停机后的数据归属。

## 选机与接入

- 先查已有电脑和项目权限。需要新算力时，按用途、容量、网络、预算和区域生成报价。只有用户确认后才能申请。重试沿用同一个请求键。参见[选机与用户审批](../api/compute.md#从对话选择或申请-linux-电脑)。
- 自有设备使用 `ninoid device` 配对。`ninoid device executors` 检查本机安装，`ninoid device link --allow <列表>` 为本次连接指定允许的执行器。省略列表仅配对。电脑只上报通过设备策略和任务协议检查的驱动。账号登录、设备配对、文件、桌面、密钥的授权相互独立。
- 云电脑通过[控制面](../api/cloud-control.md)分配，交互连接使用[限时访问票据](../api/computer-access.md)。变更携带当前代次，收到冲突后重新读取。关闭连接、停止交互环境、撤销托管和销毁数据是独立操作。
- 账号侧使用 `/api/cloud` 路由。独立 [Rust Compute 服务](../api/compute.md)使用专门的计算项目授权。管理、节点、项目、Bot 和个人账号各自校验权限。Compute 的消息程序有独立协议，不能领取项目 Bot 的任务。

## 项目 Bot 和执行器

1. 项目成员在 Studio 选择有权限的电脑、已审核的运行档案和项目模型。创建时再次核对电脑所有者、项目写权限、档案版本、模型绑定和运行容量。环境、镜像、凭据、网络和单价由服务端控制。相同请求键返回同一 Bot。
2. Desktop、CLI 和托管 Worker 复用 `@ninoid/connector`。Ninoid 项目服务发放本轮领取权，连接器负责领取、续租、中断、恢复和结果回执。每个项目操作通过 `project_cli` 或 `ninoid` 使用本轮授权。缺少授权时拒绝执行。个人终端登录不能为 Bot 补权。
3. 在 Ninoid 仓库运行 `node tools/development/harness-runtimes.mjs --check <虾豆仓库>/apps/server/src/lib/harness-runtimes.json` 核对[执行器清单](../../apps/server/src/lib/harness-runtimes.json)。清单只声明版本和协议。另行核验真实驱动、镜像摘要、项目授权、模型来源、凭据和租约。缺少任务实现时禁止发放电脑的 Bot 邀请。托管镜像还必须具备受管传输和会话实现。
4. Worker 只收到短期授权。每轮模型代理核对调用路径、模型、任务、领取凭证和代次，结束时关闭中继。暂停停止新领取，撤权使旧授权失效。升级或回滚前先排空，不能把已撤销的凭据从旧检查点恢复。
5. 云端按[托管权限和模型代理约定](../../apps/cloud/deployment.md#studio-服务入口与-bot-托管)管理项目模型。个人订阅代理仅用于本人授权的[自有 Linux 部署](../../apps/cloud/deployment.md#自有-linux-电脑的个人-codex-套餐)。浏览器、CLI、API 密钥和个人订阅分别授权。真实服务商权限与模型可用性须按部署核实。

账户资源目录可以展示同一台电脑上的多个 Bot。每个 Bot 的检查点、模型授权、会话可见范围和运行凭证各自隔离。项目外成员不能管理托管或中断消息。参见[同机多 Bot 测试](../../apps/server/__tests__/studio-computer-control.integration.test.ts)和[调度测试](../../apps/server/__tests__/harness-studio-scheduler.integration.test.ts)。

## 开发环境和访问权限

- [个人开发盘](../../apps/cloud/drive/README.md)挂载到 `/projects`，`/scratch` 指向同一目录。保留仓库、未提交修改和安装在盘中的工具链。重启后进程需要重新启动。系统包、任意 Home 文件、内存和未落盘的数据没有恢复保证。
- `/work` 用于同步文件、版本和交付。发布或生成项目快照只处理对应授权范围。个人盘不会随交付打包。已绑定开发盘的电脑只允许 Bot 在隔离的项目环境执行，禁止额外授予电脑工作区或桌面。
- [保留登录](../api/computer-access.md#开发盘与登录)默认关闭，需所有者明确同意。仅恢复允许保存且仍然有效的状态。清除登录副本后，用户写进仓库或脚本的令牌仍要单独处理。
- [受控公网 HTTPS](../api/computer-access.md#受控公网-https)按电脑、所有者与租约放行。外部访问、项目文件、浏览器操作和交互控制分别检查。交互预览使用短期授权。需要持久地址时从应用库发布。

## 计量与恢复

[托管的计算与模型用量](../api/harness-hostings.md)按租约和模型回执核对。未知模型结果保留预算并先对账。原生 Bot 的隔离计量账本不扣账号余额。商城、租赁、会员、支付和钱包使用[各自的订单、履约和记账规则](../architecture/service-rollout.md)。

独立 Compute 的 `usage` 按同一时段的预留 CPU 分摊节点成本。汇总时使用 `allocatedCost`，避免把重叠的筛选结果重复相加。单价估算和[月预算](../../apps/cloud/compute/README.md#设置月预算)用于容量决策。账单需要经确认的价格与履约记录。

恢复前停止旧写入者，核对授权、租约代次和最新持久化版本。对应用执行真实请求，对 Bot 检查首条任务回执，对开发盘核对重新挂载后的内容。分别参考[开发盘备份与恢复](../../apps/cloud/drive/README.md#备份恢复与退役)、[Compute 恢复](../../apps/cloud/compute/README.md#备份与新集群恢复)和[托管检查点](../api/harness-hostings.md#rustfs-增量回写与检查点)。

## 上线验收

- 在同一套隔离数据上验证账号登录、项目权限、部署身份、创建幂等、撤权和停止。先验证 [数据库迁移](../../apps/cloud/testing/README.md)和 [HTTP 契约](../api/business-verification.md)，再测试发布、回退和失联恢复。
- 在目标操作系统核对实际发布的连接器、Harness、执行器、Worker 镜像和 SDK 组合。测试目录不能作为发布制品。验证当前安装、升级、回滚、凭据轮换、租约失效、模型未知结果和权限收回。
- 在共享环境单独验证资源限额、租户隔离、出口策略、域名与证书、控制库接管和旧节点隔离。确认已提交数据和幂等回执能跨主机恢复。单机复测不能证明跨故障域可用性。
- Linux 控制 API 和受托应用的研发目标分别为滚动 30 天可用率 99.99%，单台主机失效至首次正确业务读写不超过 60 秒。尚无生产验收结论。[计算样本与复算](../../apps/cloud/compute/evidence/README.md)记录各测试的适用范围。

### Linux 单机候选验收

2026-12-28，在普通 Linux x64 云主机上顺序运行五个隔离 Worker。容器上限为 1 核、1,090 MiB，采用只读根目录与非特权用户，关闭公网出站。隔离的项目服务和凭据代理通过私有通道连接。身份和上游模型响应使用测试数据，项目授权、受管租约、模型授权、消息、原生程序和工具调用均实际执行。

| 执行器 | 受管模型请求 | 已完成私信 | 取消 | 撤权后续租 | 计量回执 |
| --- | --- | ---: | --- | --- | ---: |
| OpenCode 2.6.7 | `/v1/responses` | 2 | 成功 | 拒绝 | 3 |
| Codex 0.180.0 | `/v1/responses` | 2 | 成功 | 拒绝 | 3 |
| Claude Code 2.1.358 | `/v1/messages?beta=true` | 2 | 成功 | 拒绝 | 3 |
| DeepSeek Harness 0.3.0-rc.4 | `/v1/messages` | 2 | 成功 | 拒绝 | 3 |
| Antigravity 1.6.1 | `/v1beta/models/{model}:streamGenerateContent?alt=sse` | 2 | 成功 | 拒绝 | 3 |

每组从项目授权创建 Bot 开始。重复创建返回同一 Bot，重发同一消息返回同一轮次。`project_cli whoami` 返回当前 Bot 和项目。第三轮领取后由本人取消。项目外身份无法创建托管或中断对话。撤权后旧凭据失效，Worker 停止。15 条计量回执来自测试账本，没有付费推理。

验证使用同版本的编译候选，未替换正式制品。测试监督进程驱动调度和续租，尚未验证生产集群故障切换、真实厂商登录或完整的云端项目任务调度。
