# Ninoid 云端服务部署

[虾豆是 Ninoid 的云端服务](../../docs/decisions/infrastructure-and-creative-runtime.md)。本手册描述账号服务、创作服务和网关的当前部署。创作服务、Hub、Studio 和 Worker 镜像目前仍由 Ninoid 仓库构建。

[完整服务部署](../../docs/deployment/production-cd.zh-CN.md)还包含 Web 和管理后台。账号服务通过[第一方业务接口](../../docs/api/account-business.md)提供 IM、好友、商城、会员和后台管理能力。部署时按[服务验收说明](../../docs/api/business-verification.md)复核。下表仅列出当前网关分流。接入其他功能时需核对路由、凭据、服务端权限与实时事件。

```text
Ninoid 统一入口
  /studio/*             Studio 静态发行物
  Hub 的 /*              社区、项目、云端页面、登录与政策
  /community/*          Studio 与桌面端使用的同源入口
  /api/auth/*           虾豆账号服务 ─── users / user_sessions
  /api/v1/me 等         虾豆资料和设备 ─ account_profiles / account_browser_sessions
  /api/v1/business/*     第一方业务与管理操作
  /api/v1/webhooks/stripe  支付回调原文与签名验证
  /api/v1/project-services/*   项目、频道、讨论和私人电脑关联
  /api/v1/notification-center  统一通知中心与已读状态
  /api/cloud/*          虾豆计算与存储服务
  /socket.io/*          项目消息事件、通知与会话撤销
  /api/v1/*             创作、协作、项目、目录、发布、社区
```

[容器网关](deploy/Caddyfile)按主机和路径区分两个后端进程。[单站配置](Caddyfile)适用于同源开发。[第一方接口](../../docs/api/platform-services.md)列出 SDK、项目成员资格和访问边界。两个进程使用同一 PostgreSQL 数据库和命名空间。账号服务提供只读投影，创作服务提供 `studio_service_access_v1` 项目授权视图。私有创作媒体与工作区使用不同的 RustFS 桶。项目成员身份不会授予他人私人电脑的读写权限。

## Studio 服务入口与 Bot 托管

Studio 的命令面板和已安装的第一方插件共用宿主路由。社区 `ninoid.community` 与云电脑 `ninoid.computer` 打开工作区，消息 `ninoid.messages` 打开项目频道。通知中心由宿主铃铛打开，通知中的频道和消息标识交给同一个消息插件。插件可用性以当前项目实际安装的发行物为准。桌面本地项目打开云服务时保留原画布。

Hub 在 `/studio/hub` 提供嵌入文档。宿主校验来源、窗口、当前项目与插件权限，双方仅传递约定的视图、定位、主题和失效信号。账号会话和资源授权仍由服务端检查。Socket.IO 连接由宿主管理。

### 让项目 Bot 使用私人云电脑

1. 在本地隔离栈内按该版本的[迁移清单](../server/src/db/migrations/meta/_journal.json)完整升级账号库（含 [0153](../server/src/db/migrations/0153_workload_contract.sql) 与 [0154](../server/src/db/migrations/0154_native_profiles.sql) 多驱动工作负载契约），使用同一数据库和命名空间运行创作服务。为测试账号开通 `SHADOW_SANDBOX_USERS`、`SHADOW_SANDBOX_CODE_USERS`、`SHADOW_HARNESS_USERS`，准备 RustFS 和一台有持久化工作区的云电脑（如需为 Bot 授权工作站文件或远程桌面，另须开通交互云电脑运行时与 `SHADOW_ACCESS_USERS`）。
2. 导入发布方审核过的 Worker 镜像，按交付清单核验镜像 ID、架构、Harness 和 SDK 版本。
3. 账号服务和协调器共享 `SHADOW_HARNESS_RELEASES` 中经过核验的发行记录。协调器以 `SHADOW_AGENT_RELEASE` 指定默认执行器。另用逗号分隔的 `SHADOW_NATIVE_DRIVERS` 发布其他执行器，每种一个默认版本。仅允许现有 Bot 升级或回滚的镜像放入 `SHADOW_NATIVE_ROLLOUTS`。同节点共享一个模型和有限的槽位。每个镜像都须通过本地协议、版本、网络与摘要检查。
4. 配置 `SHADOW_AGENT_NETWORK` 为专用内网，`SHADOW_AGENT_ORIGIN` 为仅限 Worker 的 HTTPS 源，`SHADOW_AGENT_MODEL_BASE_URL` 为内部模型源加 `/v1`，`SHADOW_AGENT_MODEL` 为模型名。配置下节的签名、单价和会话密钥。用户在 Ninoid 模型设置中配置授权。禁止将用户的 API Key 写入 Worker 的镜像、绑定、环境变量或共享盘。
5. 运行 [托管协调器](../../apps/server/scripts/harness-supervisor.ts)。用有编辑权限的账号在云项目的 Bot 向导选择云电脑，核对环境和模型后授权。无合格宿主或设备时，原有桌面连接流程仍可使用。

