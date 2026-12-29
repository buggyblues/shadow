# 共享工作区与长期应用

启用 `appLibrary` 的 Ninoid 账号请用[一台电脑发布多个应用](independent-computer-apps.md)。每个应用单独选择文件、权限与运行资源。下文的应用说明记录单应用部署的维护方式，不适用于新应用库。

每台托管电脑使用一个工作区。RustFS 存放按内容去重的文件，数据库记录版本清单。终端、桌面、沙盒和托管 Worker 通过版本同步。只有同一交互容器内的终端和桌面能立即看到对方的写入。跨容器没有 POSIX 文件锁、实时文件监听或进程共享。

## 升级与同步

升级前排空旧 Worker，确认检查点保存成功并备份数据库和对象。停止旧协调器和交互网关，迁移至 `0134_application_runtime`，再一起升级 API、协调器和网关。所有组件使用相同的数据库和 [RustFS 配置](sandbox-jobs.md)。旧托管实例首次恢复时，以固定种子为基准把旧检查点里的项目改动合入工作区。升级前检查旧项目中是否有不宜共享的文件。

| 写入方 | 读取和提交规则 |
| --- | --- |
| [交互环境](computer-access.md) | 首次连接把最新版本加载到 /work。网关每秒检查是否需要双向同步，最后一个通道关闭时也会尝试保存。文件通道发送 `{"op":"sync"}` 可主动同步，返回 `{revision,conflicts,reload}`。conflicts 为冲突原路径列表，reload 表示本地尚未完全更新，需重试或重连。失败返回 `{"error":true}`。 |
| 沙盒 | 按提交时指定的 revision 运行。Web 填写输出路径后启用 writeBack，最多八个路径。只提交声明的输出，版本过期时沿用沙盒的冲突处理。 |
| [托管 Harness](harness-hostings.md) | 启动时装载最新项目。提交检查点时合并 project/ 的变更，memory 和插件保留在私有检查点内。检测到其他写入方发布新版本时，协调器排空轮次再重载。独立 Harness 保持原行为。 |
| 长期应用 | 固定到发布版本，运行时修改不回写。发布期间该版本受回收保护。重新发布才切换代码。 |

交互环境与 Worker 按路径和摘要比较原始版本、本地副本、当前云端版本。不同路径的修改可合并。同一文件同时编辑时，云端保留原路径，本地内容另存为根目录的 conflict-UUID 文件。本地删除遇到云端编辑时保留云端文件。文件与目录重名、超限或配额不足会阻止提交。工作区最多 1024 个文件、总计 256 MiB、32 层路径。允许隐藏文件和目录。避免硬链接和符号链接，空目录和权限位不持久化。未完成同步就休眠或丢失租约可能丢失最近的修改。重要操作前主动同步并核对版本。

## 发布应用

以下仅适用于未启用应用库的单应用端点。已启用账号的旧发布和回滚请求返回 `409 use_app_library`，已有实例可用原接口下线。

在「云电脑管理」中输入入口文件，确认公开发布。原端点每台电脑只管理一个应用。**应用可以读取整个发布快照，访问者无需登录虾豆。** 发布前清理密钥和私人文件，业务鉴权由应用负责。支持静态 HTML、Node.js 和 Python。入口留空时自动识别。例如保存为 server.js 并同步后发布。

```js
require('node:http').createServer((req, res) => {
  res.end('Hello from Shadow')
}).listen(Number(process.env.PORT), '127.0.0.1')
```

