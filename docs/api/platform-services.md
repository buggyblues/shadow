# Ninoid 的统一账号和云服务

官方部署共用一套账号和数据。桌面版连接 `https://api.ninoid.com`，社区与 Studio 分别从 [Ninoid Hub](https://hub.ninoid.com/) 和 [Studio](https://studio.ninoid.com/) 进入，Web 页使用同源相对路径。[虾豆是 Ninoid 的云端服务](../decisions/infrastructure-and-creative-runtime.md)。Studio 可以直接使用原有的创作协议。HTTP 仅用于回环开发环境。部署步骤见[运行说明](../../apps/cloud/deployment.md)。

## 入口与业务范围

本页描述 Ninoid 网关。[账号服务](../../apps/server/src/platform-api.ts)与[完整服务](../../apps/server/src/bootstrap/application.ts)共用 IM、好友、商城、会员和管理后台的业务实现。第一方客户端使用 [`/api/v1/business` 和 client.business](account-business.md)，以[接口测试](business-verification.md)核对部署范围。部署与历史数据复核见[升级手册](../architecture/service-rollout.md)。网关另提供[项目频道](project-channels.md)和[统一通知](notification-center.md)。完整服务的私信、`/api/friends`、`/api/shops`、`/api/membership`、`/api/admin` 等接口不能直接套用此网关的地址和凭据。项目成员、会员权益和管理员权限分别校验。

## 账号

写操作携带精确的 `Origin`。使用 JSON 请求体。浏览器自动发送唯一的第一方 HttpOnly Cookie。登录请求不接收 Bearer。登录结果只含 `user`，没有可复用的令牌。不要将会话写入 URL、日志或本地存储。生产 Cookie 名为 `__Host-shadow-session-token`，回环 HTTP 使用 `shadow-session-token-local`。

| 方法与路径 | 请求和返回 |
| --- | --- |
| POST `/api/auth/sign-up/email` | `name`、`email`、`password`，可选 `username`、`inviteCode`、`rememberMe`。新密码至少 12 个字符，最多 72 个 UTF-8 字节。成功返回登录结果并设置 Cookie |
| POST `/api/auth/sign-in/email` | `email`、`password`，可选 `rememberMe`。返回同一账号的登录结果 |
| POST `/api/auth/password-reset/start` | 提交 `email`，可选 `locale`。统一确认响应，有效期 1800 秒 |
| POST `/api/auth/password-reset/complete` | 提交 `token`、`newPassword` 和 `confirmPassword`。成功返回 `{ok:true}`，撤销现有会话，需要重新登录 |
| POST `/api/auth/sign-out` | 发送空对象，撤销当前设备会话、清除 Cookie，返回 `{success:true}` |
| GET `/api/v1/session` | 匿名时返回 JSON null，已登录时返回 `user, expiresAt, emailVerified` |
| GET / PATCH `/api/v1/me` | 当前公开资料。更新字段可以是 `name,handle,bio,tags,links,avatarUrl`。头像只能引用本人有效的个人媒体缩略图，传 null 可清空 |
| GET `/api/v1/me/permissions` | 登录后返回平台角色 `role`、个人资源授权 `grants` 和可接收此账号的交互宿主机在线标记 `computerWorkerOnline`。普通用户、策展人、管理员分别为 `member, curator, admin` |
| GET `/api/v1/creators/{id}` 或 `/api/v1/creators/by-handle/{handle}` | 公开资料不含邮箱、会话和权限。ID 为虾豆用户 UUID |
| GET `/api/v1/sessions` | 返回 `items`，包含浏览器与 SDK 设备会话 ID、当前设备标记、创建时间、最晚凭据到期时间和 User-Agent。相同设备只列一次。迁移 0184 前仅有令牌的旧设备在下次刷新后进入此列表，完整服务可查询历史设备 |
| DELETE `/api/v1/sessions/{id}` | 撤销本账号指定设备。成功返回 204。关联的 CLI 授权随设备失效 |

两种入口使用同一组 `users.id`、个人空间、设备、会员和钱包记录。登录可以提供邮箱或登录用户名。可变的公开 `handle` 用于查找创作者，不用于登录。第三方身份由提供商和外部主体共同确定。开户与[活动奖励](subscriptions.md#邀请会员和注册奖励)使用同一个事务。只要设备被撤销，关联的登录凭证和 Ninoid 会话均失效。浏览器独立登录只建立一个 Cookie 会话，不创建可用的刷新凭证。SDK 同源登录绑定的 Cookie 和 Bearer 共用同一个设备 ID。

登录结果中的用户时间为 ISO 字符串。创作者、会话和设备列表的时间以 Unix 秒表示。官方容器入口提供邮箱密码和下列第三方登录方式。密码重置和登录后的邮箱验证见[账号邮箱与交易回执](mail-and-recovery.md)。邮件验证码登录仍由完整服务提供。设备授权码由已授权的系统浏览器显示。

## 公开政策页面

[隐私政策](https://hub.ninoid.com/privacy) 和 [使用条款](https://hub.ninoid.com/terms) 支持匿名 GET 和 HEAD。服务端返回中文 HTML，客户端无需执行脚本或先创建会话。桌面端和 Studio 使用相同服务的 `/community/privacy` 与 `/community/terms`，规范链接始终指向 Hub。页面只读取随发行包交付的两份审核文本，不是 JSON API。

## Google、GitHub 与跨站登录

Hub 使用 [登录](https://hub.ninoid.com/sign-in) 与 [注册](https://hub.ninoid.com/sign-in?mode=register)。桌面客户端与 Studio 站内保留 `/community/sign-in` 前缀。Hub 页面的对外地址直接从根路径开始，旧社区域名和旧页面前缀通过 308 跳转到对应新路径。仅显示已配置的登录方式。浏览器只保存各自主机的安全 Cookie，三个域名共用同一条数据库设备会话。一处退出后，旧 Cookie 无法继续访问其他入口。

| 方法与路径 | 行为 |
| --- | --- |
| GET `/api/auth/methods` | 返回账号主站 `issuer`、可用方式 `providers` 和当前账号已关联的 `linked`。未登录时后者为空 |
| POST `/api/auth/federation/start` | 传 `provider`（`google` 或 `github`），可选 `desktop`、`link`、`returnTo`。登录后关联其他身份须显式设置 `link: true`。返回仅能启动一次的主站 `url`。有效期 10 分钟 |
| GET `/api/auth/federation/launch/{id}` | 仅在主站打开。设置浏览器绑定 Cookie，用 state 和 PKCE S256 跳转到授权页 |
| GET `/api/auth/callback/{provider}` | 仅由授权服务回调。主站验证浏览器、state、提供方和已验证的邮箱。网页返回发起站点的 `/community/oauth/complete`，桌面登录转至主站的 `/community/oauth/device` |
| GET `/api/auth/federation/device` | 由完成授权的系统浏览器调用，返回 8 位数字字符串 `code`，保留前导零。只输入到本人发起登录的客户端 |
| POST `/api/auth/federation/finish` | 在原发起端传 `proof`（网页一次性凭据或桌面授权码）。限时 2 分钟，最多尝试 5 次。返回 `returnTo, linked`，登录时设置会话 Cookie。已存在的同邮箱账号须先登录再关联，冲突返回 409 |
| POST `/api/auth/relay` | 仅用于允许的前端和主站间的凭据请求。来源站收到 `{}` 后签发 `{code}`，无会话则为 null。目标站收到 `{code}` 后设置主机 Cookie 并返回 `{ok:true}`。码绑定方向，15 秒内一次有效。预检仅对精确 Origin 放行 |

TypeScript 提供 `signInMethods`、`beginSignIn`、`finishSignIn`、`desktopSignInCode`，Python 对应 `sign_in_methods`、`begin_sign_in`、`finish_sign_in`、`desktop_sign_in_code`。桌面登录通过系统浏览器授权。提供方令牌只用于服务端拉取资料。两套 API 在同一数据库中保存加密的短期授权与中继记录。使用同一主站、站点白名单、JWT 密钥和提供方设置。请求可跨副本处理，授权码交换中断时重新发起。过期交接或更换密钥后需要重试。

## 项目群聊和云电脑

有效项目的个人所有者、团队成员或接受[单项目邀请](project-channels.md#好友邀请与单项目授权)的访客可进入项目群聊。公开作品、访客评审、单页协作授权都不会自动开放群聊。消息与 IM 共享消息表，按项目隔离。项目 ID 是不透明字符串，电脑、工作区、消息和客户端请求 ID 使用 UUID。

| 方法与路径 | 行为 |
| --- | --- |
| GET `/api/v1/project-services` | 返回 `items,nextCursor`，按项目 ID 升序。每项含 `projectId,name,role,spaceId,unread,computerId,workspaceId`。仅列出本人的有效关联。支持下列可选查询参数 |
| GET `/api/v1/project-services/{projectId}/members` | 分页返回项目成员和角色。频道继承相同权限 |
| GET 或 POST `/api/v1/project-services/{projectId}/channels` | 列出频道或创建频道。默认频道为 `general`。管理权限由 `canManage` 给出 |
| GET 或 POST `/api/v1/project-services/{projectId}/channels/{channelId}/messages` | 获取频道内的消息或发送带回复、提及与画布引用的消息。详见[项目空间与频道](./project-channels.md) |
| PUT `/api/v1/project-services/{projectId}/channels/{channelId}/read` | 传 `through` 消息 ID，仅推进本人的频道阅读位置，返回 `changed` 数量 |
| PUT `/api/v1/project-services/{projectId}/computer` | 传 `computerId` 或 null，关联或解除自己的持久工作区电脑。关联不复制项目数据、不共享凭据，也不赋予团队成员电脑权限 |

项目列表可传 `limit`（1 至 100，默认 100）、`after`（上一页的 `nextCursor`，到末页为 null）、`q`（最多 128 个字符）和 `selected`（当前项目 ID）。按名称搜索会忽略大小写并按字面匹配子串，百分号和下划线不作通配符。也可输入完整项目 ID。更换搜索词时清空游标。

传入 `selected` 后，响应增加同名字段，与列表条目结构一致。它和当页列表共用同一次授权查询，不受搜索或分页限制，也不占用页内名额。目标不可访问或不存在时为 null，客户端应停止展示该项目，不要把未发出的草稿转给第一页的项目。未传该参数时沿用原响应。参数不合法返回 400。

项目列表的 `unread` 汇总当前项目的频道未读数。读取消息、发言和标记已读均须指定频道 ID，默认频道使用 `general`。完整的[频道协议](./project-channels.md)支持双向翻页、消息定位、搜索、置顶、编辑、撤回、回复串、提及、表态、附件和画布引用。

Socket.IO 的 `project:changed` 只提醒客户端按当前权限重新加载项目和频道。普通群聊累计频道未读，回复和提及进入[统一通知中心](./notification-center.md)。频道的阅读位置与通知已读互不影响。无权限或已销毁的资源返回 404。未登录返回 401，来源不匹配返回 403，项目服务视图尚未就绪返回 503。

## 工作区和计算权限

账号服务的电脑、托管、工作区和沙盒任务管理接口要求当前站点有效的第一方设备会话。独立的[应用会话](application-sessions.md)使用专用证明。页面使用相对路径，写请求的 `Origin` 必须与当前站点一致。不要附加 `Authorization`，显式凭证不会回退到 Cookie。独立部署的通用虾豆 API 仍可使用用户 Bearer JWT。两种入口共用资源协议。

工作区属于账号。团队角色和项目关联不会给成员开通个人工作区或任何执行权限。部署清单只启动 HTTP 服务和存储，各授权名单默认为空。名单按用户 UUID 匹配，多个值用逗号分开。配置能力还需要相应的 Worker 在线。

使用 TypeScript 或 Python 的 `permissions()` 读取当前账号权限。响应仅含角色和布尔值，禁止以平台角色推断计算权限。每次请求目标资源时服务端仍会校验账号和资源所有权。

| 字段 | 含义 |
| --- | --- |
| `grants.workspaces` | 可管理个人持久工作区。仅开通存储时使用工作区列表和配额接口 |
| `grants.sandbox`、`grants.code` | 依次表示允许提交基础任务、允许执行 Node 与 Python |
| `grants.computers` | 允许使用电脑控制面，包含关联持久工作区 |
| `grants.launch` | 已获交互运行权限，已配置访问路由与工作区桶 |
| `computerWorkerOnline` | 已允许启动，并有路由匹配、租约有效且接纳此账号的交互宿主机。实际启动还需满足容量和配额要求 |
| `grants.apps`、`grants.harness` | 依次表示允许向已配置域名发布应用、允许访问独立 Harness 托管接口。可用版本和运行状态取决于托管目录与宿主机 |

Hub 在仅有存储权限时展示私有工作区和配额。拥有电脑权限时，启动或唤醒还需 `grants.launch`、`computerWorkerOnline` 和控制面的 `canLaunch` 同时为真。客户端无需依靠试探资源接口的 403 响应判断授权。

| 范围 | 服务端授权与依赖 |
| --- | --- |
| [私有工作区](sandbox-jobs.md#持久化工作区) | `SHADOW_WORKSPACE_USERS` 或 `SHADOW_SANDBOX_USERS`。二进制文件和大文件需要独立的 RustFS 桶 |
| [基础任务](sandbox-jobs.md)与[电脑控制面](cloud-control.md) | `SHADOW_SANDBOX_USERS`。执行队列需要独立沙盒 Worker |
| Node 和 Python | 在基础任务授权上增加 `SHADOW_SANDBOX_CODE_USERS`，API 与 Worker 都要配置 |
| [独立 Harness](harness-hostings.md) | `SHADOW_HARNESS_USERS`、允许的 `SHADOW_HARNESS_RELEASES` 与协调器。绑定电脑还要满足控制面约束 |
| [交互电脑](computer-access.md) | 在执行权限上增加 `SHADOW_ACCESS_USERS`、`SHADOW_ACCESS_ROUTES`、工作区桶和交互网关 |
| [长期应用](workspace-apps.md) | 在执行权限上增加 `SHADOW_APP_USERS`、`SHADOW_APP_DOMAIN` 和独立应用宿主 |

有设备会话但没有存储授权时，读取 `GET /api/cloud/sandbox-workspaces/quota/usage` 返回 403。获得存储授权后，请求不存在或属于他人的工作区返回 404。根据当前版本写入，版本过期返回 409。超出 `SHADOW_WORKSPACE_QUOTA_BYTES` 时上传返回 413，不产生新版本。配额、去重和历史保留见[存储规则](sandbox-jobs.md#配额和回收)。

## 创作、资源和托管

- `/api/v1/studio/projects`、`/api/v1/spaces` 提供项目、团队与成员接口。项目内的画布、媒体、协作、版本和执行请求沿用固定版本的 Ninoid 协议。
- `/api/v1/studio/project-templates` 提供模板，`/api/v1/workbench/catalog` 提供发布包和技能索引，`/api/v1/studio/projects/{id}/kernel/skills` 提供项目已安装技能。目录显示和安装权限分别校验。付费模板、订单、自动扣费与结算尚未接入此入口。
- `POST /api/v1/studio/concepts` 接收 `clientId`、`title`、`templateId`，可传 `templateVersion`、`spaceId` 和 `locale`。成功返回 201 和 `conceptId`、`projectId`。同账号以相同参数重试同一 `clientId` 会取得原项目。声明的官方插件按依赖顺序安装，版本、项目权限和服务可用性仍由插件宿主检查。
- `/api/v1/notification-center` 统一提供项目、社区和账号提醒，详见[读取与标记](./notification-center.md)。Hub 提供[云端入口](https://hub.ninoid.com/cloud)和[模板](https://hub.ninoid.com/templates)。桌面端和 Studio 保留同源路径 `/community/cloud` 和 `/community/templates`。
- `/api/cloud/computers` 使用[云电脑控制面](cloud-control.md)的资源和配额。账号登录不会自动开通计算权限。云电脑运行时目前以容器隔离，不能据此承诺独占物理机或硬件虚拟机。
- 运行中的 `/openapi.json` 给出创作与第一方账号、项目接口。仅账号与项目扩展见 `/openapi/auth.json`。其他虾豆 API 仍使用各自文档。

## SDK

```ts
import { ShadowPlatformClient } from '@shadowob/sdk/platform'

const cloud = new ShadowPlatformClient()
const session = await cloud.session()
if (session) {
  const { grants } = await cloud.permissions()
  if (grants.workspaces) await cloud.getSandboxUsage()
  const page = await cloud.listProjectServices(null, { q: '草稿', limit: 30 })
  const current = page.items[0]
  if (current) {
    const { defaultChannelId } = await cloud.listProjectChannels(current.projectId)
    await cloud.projectChannelMessages(current.projectId, defaultChannelId)
  }
}
```

```python
import os
from shadowob_sdk import ShadowPlatformClient

cloud = ShadowPlatformClient(os.environ["NINOID_ORIGIN"])
try:
    cloud.sign_in(os.environ["ACCOUNT_EMAIL"], os.environ["ACCOUNT_PASSWORD"])
    try:
        if cloud.permissions()["grants"]["workspaces"]:
            cloud.get_sandbox_usage()
        page = cloud.list_project_services(q="草稿", limit=30)
        if page["items"]:
            project_id = page["items"][0]["projectId"]
            channels = cloud.list_project_channels(project_id)
            cloud.project_channel_messages(project_id, channels["defaultChannelId"])
    finally:
        cloud.sign_out()
finally:
    cloud.close()
```

TypeScript 与 Python 的 `ShadowPlatformClient` 都可以直接管理文件和工作区、提交沙盒任务、控制云电脑、申请交互票据、管理 Harness 以及发布和回滚应用。仅需存储时，先调用 `getSandboxUsage()` 或 `get_sandbox_usage()`，无需查询电脑列表。

Studio 原生 Bot 在当前云项目内选择[云端执行位置](project-agents.md#studio-托管目标)。`ShadowPlatformClient` 提供 `listNativeHostingTargets` 和 `createNativeHostedBot`，Python 对应 `list_native_hosting_targets` 和 `create_native_hosted_bot`。一台电脑可托管多个 Bot，每个 Bot 默认隔离。只有电脑所有者本人在私聊中可使用创建时明确授权的工作区或桌面。[电脑列表](cloud-control.md#get-apicloudcomputers)的 `studioBots` 逐项返回授权范围及就绪状态。对话和历史仍走 Studio 原生 Bot 协议。

浏览器 SDK 要求同源。Node 使用独立的带 Cookie 管理的 fetch 实例，每个账号单独持有。Python 客户端自带会话容器。服务端自动化优先使用已授权的 CLI 凭据和最小操作范围。

## 旧接口迁移

下表仅描述列出的旧计算和任务接口。旧部署 ID、设备配对凭证和任务卡 ID 无法直接用于替代接口。保留当前有效的项目、作业、设备配对和会话。

| 退役入口 | 迁移方式 |
| --- | --- |
| `/api/computers`、`/api/cloud-computers` | 调用 [`GET /api/cloud/computers`](cloud-control.md) 查看持久工作区及运行状态。SDK 使用 `getComputerControl()` 或 `get_computer_control()`，从响应的 `computers` 取列表。交互访问使用[短期票据](computer-access.md)。 |
| `/api/connector/*`、`@shadowob/connector` 和配套的 Hermes 插件 | 旧连接器的配对不适用于当前设备协议。现有 `ninoid device` 配对保持有效。[账号会话](#账号)、设备授权和[应用会话](application-sessions.md)分别校验。 |
| `/api/cloud-saas/diy/*`、`/api/cloud-saas/templates`、`/api/admin/cloud-templates` | 创作模板使用 `/api/v1/studio/project-templates`，插件和技能使用 `/api/v1/workbench/catalog`。旧提示词、生成记录、反馈和 SSE 没有迁移入口。 |
| `/api/cloud-saas/deployments`、`/api/cloud-saas/provider-*`、`shadowob cloud` | 短任务提交到 [`/api/cloud/sandbox-jobs`](sandbox-jobs.md)。长期运行的 Harness 从 [`/api/cloud/hostings/releases`](harness-hostings.md) 选择已授权的发行版，再创建托管实例。旧集群配置及供应商凭证不会复用。 |
| `/api/cloud/exposures/*`、`shadowob space-app expose` 和原有的 `publish --port` | 预览使用[访问票据](computer-access.md)，长期托管使用 [`/api/cloud/computers/{id}/app`](workspace-apps.md)。安装 Space App 仍可用 `shadowob space-app publish --server <server> --manifest-url <url>`。 |

`GET /api/auth/menu-summary` 返回钱包余额、冻结金额和 `bot.count`。项目成员在项目频道讨论，Bot 的权限和账号身份见 [Bot 访问规则](bot-access-policy.md)。