```sh
docker pull "$WORKER_IMAGE_BY_DIGEST"
docker image inspect --format '{{.Id}}' "$WORKER_IMAGE_BY_DIGEST"
```

每台云电脑可同时托管多个 Studio Bot。每个 Bot 拥有独立的绑定、执行租约与授权范围（`computerAccess`：`isolated`、`workspace` 或 `desktop`），可在 `GET /api/cloud/computers` 的 `studioBots` 中按 `projectId` 与 `botId` 分别查看就绪状态。Bot 身份、权限、会话、消息、轮次和取消都由 `ninoid.agents` 维护；虾豆保存执行授权、资源绑定、发布记录与计量，按租约轮换凭证。创建向导默认选择 `isolated` 隔离会话目录；仅当工作站可用且电脑所有者明确授权后，才可选择 `workspace`（读写 `/work`）或 `desktop`（共享工作区与 `:1` 远程桌面及浏览器，人工与多 Bot 桌面输入互斥），且仅限电脑所有者本人在与该 Bot 的私聊中生效。已连接的桌面 Bot 保持原状。成员失去项目写权限或注册失效时拒绝运行时调用，协调器撤回对应 Bot 的授权并排空其租约，不影响同机其他正常 Bot；所有绑定均已撤权并停机后才允许销毁电脑或改作旧版单槽托管。保留撤权记录以拒绝旧请求的重放。

### 原生 Bot 的私有模型网关

OpenCode 和 Codex 使用 `openai/<model>` 档案。用户从 Ninoid 的个人或团队连接给项目授予单模型 `model.text.fast` 权限，创建 Bot 时确认具体连接。官方上游限于 `https://api.deepseek.com/v1` 和 `https://api.openai.com/v1`，由网关核对提供方、协议和完整端点。执行器无权指定其他地址。Codex 需要 Responses。每组模型上线前须实测工具调用、终态用量与真实计费。`native-lab` 只能连接隔离的合成服务，该构建不得进入发行包。

1. 先由创作服务注册项目与 Bot 相关模块。核对同一命名空间存在 `studio_service_access_v1`、`application_subjects_v1`、`application_private_claims_v1`、`application_model_claims_v1` 和 `application.native-model.v1` 的 `application_native_offers_v1`、`application_native_access_v1`、`application_native_material_v1`。项目消息需要实时模型授权和认领。电脑工具仍要求私聊。签名模式下缺失模型授权投影或有效价格时，协调器不向创建向导发布可选执行器。
2. 单独创建 PostgreSQL 登录角色，只允许 Unix 套接字或显式回环 IP。远程数据库在同机使用有双向认证的加密隧道。只授予数据库连接、目标 schema 的 USAGE 和下列函数的 EXECUTE。不要给网关授予 schema CREATE、表写权限、迁移权限或集群管理权限。安装 schema 必须由受信任角色管理。
3. 分开生成租约签名、账号凭据加密、Bot 会话和私人桌面四类密钥。`SHADOW_NATIVE_MODEL_SIGNING_KEY` 是 32 字节的 64 位小写十六进制编码，网关用 `--signing-key` 读取相同内容。`--vault-key` 读取与 Ninoid ProviderVault 匹配的 64 位十六进制密钥。仅受信账号服务和模型网关具备凭据解密能力。协调器的 `SHADOW_SESSION_KEY_FILE` 是独立 32 字节二进制主密钥。不得写入仓库、命令参数或日志。
4. 网关通过专用 `DATABASE_URL` 启动。套接字目录由网关独占，权限 0700。密钥文件由当前服务账号持有，权限 0600，无链接。网关会拒绝可直接读取敏感表或具有管理权限的数据库角色。数据库断开后进程退出，交由宿主管理器重新启动。禁用 core dump、请求体日志及代理上的自动重试。

```sql
-- 在目标 schema 由管理员执行。native_meter 是专用服务账号。
GRANT EXECUTE ON FUNCTION
  native_claim_v1(text,text,text,text,integer),
  native_reserve_v1(text,text,text,text,integer,text),
  native_finish_v1(text,text,integer,integer,text,text),
  native_connection_v1(text,text,text,text,integer,text)
TO native_meter;

-- 隔离实验的计量参数，仅供复验。每个模型最多一条 active 价格。
INSERT INTO cloud_native_prices
(model, slot_micros_hour, input_micros, output_micros, max_tokens, model_budget_micros)
VALUES ('openai/deepseek-flash', 3600000, 2, 5, 8192, 2000000);
```

