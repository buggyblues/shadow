# 一台电脑发布多个应用

应用的所有者、版本和独立运行范围见[资源和生命周期](../decisions/rfc-0002-machine-connector.md#资源和生命周期)。`GET /api/cloud/computers` 返回 `appLibrary: true` 时使用下列接口，发布还需要 `canPublish`。账号决定可以管理谁的应用，电脑决定从哪里读取源文件。每个应用都有独立的地址、访问权限、历史和运行资源。

## 用法

1. 在「电脑 → 应用」选择「发布应用」，选定入口文件和需要一起发布的文件。从同一工作区再次发布另一个入口，即可得到另一个应用。已有应用的「发布新版」更新当前应用。
2. 在列表里点击「打开」，或从「更多」复制无密钥链接。私有应用和项目应用的链接指向账号站的打开接口，公开应用的链接可直接指向应用地址。公开需单独确认。
3. 在应用详情里管理权限、域名、变量和历史。升级前后地址不变。回滚创建新版本，沿用最新权限和当前配置。关闭电脑、退出客户端、修改工作区文件均不覆盖线上内容。
4. 下线后可再次上线。删除要先下线并再次确认。删除保留工作区文件，重建同名应用会分配新地址。在「我的应用」中可以管理来源电脑已经销毁的应用，此时 `source: false`，不再能从该工作区发布新文件。

## 账号 HTTP 接口

以下路径相对于 `/api/cloud/computers/apps`。使用已有平台身份，浏览器 JSON 写请求须同源。发布和管理请求携带 UUID `requestId`。同账号同请求重试复用原 ID 和完整请求体，变更参数要另用 ID。每次请求最多 64 KiB，文件由服务端读取。

| 方法与路径 | 参数和结果 |
| --- | --- |
| `GET /` | 可选 `computerId`，不传则查询本人全部应用。`q` 最长 150 字，匹配应用名、来源电脑名、默认域名和别名。`state` 取 `all / online / offline / publishing / failed`，异常筛选包含升级失败但旧版在线的应用。`offset` 从 0 开始，`limit` 默认 8，最大 100。返回 `{items,total,settings:{domains,variables}}` |
| `GET /projects/:computerId` | 返回 `{items:[{id,name}]}`，只列当前用户仍有权限且关联到该电脑的项目，用 `q` 搜索名称、项目 ID，最多返回 100 项 |
| `GET /:id` | 返回当前应用详情。`active` 为当前或上次成功的版本，`pending` 为待发布版本，`history` 最多 4 项。`version` 是计算层最新尝试序号。`generation` 为账号侧并发控制字段，不能互换 |
| `GET /:id/logs` | 返回 `generation/version/issue/output/private`。带变量版本的 `private` 为真，隐藏进程输出。应用详情仅列 `envKeys` |
| `GET /:id/open` | 以顶层导航打开。私有与项目应用需通过账号校验再换取访问凭据。公开应用跳到独立来源。未授权、已下线或失效时拒绝访问 |
| `POST /:id/open` | Desktop 等隔离宿主用账号会话同源提交 `application/json` 的 `{}`。不接受目标地址、访问者或项目等字段。返回 `{origin,ticket}`，禁止缓存。访问授权按应用当前范围重查，无发布权限的项目成员也可以使用已授权的应用 |
| `POST /` | `{requestId, computerId, name, revision, entry, include?, env?, access?}`。应用名去首尾空白后 1–50 字符，按同一电脑中归一化后的小写名称判重。最多保存 500 个应用记录，在线数量另受计算配额限制 |
| `POST /:id` | `{requestId, generation, action, ...}`。按下表提交对该应用的操作。只有所有者可以管理。写成功均返回 202 和 `{id,generation,replayed}` |

宿主可调用 TypeScript `beginApplicationVisit(id, signal)` 或 Python `begin_application_visit(app_id)`。公开应用的 `ticket` 为空值，直接在独立窗口打开返回的来源。私有和项目应用的票据仅保留在内存中，30 秒内向该应用来源的 `/_ninoid/open` 提交一次表单 `ticket`，由 303 跳转到应用首页。每个窗口使用独立的临时会话，不向应用传递账号 Cookie，不把票据放入访问 URL、剪贴板、日志或持久存储。票据与具体应用、域名、授权代次和原登录会话绑定，失效后须重新打开。常规浏览器仍使用 `GET /:id/open`。

`revision` 是工作区修订号，必须与服务端一致。`entry` 指向可直接运行的 `.html/.js/.mjs/.cjs/.py` 文件，实际支持取决于节点镜像。`include` 是逐个选定的相对路径，连同入口最多 96 个 UTF-8 文本文件，路径与内容合计 96 KiB。路径不超过 192 字节、24 层。拒绝重复、越界、隐藏目录、常见证书与密钥文件。不自动读取整盘，不安装依赖。动态入口监听 `127.0.0.1` 上平台传入的 `PORT`，根路径需能通过就绪探测。运行目录与临时文件不承诺跨版本持久化。

| action | 额外字段 | 生效条件与影响 |
| --- | --- | --- |
| `publish` | `revision, entry, include?, env?` | 从新修订或同一修订的不同入口生成候选。选中文件后再改动工作区需要刷新 |
| `rollback` | `target` | 目标为历史中可以恢复的成功版本号。只回滚程序和文件，继续使用当前变量与访问范围 |
| `configure` | `env` | 在线应用修改配置，用当前代码生成新版本。字符串设置，`null` 删除，省略保留。最多 32 个键、单值 4,096 字节、合计 16 KiB。拒绝启动器、解释器与系统保留变量 |
| `access` | `access` | `{scope:"private"}` 为默认。项目使用 `{scope:"project",projectId}`。公开使用 `{scope:"public",confirmPublic:true}`。改变范围后旧访问会话失效 |
| `bind / verify / unbind` | `domain` | 只允许部署方批准的子域。绑定后将 `customDomain.challenge` 写入 `_shadow.<domain>` 的 TXT 记录，再验证。有效期 24 小时，可复验。到期仅保留默认入口。账号站及 `SHADOW_ACCOUNT_ALIASES` 的域名、父域和子域均受保护。自定义区域被撤销或成为登录别名后，即使之前的 DNS 验证尚未到期，新的打开请求也只走默认入口。DNS 验证不代办证书和上游转发 |
| `stop` | `confirm` 等于应用 ID | 立即撤回入口，等待运行时下线。保留程序和账号侧加密配置 |
| `start` | 无 | 已下线且有可恢复版本时，用其程序和当前配置重新上线 |
| `delete` | `confirm` 等于应用 ID | 仅允许已下线或首次发布失败的应用。等待运行时清除后删除记录。访问凭据失效，旧请求回放只返回之前的回执 |

受理后轮询详情。`publishing / stopping / deleting` 表示进行中。发布完成需同时检查 `phase: online`、`active.version` 与 `issue`。`serving: true` 说明有可路由的版本，依然需要运行时实时健康检查。失败时有正常旧版则继续服务并标出原因。删除受理后，在同一有效账号下详情变为 404 且列表移除才算完成。

- 400 表示无效参数，401/403 表示账号或授权不满足，404 也可能是访问者无权获知该对象。
- 409 包括工作区或应用版本过期、同名、操作中、状态不匹配。同一代次的更新竞争只接受一个。先读新状态再决定是否重新提交。
- 413 表示超出发布限制。429 表示准入或并发超限。503 表示服务暂时不可用。管理操作应以相同请求 ID 核对结果。应用内非幂等写入的 503 不应自动重发。

## SDK 示例

使用已有账号会话的 `ShadowPlatformClient`。下面的 `computerId` 和 `revision` 从本人的电脑列表及工作区头部取得。假设该修订包含 `site/index.html` 和 `site/theme.css`。重试请求应保存原始请求对象。

```ts
const input = {
  computerId, revision,
  requestId: crypto.randomUUID(),
  name: '旅行手记',
  entry: 'site/index.html',
  include: ['site/theme.css'],
}
const { id } = await api.createComputerApplication(input)
for (let i = 0; i < 60; i++) {
  const app = await api.getComputerApplication(id)
  if (app.phase !== 'publishing') {
    if (app.phase !== 'online' || app.issue || app.active?.version !== app.version)
      throw new Error(app.issue ?? app.phase)
    // 用账号站的同源链接打开，浏览器会完成一次性票据兑换。
    console.log(api.applicationLaunchPath(id))
    break
  }
  if (i === 59) throw new Error('发布仍在进行，请按应用 ID 查询')
  await new Promise(resolve => setTimeout(resolve, 1000))
}
```

在同一电脑上再建一个独立服务。`clock/server.mjs` 已经存在于同一工作区修订中。

```python
from uuid import uuid4

request_id = str(uuid4())
receipt = api.create_computer_application(
    computer_id, name="专注时钟", request_id=request_id,
    revision=revision, entry="clock/server.mjs",
)
clock = api.get_computer_application(receipt["id"])
print(clock["phase"], clock["active"])
```

回滚前重新读取应用，展示目标版本和来源给用户确认。将 `generation` 与目标版本分开传入。

```ts
const app = await api.getComputerApplication(id)
const release = app.history.find(item => item.version === selectedVersion)
if (!release) throw new Error('目标版本不可用')
const rollback = {
  requestId: crypto.randomUUID(),
  generation: app.generation,
  action: 'rollback' as const,
  target: release.version,
}
await api.changeComputerApplication(id, rollback)
// 继续查询，成功时 active.from 为 release.version，active.version 为新版本。
```

## 配置与验收

- 安装账号层迁移 `0170_computer_apps` 和同版本的 [Rust Compute](compute.md)，更新控制器、调度器、节点与 Guest 的能力登记。已有集群检查控制器私有目录中的 `app.key`，这是由引导程序生成的 64 个随机字节。所有控制器副本需安全共享同一份密钥。先完成备份与恢复验证，避免在升级中重新生成。
- 配置 `SHADOW_COMPUTER_APP_PROFILES` 指向服务用户所有、权限 0600 的普通 JSON 文件，不接受符号链接。根对象包含 `controller`（精确 HTTPS origin）、可选 `ca`（PEM）和 `profiles` 数组。每项包含 `owner`（账号 UUID）、`tenant`、`project`、`token`（独占的项目令牌）、可选 `runtime`（默认 `systrap`）、`cpu`（默认 250 mCPU）、`mem`（默认 128 MiB）。一个账号独占一组计算租户与项目、一个授权。专用受信节点选择 `runc` 时项目必须显式获准。管理令牌、电脑委托和不同账号共享的项目均不能使用。
- 配置同一用户的 `SHADOW_SANDBOX_USERS`、`SHADOW_SANDBOX_CODE_USERS`、`SHADOW_APP_USERS`。变量功能需要 `SHADOW_APP_ENV_KEY` 为独立生成的 32 字节随机密钥的十六进制表示。使用服务端密钥管理设施注入，勿写入源码、普通配置、日志或前端。应用代码可以使用自身获授的变量，不能把不可信应用当作凭据保管库。
- 配置 `SHADOW_ACCOUNT_ORIGIN` 和隔离的 `SHADOW_APP_DOMAIN`。将通配符域名的 HTTPS 入口仅转发至本机 `SHADOW_COMPUTER_APP_PORT`（默认 3108），保持原始主机名，拒绝不匹配的 SNI/Host，设置连接、正文、超时和请求速率上限。不要把该监听器和账号站共用路由。`SHADOW_APP_CUSTOM_ZONES` 可限制允许的自定义域名，默认关闭。仅本地开发可将 `SHADOW_APP_LOOPBACK_PORT` 用于 `.localhost` 下的应用区。
- 账号打开接口通过一次性表单 POST 将访问凭据送到应用入口，票据绑定应用、主机、账号会话和访问代次，有效 30 秒。兑换后使用最长 30 分钟的 HttpOnly、SameSite=Lax 主机 Cookie，HTTPS 上使用 Secure 与 [`__Host-` 前缀](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie)。参照 [OWASP 的逐次授权建议](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)，入口每次核实原账号会话、项目和访问代次。应用没有账号 Cookie、原始请求头或设置浏览器 Cookie 的权限。
- 浏览器访问为受限 HTTP，允许 GET、HEAD、POST、PUT、PATCH、DELETE，写入接收 JSON、form-urlencoded、纯文本或字节流。正文上限 96 KiB。开始读取正文后 8 秒内未收完返回 408，释放该入口的并发名额。网关内部 503 的日志只按预定义原因分类，同类 30 秒内最多记录一次，不保存参数或凭据。应用内容安全策略限制为同源脚本、样式、请求与内嵌图片，不包括跨站 SDK、Service Worker、WebSocket、流式服务与任意出网。
- 对照 [Docker 资源限制](https://docs.docker.com/engine/containers/resource_constraints/) 与 [none 网络模式](https://docs.docker.com/engine/network/drivers/none/)检查实际 cgroup、网络和挂载。共享节点还需单独评估 [gVisor 安全模型](https://gvisor.dev/docs/architecture_guide/security/)。各层限制分别生效。应用入口的 8/32 个并发额度按单个入口进程计算，不能当作跨实例总额。
- 核验 [应用入口与域名用例](../../apps/server/__tests__/computer-app-edge.test.ts)、[账号集成用例](../../apps/server/__tests__/computer-apps.integration.test.ts) 和 [真实计算层用例](../../apps/cloud/compute/tests/independent_apps.py)。后者只在标记为 `test-only` 的可弃用开发集群中运行。参见[实测记录](../../apps/cloud/compute/evidence/independent-apps.json)。