接口沿用[控制面](cloud-control.md)的用户认证与所有者校验。Ninoid 网关要求[同源设备会话](platform-services.md#工作区和计算权限)。

- `GET /api/cloud/computers` 增加 canPublish。每台电脑增加 appGeneration 和 app。app 为空或包含 entry、revision、domain、ready、active、history、failed、envKeys 和 customDomain。顶层描述期望版本，active 指向实际切流的版本，包含 generation、entry、revision、domain。history 按新到旧返回最近五个被替换的成功版本。ready 需要有效租约和 30 秒内的健康心跳。failed 表示本次更新失败，旧版此时仍可能在线。
- `PUT /api/cloud/computers/:id/app` 发布或替换。提交 `{"generation":0,"revision":4,"entry":"server.js"}`。generation 使用 appGeneration，revision 必须等于工作区当前版本。
- `DELETE /api/cloud/computers/:id/app` 取消发布。提交 `{"generation":1}`。在控制面仍有权限的所有者可在发布权限撤销后下线。销毁电脑前须先下线。
- `POST /api/cloud/computers/:id/app` 回滚。提交 `{"generation":4,"rollbackTo":1}`。rollbackTo 取自 active 或 history 的 generation，不能传工作区 revision。回滚会生成新的代次，沿用原入口文件与快照，不修改工作区。目标不存在或代次过期返回 409。
- `GET /api/cloud/computers/:id/app/logs` 仅允许所有者读取。返回 `{logs:[{generation,output,updatedAt}]}`，按采集更新时间倒序。每次巡检采集带时间戳的 Docker 标准输出和错误输出，最多 80 行，拼接后保留末尾 8192 个字符，保留最近三个有输出的代次。日志为采样快照，重启后可能被覆盖，两个流不保证时间顺序。Web 打开日志后每 5 秒刷新。避免输出凭证。取消发布会清空日志和历史并解除引用保护。
- 三个写接口均返回 202 和 `{generation,app}`，下线后 app 为空。400 表示请求或入口无效，403 表示无权限，404 表示电脑不可用，409 表示代次或版本已变化。刷新后重新确认。网关按有效租约与 active 代次路由新请求，接管期间可能短暂返回 404、502 或 503。
- TypeScript 调用 `publishComputerApp(id, generation, revision, entry)`、`rollbackComputerApp(id, generation, rollbackTo)`、`getComputerAppLogs(id)` 和 `unpublishComputerApp(id, generation)`。Python 对应 `publish_computer_app`、`rollback_computer_app`、`get_computer_app_logs` 和 `unpublish_computer_app`，参数顺序相同。

## 域名和 HTTPS

1. 为应用准备与虾豆登录站点分属不同注册域的专用域名。将泛域名（例如 *.apps.example.net）解析到 Caddy，保证公网 80 和 443 端口可达。不要在应用域设置共享认证 Cookie。
2. API 与应用宿主机统一配置 SHADOW_APP_DOMAIN 和 SHADOW_APP_USERS。后者为逗号分隔的用户 UUID，发布者还需进入 SHADOW_SANDBOX_USERS 和 SHADOW_SANDBOX_CODE_USERS。留空关闭发布。先配置好 DATABASE_URL 和 RustFS，再在独立 Docker 宿主机执行下列命令。

```sh
export SHADOW_APP_DOMAIN=apps.example.net
export SHADOW_APP_USERS="$USER_UUID"
export SHADOW_APP_SLOTS=1
docker build -f apps/cloud/images/computer-access/Dockerfile.app -t shadow-application:local apps/cloud/images/computer-access
export SHADOW_APP_IMAGE="$(docker image inspect shadow-application:local --format '{{.Id}}')"
pnpm --filter @shadowob/server cloud:apps
```

3. 在同一宿主机另起进程运行 `caddy run --config apps/cloud/images/computer-access/Caddyfile`。持久保存 Caddy 数据目录，给两个进程配置开机启动和异常重启。3720 仅监听回环地址，无需暴露公网。Caddy 使用[按需 HTTPS](https://caddyserver.com/docs/automatic-https#on-demand-tls)，向本机 /_allow 核验已发布且就绪的域名后才允许签发。访问地址为 `https://app-<电脑 UUID>.apps.example.net`，重新发布保持域名。下线会撤销路由，已签发证书仍按原有效期存在。

## 滚动发布与调度

从 0132 升级时先停止旧应用宿主进程，核对并移除该域名下遗留的旧应用容器（旧版 shadow.app.zone 标签值是域名的 SHA-256）。迁移将有心跳的发布记录作为上次服务版本，等待新版进程重新验证。首次升级需要维护窗口。后续发布在同一节点并行启动候选容器，使用应用域名发送 `HEAD /`，两秒内返回低于 500 的 HTTP 状态才切流。入口应允许无副作用的探测。候选进程退出或候选实例持续探测失败超过 240 秒时保留旧版本，当前服务版本的容错窗口为 30 秒。已接入的旧请求结束后才回收旧容器。单副本模式无法保证切流期间所有请求成功。

每个节点每轮巡检后等待 5 秒。数据库通过行锁分配应用，跳过其他节点锁定的行，优先恢复已有服务版本，同组按电脑创建时间排队。节点仅领取用户白名单内且属于本域名的应用。每节点启动一个进程，槽位默认 1，最多 128。每个应用使用 1 CPU、1024 MiB 内存、128 个进程，/work 和 /tmp 分别为 384 和 64 MiB 临时盘。每个宿主额外预留一个滚动发布槽位。日志驱动 local 限制为两个 1 MiB 文件。该预算独立于 Harness 调度。

## 多宿主机接管

1. 在两个 Docker 节点上使用相同的镜像、域名、数据库和 RustFS 配置。分别设置唯一的 SHADOW_APP_NODE（如 node-a、node-b），SHADOW_APP_PORT 默认 3720。保持备用容量。上面的单机启动命令适用于每个节点。
2. 将 Caddy 和入口进程放在独立机器。通过受保护的持久隧道分别将本机 127.0.0.1:4721、4722 转至两个运行节点的 127.0.0.1:3720。端口必须专用于对应节点，禁止直接暴露到公网。入口配置相同数据库和域名，使用以下设置启动，无需 Docker 或 RustFS 凭证。

```sh
export SHADOW_APP_NODE=edge
export SHADOW_APP_SLOTS=0
export SHADOW_APP_PEERS='{"node-a":4721,"node-b":4722}'
pnpm --filter @shadowob/server cloud:apps
```

3. 入口通过数据库查询当前节点，只允许向配置的回环端口转发一跳。运行节点再次校验租约令牌和服务版本。节点丢失 30 秒租约后，其他有空位的节点可从固定快照恢复，域名保持不变。容器异常优先本机重建，持续失败时释放租约并冷却 45 秒。实际恢复时间还包括排队、镜像就绪、快照传输和健康探测。失联节点上的旧进程可能继续执行，租约限制的是流量和状态写入。应用需要自行保证外部副作用幂等。
4. 验收时记录当前 active.generation，停止对应节点进程，观察同一域名恢复服务并核对版本。恢复原节点后检查没有重复接管。单独中断入口到节点的隧道不会触发数据库租约过期，需监控隧道。入口、数据库与对象存储的高可用由部署方负责。

当前支持 HTTP 请求，转发最长 60 秒，每个应用最多 16 个并发转发，单个进程最多 64 个，超出返回 503。容器无外连，不支持 WebSocket 或迁移进程内状态。

## 从源码构建应用

0134 使用独立的 Dockerfile.app。升级 API 与运行节点前在各节点重建并配置 SHADOW_APP_IMAGE，旧的桌面镜像缺少构建启动器。运行节点只使用本地固定的镜像 ID。发布和接管都从固定快照在临时盘重新构建。每次构建从空盘开始，版本回滚固定源文件和入口，镜像与平台配置由运维方统一维护。

- PUT 发布时省略 entry 或填 auto，依次查找 server.mjs、server.js、server.cjs、app.py、main.py、index.mjs、index.js、public/index.html、dist/index.html、index.html。只有 package.json 时默认使用 dist/index.html。可显式指定入口或构建后生成的 dist/ 内路径。
- Node.js 检测到 package-lock.json 时执行离线 npm ci，禁用依赖生命周期脚本，然后按需执行 npm run build。依赖应使用随项目提供的本地包，例如 file:deps/demo。无法访问互联网或宿主机的 npm 缓存。每一步最多 90 秒。构建和运行输出使用同一代次的日志接口。
- Python 入口使用 python3 启动，在 127.0.0.1 监听环境变量 PORT。存在 requirements.txt 时，从 vendor/ 离线安装带 SHA-256 的 wheel 到临时目录。不要上传虚拟环境。跨架构恢复时应同时备齐目标架构的 wheel。
- HTML 入口以其所在目录为站点根，根路径返回入口文件，仅按扩展名白名单提供静态资源。禁止隐藏路径、目录穿越、依赖目录和符号链接。请将公开资源单独放在 public/ 或 dist/，同目录下可公开的资源可能被直接访问。

## 运行时变量

API 和应用运行节点使用同一 SHADOW_APP_ENV_KEY（32 字节随机值的 64 位十六进制表示）。在密钥管理系统中保存和备份，勿提交到仓库。缺失密钥时无法写入或恢复加密变量。使用不同的密钥前需完成旧配置迁移。

PUT 发布可附带 `"env":{"API_TOKEN":"...","OLD_TOKEN":null}`，新增或替换键值，null 表示删除，省略时保留。最多 32 个键，总共 16 KiB。键为大写字母开头，允许数字、下划线，最长 64 字符。平台和解释器保留键不可写。值为 1 到 4096 个字符的单行文本。回滚沿用当前目标配置，取消发布清除配置。SDK 对应 publishComputerApp 的第五个参数和 publish_computer_app 的 env 参数。

GET 控制面只显示 envKeys，变量使用与电脑 ID 绑定的 AES-GCM 密文存储。节点通过标准输入传递配置，应用启动前移除临时文件；构建子进程不继承运行变量。日志采集屏蔽原始值，但不能防止程序主动泄露、拆分或编码秘密。仅把秘密交给可信代码。静态站点不把运行变量写入客户端文件。

## 自定义域名

使用独立于登录站点和平台应用后缀的专用域名。API、运行节点和入口统一设置 SHADOW_APP_CUSTOM_ZONES（逗号分隔）。默认关闭自定义域名。仅允许其严格子域，例如配置 customers.example.org 后可绑定 blog.customers.example.org。每台电脑一个别名。所有操作均提交 `{"generation":2,"domain":"blog.customers.example.org"}`，generation 是当前 appGeneration。

| 请求 | 行为 |
| --- | --- |
| PUT /api/cloud/computers/:id/app/domain | 申请绑定，返回 name、challenge、verifiedUntil。按提示为 _shadow.域名 添加值为 challenge 的 TXT 记录，为域名添加指向 app.domain 的 CNAME。 |
| POST /api/cloud/computers/:id/app/domain | 检查 TXT 证明并排他绑定。无匹配证明返回 422，冲突或代次过期返回 409。成功后可在新域名按需签发 HTTPS。 |
| DELETE /api/cloud/computers/:id/app/domain | 删除绑定并停止别名路由，平台分配的域名保持有效。 |

保留 TXT 记录。验证租期 24 小时，剩余 12 小时内运行节点会尝试续期。过期未续期时停止别名路由。未验证域名不能申请证书。已签发的证书不会因解绑而立即吊销。TypeScript 提供 bindComputerDomain、verifyComputerDomain、removeComputerDomain，Python 提供 bind_computer_domain、verify_computer_domain、remove_computer_domain，参数依次为电脑 ID、代次、域名。

## 进程失联和发布空间

迁移 0141 后，物理容量遵循[宿主机统一预算](cloud-control.md#宿主机统一预算)。SHADOW_APP_SLOTS 约束项目数，另允许一个并行候选版本。两代都要成功预留实际 CPU、内存和内存盘。新容器自带独立的 22 秒看门狗。协调器只有在数据库续租成功后才给相应容器续期，丢失控制权时容器自动退出。退出后由下一次协调读取日志并清理。升级前已启动的应用需要重新发布以启用看门狗。回环代理、证书服务不需要 Docker 权限。