```sh
ninoid-native --socket /run/ninoid-model/model.sock \
  --signing-key /run/secrets/lease-signing --vault-key /run/secrets/provider-vault \
  --parallel 32 --per-principal 8 --admission-ms 250 \
  --max-output 192 --inference-timeout-secs 240
```

在独立的 Worker 内网 TLS 站点上仅允许下面的路由。代理以同一主机的受控进程身份访问私有套接字。容器内挂载套接字目录时应只读。部署时将证书、源站、创作服务地址和挂载路径换成当前内网值。拒绝通过此入口访问账号、运维、文件系统和任意外部地址。外部浏览器入口不能转发模型路径。

```caddyfile
route {
  @runtime {
    method GET POST
    path_regexp runtime ^/api/v1/studio/projects/[A-Za-z0-9_-]+/(bot-runtime/.+|bots/dispatch/events)$
    header Authorization "Bearer *"
  }
  reverse_proxy @runtime creative:4010 {
    header_up Host {$API_HOST}
    header_up -Cookie
    header_up -Origin
  }
  @inference {
    method POST
    path /v1/chat/completions /v1/responses
  }
  reverse_proxy @inference unix//run/ninoid-model/model.sock {
    header_up -Cookie
  }
  respond 403
}
```

**验收顺序**　无凭证访问模型端点应返回 403。用独立编辑者在 Ninoid 创建 Bot，核对执行器、项目、访问范围和模型。发一条项目消息及一条私聊，退出全部客户端，再从同一会话读取结果。进入云电脑 Bots 页核对用量、排空、发布与回滚。推理时撤去项目成员，验证不再续租、无新槽位、私聊隔离和费用冻结。请求中断时保留预留，禁止把缺失的用量回执当成成功或自动补扣。见[管理接口](../../docs/api/harness-hostings.md)与[实测](compute/evidence/native-authorization.json)。

### 自有 Linux 电脑的个人 Codex 套餐

只在本人控制的单用户环境单独构建。公共托管和团队项目不配置。部署前核对[官方接入范围](https://developers.openai.com/siwc/token-sharing-open-source)和[自有虚拟机要求](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms)。当前只对隔离的签名身份服务和模型响应做过联调。

1. 应用账号库迁移 0168 和 Ninoid 的 `native-personal-plan` 迁移。由数据库管理员配置专用登录角色。下面的 psql 参数指定本人账号、个人项目和不带供应商前缀的模型名。该角色不得拥有建表、跨角色或业务表读写权限。生产密钥通过独立凭据管理器提供。

```sql
CREATE ROLE npa_plan LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO npa_plan;
GRANT EXECUTE ON FUNCTION public.application_personal_plan_v1() TO npa_plan;
GRANT EXECUTE ON FUNCTION public.application_personal_session_v1(text,text,text,text,text,bigint) TO npa_plan;
INSERT INTO public.studio_personal_plan_brokers(broker,owner_id,project_id,model,label)
VALUES ('npa_plan', :'owner', :'project', :'model', '我的 ChatGPT');
```

2. 在 `apps/cloud/compute` 编译。代理和私有网关由同一专用系统用户运行，使用不同数据库登录。代理的 `DATABASE_URL` 只指向本地套接字或已认证隧道。会话目录和套接字父目录为 0700。独立的 32 字节密钥在会话目录外，权限 0600。禁止挂载到 Worker 或工作区。使用本人浏览器交互授权。远程节点可经 SSH 本地转发回环端口。禁记授权链接、回调和凭据。

```sh
cargo build --locked --release --features personal-plan --bin ninoid-plan --bin ninoid-native
personal_plan() {
  target/release/ninoid-plan --directory /var/lib/ninoid/personal --key-file /run/secrets/personal-session "$@"
}
personal_plan status
personal_plan login --project "$PROJECT" --model "$MODEL" --port 1455
personal_plan serve --socket /run/ninoid-personal/plan.sock
```

3. 给原 `ninoid-native` 增加 `--personal-plan-socket /run/ninoid-personal/plan.sock`。在 Ninoid 选中自有电脑、Codex 和个人连接，再授权 Bot。禁止复用桌面登录文件。个人构建禁用 `native-lab`。常规安装包包括 `ninoid-home-key`，不包括 `ninoid-plan`。
4. 暂停后先查[套餐用量](https://chatgpt.com/settings/usage)。停止 `serve` 释放单写锁，在同一环境执行 `personal_plan status`、`personal_plan resume --project "$PROJECT" --model "$MODEL"` 或 `personal_plan logout`。刷新结果不确定时重新交互登录。恢复服务后用户需另行启动 Bot。注销分别核对本地清除、项目撤权和上游撤销，未确认时检查服务商已连接应用。

### Linux 个人开发盘

交互电脑需要保留仓库和依赖时，先按[合并升级](../../docs/architecture/service-rollout.md#云电脑与账号库合并升级)更新账号服务、接入网关和数据库。开发盘与配额使用 0187、0191，原生运行时使用 0209。按[个人开发盘手册](drive/README.md)部署节点上的 Rust 挂载进程、专用镜像、磁盘密钥、持久目录、备份和预算。配置账号分配计划后，新建电脑会预留开发盘，旧电脑须停机后单独开通。`/projects` 保存项目和用户级依赖，`/work` 供文件交换，`/tmp` 仍是临时目录。挂载失败必须拒绝启动，禁止退回空盘。开通开发盘不授予出网或保存登录的权利。

### 保留个人登录

在接入服务私有的 `SHADOW_PRIVATE_HOME_KEY_FILE` 配置 32 字节随机二进制密钥，权限 0600。账号服务只根据此配置项判断功能是否开放，无需挂载密钥。不同节点恢复同一个人桌面时必须能从可信的密钥管理系统取得相应密钥。先独立备份并演练恢复。替换密钥前须停机并完成下述轮换，直接替换会导致旧副本无法解密。新接入服务与含 `close-save` 的桌面镜像同步部署。

仅本人在关机后主动开启。开通开发盘前已授权的电脑保持原保存范围，需再次确认才保存扩展的 Git、npm 等记录。只有符合允许规则的凭据文件和注册表认证行会被收集，详情见[登录清单](images/computer-access/home.py)。确认开启时撤销已有 Bot 的桌面和工作区权限，保留项目内工作。关闭并清除登录副本后，旧权限不会自动恢复。服务每约 30 秒尝试保存一次，正常停止、重启时请求 Chromium 正常关闭再做最终保存。意外故障仅能恢复已提交且仍有效的状态。丢失密钥、认证失败或文件超限时不得以空白内容覆盖。旧格式未绑定检查点，升级前需安排用户重新登录。

**轮换私人登录密钥**　先验证独立备份和可恢复性，使用新生成的 32 字节二进制备用密钥，文件属主为运行账号，权限 0600，禁止符号或硬链接。每套数据库使用独立的一组密钥，接入服务首次打开个人档案时登记当前标识。数据库只保存不可用于解密的标识。接入服务须能在 `cloud_private_home_policy` 上 INSERT、SELECT 并持共享行锁。仅有旧开发格式的档案需在旧密钥下启动并成功保存一次，确认已升级到 NPH3。先在隔离环境演练。

1. 关闭所有开启保留登录的桌面，确认无活动租约，暂停相关调度并停止接入服务。准备临时专用 PostgreSQL 角色，授予 public schema 的 USAGE 和 `private_home_headers_v1(text)`、`private_home_rewrap_v1(text,text,jsonb)` 的 EXECUTE，禁止直接读写档案、策略、桌面和电脑表。该角色可改变整个集群的密钥绑定，须单独授权并审计。
2. 从受管的短期凭据向进程提供 `DATABASE_URL`，只允许 Unix 套接字或已认证隧道的回环地址。关闭命令追踪和日志中的连接串。确认当前与新密钥已分别保管。

```sh
ninoid-home-key --from-key /run/secrets/home-current --to-key /run/secrets/home-next
ninoid-home-key --from-key /run/secrets/home-current --to-key /run/secrets/home-next --apply
```

3. 第一条命令在事务中验证、重封装、回读后回滚。核对数量，再执行第二条。工具仅处理数据密钥和密文摘要。失败时停止切换。若提交结果未知，用两份密钥分别作为当前密钥演练，确认实际生效的密钥。严禁直接清空策略表或重建空档案。
4. 更新所有接入节点的密钥挂载，重新启动并验证登录与退出。需要回退时先停机，再交换两个文件的角色执行反向轮换。撤销临时角色权限。按保留策略保护旧备份与对应密钥。轮换不足以消除已泄露的登录材料，失陷时需另行撤销供应商会话。该工具单事务处理所有档案，大规模部署前须验证维护窗口和数据库开销。

保存范围见 [home.py](images/computer-access/home.py)。不保存 SSH 私钥、浏览器密码库、扩展、环境文件和可执行脚本。即使启用私有模式，用户在同一桌面主动运行的程序仍可访问该用户的数据。敏感站点退出后应在服务方撤销会话，关机并清除云端副本，随后按备份保留策略清理历史数据。

### 本地验收入口

在专用测试数据库、对象存储及隔离浏览器环境中运行 [Studio 服务](../../apps/web/e2e/07_studio_services.spec.ts)、[Desktop](../../apps/web/e2e/08_desktop_services.spec.ts) 和 [原生 Bot](../../apps/web/e2e/09_native_hosting.spec.ts)。最后一项使用 `SHADOW_TEST_BROWSER=1`、`SHADOW_TEST_INTERACTIVE=1`、`SHADOW_TEST_BOT=1`、`NINOID_LOCAL_ACCESS_IMAGE` 和 `NINOID_LOCAL_AGENT_IMAGE`。同时指定本地组装目录 `SHADOW_TEST_CREATIVE`、`SHADOW_STUDIO_DIST`、`SHADOW_COMMUNITY_DIST` 和 `SHADOW_TEST_CADDY`。默认使用真实 OpenCode 与本地模型响应。可选的 `SHADOW_TEST_OPENAI_SOCKET` 只能指向操作者提供的受限本地测试套接字，仅转发固定算术题。测试不需要在浏览器项目、Worker、构建产物或仓库保存供应商密钥。

## 可重现构建

可选的外部应用配对需要在同一站点部署 `apps/web` 的 `/app/computers` 审批页和 `/api/cloud/applications`。仅部署创作网关不会提供该审批页面。上线前确认 `application_notifications_v1` 可读，使用已撤权账号检查列表、计数和已读操作。

升级时先由数据库服务角色执行目标发行版的全部账号迁移（包括 0153、0154 契约、0155 加密主目录表、0158 原生托管租约与计量，以及该版本后续迁移），再部署创作运行时，确认 `application_projects_v1`、`application_spaces_v1`、`application_pages_v1` 和 `application_placements_v1` 可读。已启用托管的租户还需核对 `application_subjects_v1`、`application_private_claims_v1` 和 `application_model_claims_v1`，最后切换账号服务和调度器。独立数据库角色需显式授权调用 `workload_*_v1` 及 `workload_targets_v2`，函数以调用者权限执行。授权缺失时禁止切流。回退先恢复旧消费者，保留新增投影和原始绑定。

从仓库根目录打包账号服务和网关。部署主机按发布方签名清单拉取创作镜像，区分仓库摘要与 Docker 本地配置 ID；两者均须匹配清单。`RELEASE` 指向仓库外的新目录。

```sh
docker pull "$CREATIVE_IMAGE_BY_DIGEST"
test "$(docker image inspect --format '{{.Id}}' "$CREATIVE_IMAGE_BY_DIGEST")" = "$CREATIVE_IMAGE_ID"
```

- 在候选目录进行验证。更新固定版本时重新比对协议、插件摘要和数据库迁移。保留当前可回滚的整套目录，不用覆盖式构建替换在线版本。

## 容器化部署

[数据库与 RustFS 备份、恢复演练和告警](ops/README.md)由部署用户运行。首次上线和切换前检查最新加密副本、恢复回执和监控状态。

| 入口 | 职责 |
| --- | --- |
| [api.ninoid.com](https://api.ninoid.com/) | 桌面正式包的默认服务源、账号签发、Google 和 GitHub 回调 |
| [hub.ninoid.com](https://hub.ninoid.com/) | 社区首页、登录、项目、插件与模板。公开页面使用根路径 |
| [studio.ninoid.com](https://studio.ninoid.com/) | 浏览器端 Studio 和同源账号、项目、协作接口 |
| 旧 community 子域名 | 仅为 GET 和 HEAD 返回 308，保留查询参数，去掉旧页面前缀。写请求返回 405 |

[Compose](deploy/compose.yaml) 启动 Caddy、账号服务、创作服务、PostgreSQL 与 RustFS。只有网关绑定宿主机端口。数据库、对象存储和持久证书放在独立卷。生产使用固定摘要的基础镜像。应用内的公开资料、项目消息和计算接口使用同一个可撤销设备会话。此基础栈不挂载宿主 Docker socket，不会自动启用有执行权限的计算 Worker。

在仓库根目录执行。对照 [构建脚本](deploy/package-release.sh) 生成独立上下文。构建目录仅用于发行，不应含用户目录、工作区、密钥、数据库或旧版平台仓库。

```sh
sh apps/cloud/deploy/package-release.sh "$CREATIVE_IMAGE_ID" "$RELEASE"
cd "$RELEASE"
sh init-env.sh local
sh build-release.sh local
docker compose -p ninoid-test up -d --wait
docker compose -p ninoid-test cp gateway:/data/caddy/pki/authorities/local/root.crt ./local-ca.pem
```

本地端口为 18080 和 18443。测试使用 `*.ninoid.test` 和本地 CA。请保持测试域名和专用数据库隔离，在仓库根目录运行 `NINOID_LOCAL_CA="$RELEASE/local-ca.pem" node apps/cloud/testing/deployment.mjs`。该脚本会在本地创建临时账号和项目。正式环境只运行只读的 `node apps/cloud/testing/public-origins.mjs`。测试需要可用的 Playwright Chromium，支持通过 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 选择可执行文件。

### 仅开通工作区

在部署目录的受限 `.env` 中设置 `SHADOW_WORKSPACE_USERS` 为需要存储的账号 UUID，多个账号用逗号分开。默认配额 `SHADOW_WORKSPACE_QUOTA_BYTES=1073741824`。生产基础栈使用专用桶 `ninoid-workspaces`，账号服务在启动时检查并初始化桶。只需存储时，所有执行、托管、交互及应用授权均留空。已有 `SHADOW_SANDBOX_USERS` 的账号保留工作区权限，撤销存储时检查两份名单。

部署时按当前 Compose 的账号服务名重新加载配置。用已授权的第一方会话读取 `GET /api/cloud/sandbox-workspaces/quota/usage` 应返回用量，其他未获授权账号应返回 403。只授予存储时，云电脑和托管列表也应返回 403。完整权限矩阵见[云端接口](../../docs/api/platform-services.md#工作区和计算权限)。

计算服务单独部署。裸授权只能决定是否允许请求，无法代替 Worker、调度租约和资源。应用发布需要独立域名和应用宿主。交互网关的 `SHADOW_ACCESS_ROUTES` 是以 Docker daemon ID 为键的 JSON 对象，经 Compose 环境透传。所有变更前先用 `docker compose config --quiet` 检查清单，避免把包含凭据的完整配置输出到日志。

### 正式切换与恢复

1. 为所有启用的域名配置解析及网关 80/443 入口。在独立目标目录保留 `activate.sh`、`update-provider.sh`、`releases/`。发布包只传输 accounts、creative-image.id、gateway、compose.yaml、init-env.sh 和 build-release.sh，先校验 SHA-256，再解到新的 `releases/release-<摘要前十二位>/`。
2. 在该发行目录执行 `sh build-release.sh "$TAG"`。在部署根目录执行 `sh activate.sh "$TAG"`。首次上线需预先准备固定摘要的 PostgreSQL 和 RustFS 镜像。激活脚本首次生成受限的 `.env`、`oauth.env`，后续保留原值。激活失败时尝试恢复上一套容器。上线前单独备份数据库和对象存储，镜像回退不会撤销数据库迁移。
3. 分别配置 Google 和 GitHub 的 Web 客户端，回调仅为 `https://api.ninoid.com/api/auth/callback/google` 与 `https://api.ninoid.com/api/auth/callback/github`。OAuth 服务商配置只保存在服务器端。按 [更新脚本](deploy/update-provider.sh) 使用受保护的标准输入更新，禁用 shell 跟踪。脚本仅重建账号容器，失败后恢复上一次配置。未经配置的服务商按钮不会显示。
4. 检查证书、三个主机的 `/health` 和 `/health/ready`、公开页面和旧域名跳转。需要退回时先确认旧版本与当前数据库兼容，核对 `previous-tag` 后重新执行 `sh activate.sh "$OLD_TAG"`。不要移除卷。启用 Hub 所有权验证后，退回应用时也应使用包含验证路由的网关，必要时用当前 Caddyfile 和旧应用构建组合版本。
5. 政策正文随创作服务一起版本化发布，页面地址为 [隐私政策](https://hub.ninoid.com/privacy) 和 [使用条款](https://hub.ninoid.com/terms)。只有经过审核的文本进入发行包，网页端导航与服务端公开链接保持一致。

如需先预热替代实例，打包前读取当前 `compose.yaml` 的服务名，选择未在用的名称。下例适用于当前运行 `accounts` 和 `creative-b` 的部署。

```sh
ACCOUNT_SLOT=accounts-b CREATIVE_SLOT=creative \
  sh apps/cloud/deploy/package-release.sh "$CREATIVE_IMAGE_ID" "$RELEASE"
```

[打包脚本](deploy/release-slots.mjs)保持镜像名、持久卷名不变，同时修改依赖关系与网关上游。预热时以部署根目录为 `--project-directory`，使用同一项目名、环境文件和候选清单，只启动候选账号和创作服务，使用 `--no-deps --wait --pull never`。确认两个服务健康后再切换网关。验证三个域名、OAuth 入口、Hub 验证文件及文件读取，再停止旧实例，保留回滚容器和镜像。更新部署目录的账号、网关脚本时一并更新 [update-provider.sh](deploy/update-provider.sh)、[activate-hub.sh](deploy/activate-hub.sh) 和 [gateway-release.sh](deploy/gateway-release.sh)，让脚本识别当前上游。

### Hub 的 Google 所有权

品牌使用 Hub 的 HTTPS 网址前缀。应用对外开放、Search Console 网站所有权和 OAuth 品牌验证分别检查。凭据仅放在部署根目录，所有权文件仅放在网关持久卷的 `/data/hub-verification`，不进入仓库、客户端或其他站点。验证成功后仍需保留文件。

若在新服务器上恢复已授权的验证文件，可将 [安装脚本](deploy/install-hub-proof.sh) 放到部署目录，运行 `sh install-hub-proof.sh "$BASENAME" < "$PROOF"`。脚本要求文件名和内容精确匹配 Google 下载文件，不接受任意 HTML。在仓库根目录运行 `node apps/cloud/testing/hub-ownership.mjs "$BASENAME"`，核对 Hub 原文和其他主机的 404。仅测试时可设 `NINOID_LOCAL_CA` 并向安装脚本传入本地网关容器名，使用合成验证文件。

网关单独更新可在部署根目录运行 `sh gateway-release.sh "$CURRENT_TAG" "$CADDYFILE_SHA256" < Caddyfile`。以正在服务的发行目录下的 `gateway/Caddyfile` 为基准。预热切换后，Compose 内创作服务可能名为 `creative-b`，网关必须使用对应的 `creative-b:4010`。脚本校验当前版本、配置摘要、后端名称及既有验证目录，保留已固定的账号与创作服务镜像。更新后再次运行所有权检查和 `node apps/cloud/testing/public-origins.mjs`，核对证书、授权入口、无脚本政策页、历史跳转、插件摘要和模板版本。

## 单站开发与切换

1. 单站开发使用全新隔离库。从虾豆根目录执行 `pnpm --filter @shadowob/server db:migrate`，按目标发行版的迁移清单完成升级。已有部署的升级与回退遵循上文的顺序，保留账号、历史记录与授权。
2. 两个服务的 `DATABASE_URL` 指向同一隔离库和命名空间。网关的 `SHADOW_ACCOUNT_ORIGIN` 和创作服务的 `NINOID_ACCOUNT_ORIGIN` 必须与公开入口一致。
3. 启动虾豆 API 和所需的计算 Worker。保留现有 JWT 密钥、计费配置与计算权限。Studio 与 Hub 可单独部署。验证完整服务的 IM、好友、商城、会员和管理后台时，另行启动对应 Web 客户端与管理端。`apps/web` 构建时可通过 `VITE_SHADOW_ACCOUNT=true` 启用同源账号会话，仍需逐项确认路由和权限。
4. 为创作进程提供独立的 `NINOID_CREATIVE_SECRET`，使用至少 32 字节随机值并跨主机保持一致。Compose 将对象服务映射为 `NINOID_S3_ENDPOINT`、`NINOID_S3_ACCESS_KEY_ID` 和 `NINOID_S3_SECRET_ACCESS_KEY`。媒体、普通附件和工作区分别使用 `NINOID_S3_BUCKET`、`NINOID_ATTACHMENT_BUCKET` 和 `NINOID_WORKSPACE_BUCKET`，创作桶前缀为 `media/v1`。`NINOID_SESSION_COOKIE` 必须与账号服务的 HTTPS Cookie 名称相同。不将任何凭据打进前端。
5. 通过已核验的创作镜像启动。首次启动执行创作迁移并建立项目授权投影。账号迁移 0153 提供 `workload_*_v1`，保留 0151、0152 已有记录。先部署数据库，再切换服务；回退时保留新增函数与视图。
6. 入口导入 [Caddy 片段](Caddyfile)，在 Ninoid 站点内使用 `import shadow_platform`。设置 `SHADOW_API_PORT` 和 `SHADOW_CREATIVE_PORT` 为内部监听端口。不要将宿主机回调、工作区存储或数据库直接暴露给浏览器。部署前在隔离入口确认 `/api/v1/session`、`/openapi.json`、`/community/` 和 `/studio/`，再测试密码登录、建项目、画布保存、撤权和已发布资源。

## 独立验收

升级现有服务时按[迁移和切换顺序](../../docs/architecture/service-rollout.md)先核对存量数据、调度归属和交易恢复。新实例可在首次启动前配置[首位管理员](../../docs/api/account-operations.md)。

### 隔离栈的工作区和计算

[本机验收脚本](testing/local-infrastructure.mjs)只接受本地 Unix Docker socket、专用 Compose 项目、回环监听地址和本地证书。使用独立的测试 Docker 环境，确保初始授权为空，且没有其他计算任务。脚本将重建此栈的账号容器，用两个新账号验证工作区隔离、版本冲突、历史恢复、配额和文件完整性。结束时撤销授权、退出会话，保留本地测试数据供检查。脚本支持 Docker Compose 插件，独立二进制设 `NINOID_LOCAL_COMPOSE_CLI=docker-compose`。

在上述本地部署完成后，从仓库根目录执行以下命令。若 Python 环境已安装此仓库的 `shadowob-sdk`，可指定 `NINOID_LOCAL_PYTHON`，同时测试两个 SDK 从独立会话读取和流式写回同一文件。

```sh
export DOCKER_HOST="$(docker context inspect --format '{{.Endpoints.docker.Host}}')"
unset DOCKER_CONTEXT
export NINOID_LOCAL_PROJECT=ninoid-test NINOID_LOCAL_ROOT="$RELEASE"
node apps/cloud/testing/local-infrastructure.mjs
```

计算验收另需准备以下本地镜像。已有镜像时可用 `NINOID_LOCAL_SANDBOX_IMAGE`、`NINOID_LOCAL_HARNESS_IMAGE`、`NINOID_LOCAL_ACCESS_IMAGE`、`NINOID_LOCAL_APP_IMAGE` 选择，脚本先锁定本地镜像 ID。

```sh
docker build -f apps/cloud/images/sandbox-runner/Dockerfile.jobs -t shadow-sandbox:runtime .
docker build -t shadow-harness:probe apps/cloud/images/harness-probe
docker build -t shadow-computer-access:local apps/cloud/images/computer-access
docker build -f apps/cloud/images/computer-access/Dockerfile.app -t shadow-application:local apps/cloud/images/computer-access
NINOID_LOCAL_WORKERS=1 node apps/cloud/testing/local-infrastructure.mjs
```

[执行验收](testing/local-workers.mjs)在宿主机启动沙盒、Harness 协调器、交互网关和应用宿主。临时转发限于本机回环与该测试栈网络，来宾没有宿主 Docker socket。Node 和 Python 接力写回工作区，终端与文件管理器再读回、同步。验收会等待一分钟闲置休眠，唤醒后停止电脑，使用同一工作区依次发布两个应用版本、核对日志、回滚和撤下。Harness 使用本地 probe，原生 Worker 恢复见[独立集成测试](../../docs/api/harness-hostings.md)。应用使用本地测试域名，此脚本不申请公网证书。

### 账号、创作与发布回归

- 创作镜像自行验证模板。运行 `node --test apps/cloud/testing/{gateway-release,deploy-credentials}.mjs` 检查网关和 OAuth 回退。
- 按[隔离测试](testing/README.md)验证账号、插件安装、权限撤销和跨端访问。
- 账号、群聊和 SDK 的测试位于 `apps/server/__tests__/platform-*`、`apps/server/__tests__/project-services.integration.test.ts`、`packages/sdk/__tests__/platform.test.ts` 和 `packages/sdk-python/tests/test_platform.py`。
- 完整产品验收另设 `SHADOW_TEST_CADDY` 为本地 Caddy 路径、`SHADOW_TEST_BROWSER=1`，在 `apps/web` 执行 `pnpm exec playwright test -c playwright.web.config.ts 06_platform --timeout=220000`。浏览器访问临时回环网关和真实服务。账号测试隔离了欢迎金与外部会员副作用，正式计费、邮件和生产数据切换不在这个测试内。
- 桌面授权验收沿用完整产品验收的环境，另设 `SHADOW_TEST_ELECTRON` 为匹配版本的 Electron 可执行文件，`SHADOW_TEST_DESKTOP_APP` 为包含 `package.json` 的应用目录。macOS 打包产物使用 `Ninoid.app/Contents/Resources/app`。从虾豆根目录运行 `node apps/cloud/testing/desktop-oauth.mjs`。脚本在独立资料目录启动桌面端和浏览器，截取系统浏览器跳转并使用本地模拟的 Google、GitHub 身份。登录意图、一次性码、账号关联、会话和项目操作经过实际服务。仅在回环地址与临时测试数据上运行。
