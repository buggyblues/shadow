# 云电脑交互访问

从 Ninoid Desktop 或 Web 的「电脑」列表打开云端电脑。终端、远程桌面、浏览器和文件管理器使用同一 Linux 容器与 `/work` 工作区。应用正式发布后由独立服务运行。开通开发盘的电脑额外拥有专属的 `/projects`。只允许该次租约的独立挂载导出，来宾看不到底层磁盘文件、Docker socket 或 Harness 状态卷。平台不向来宾注入模型密钥、Bot 凭据或租约令牌。

## 部署

1. 应用当前数据库迁移，按[控制面文档](cloud-control.md)启动 API、RustFS。API 需设置 SHADOW_SANDBOX_USERS、SHADOW_SANDBOX_CODE_USERS、SHADOW_ACCESS_USERS。使用逗号分隔的用户 UUID。仅旧版托管会话需要 SHADOW_HARNESS_USERS。
2. 每个宿主机使用同一数据库、工作区桶与存储配置。运行交互网关，使用不可变镜像 ID。在仓库根目录执行下列命令。

```sh
docker build -t shadow-computer-access:local apps/cloud/images/computer-access
export SHADOW_ACCESS_IMAGE="$(docker image inspect shadow-computer-access:local --format '{{.Id}}')"
export SHADOW_ACCESS_USERS="$USER_UUID"
export SHADOW_ACCESS_PORT=3710
export SHADOW_ACCESS_SLOTS=1
docker info --format '{{.ID}}'
pnpm --filter @shadowob/server cloud:access
```

3. 在 API 端配置 SHADOW_ACCESS_ROUTES，再启动 API。值为 JSON 对象，键是上一步输出的 daemon ID，值是浏览器可访问的网关 WebSocket URL。单机开发可用 `{"实际的 daemon ID":"ws://127.0.0.1:3710/access"}`。远程环境使用 `wss://gateway.example.org/access`，每个节点固定路由到对应网关。网关只监听回环接口，在本机反向代理终止 TLS，透传 Upgrade、Connection 和 Sec-WebSocket-Protocol。不要记录子协议头、票据或认证头。空路由表默认关闭功能。
4. 独立电脑按实例规格分配 CPU、内存与工作盘，默认 1 核、1536 MiB 内存和 512 MiB 工作盘。每台独立电脑最多 256 个进程和线程，旧版 Harness 交互会话保持 128 个。启动器检测到进程和线程总额度低于 256 时会拒绝启动 Chromium，避免影响终端与文件操作。两种容器的 `/tmp` 均为 128 MiB。网关默认允许 1 台并发电脑，最多 64 台，每台最多 12 个通道。独立电脑与 Harness 共用宿主资源预算。

## 从 Ninoid Desktop 排查入口

在项目侧栏选择「电脑」，打开一台云端电脑。若只有「查看文件」，按以下顺序检查。保持当前账号和项目，不要用全局放行替代排查。

1. 用当前会话查看 `GET /api/v1/me/permissions`。核对 `grants.computers`、`sandbox`、`code`、`launch` 和 `computerWorkerOnline`。核对 API 和交互进程的用户范围。能打开应用只代表应用访问链路可用。
2. 查看 `GET /api/cloud/computers` 的 `canLaunch`、`canAccess` 与目标电脑的 `runtime`。检查 `cloud_access_nodes` 公告是否过期、节点的 Docker daemon ID 与 `SHADOW_ACCESS_ROUTES` 的键是否一致，以及预算是否可用。`runtime=null` 且已具备启动条件时，直接点「启动桌面」创建运行环境。
3. 已有实例需同时满足 `desired=running`、`status=ready`、`ready=true`。从「进入桌面」或「打开终端」发起访问，验证签发返回 201、WebSocket 升级返回 101。核对代理的 Origin、路径和 Upgrade 转发。只在本机开发或受控 SSH 隧道两端使用回环地址，公网入口必须使用 WSS。不要直接暴露 VNC、Docker 或浏览器调试端口。
4. 在终端执行 `pwd`，已开通开发盘时为 `/projects`，其他电脑为 `/work`。用文件侧栏和桌面打开 `/work` 中的同一份测试文件，验证切换、返回、重新进入和休眠唤醒。确认没有打开的通道后再检查空闲休眠。已发布的独立应用在桌面休眠期间仍应按各自权限提供服务。

### 与 Compose 同机部署

默认安装只提供存储。启用交互桌面时，使用与应用相同的提交构建桌面镜像和工作进程。以下说明适用于单台 Linux 主机、默认的 Ninoid Compose 项目和一个标准规格名额。

1. 在构建机的仓库根目录执行 `sh apps/cloud/deploy/package-access.sh <新目录>`，将完整产物发送到同版本服务器。镜像使用上面的构建命令，保留不可变的镜像 ID。
2. 在服务目录创建仅运行用户可访问的 `access-wire` 目录（0700）。在 `ops-data/desktop-users` 写入明确批准的用户 UUID，以英文逗号分隔，权限 0600。这个文件同时限定交互节点和监控的预期名单。没有名单时监控仍会拒绝计算授权。
3. 使用有 Docker 权限的专用运维用户，以 Node 24 启动 `node access-node.mjs <服务目录的绝对路径> <镜像 ID>`。工作进程使用内部存储网络。进程只监听私有的 `access-wire/access.sock`，网关只读挂载该目录。由宿主服务管理器负责重启，停止时至少等待 40 秒让会话保存完成。重建存储容器后要重启工作进程以更新内部地址。不要将 Docker socket 交给对外服务或来宾。
4. 在站点环境将 `SHADOW_ACCESS_DIRECTORY` 指向以上套接字目录，三个计算授权列表均设为已批准的 UUID，并设置 `SHADOW_ACCESS_ROUTES` 为从本机 daemon ID 到 API 域名下 `wss://<API_HOST>/access` 的映射。发布匹配的账号服务和网关。不要附加应用托管或 Bot 运行授权。
5. 验证浏览器与安装包中的登录账号可以启动桌面、访问终端、返回详情和休眠，未授权账号只能使用存储。探针会同时校验授权、路由和节点租期。下线时先正常休眠并检查保存结果，再撤销名单、路由和计算授权，最后停止进程。

### 代理日志

WebSocket 使用 `Sec-WebSocket-Protocol` 传递一次性票据。握手被拒时，反向代理的错误日志也可能记录请求头。以下为已在 Caddy 2.11.9 验证的全局配置示例，合并到现有全局选项块。若启用站点访问日志、跟踪或外层负载均衡，也要逐层配置等效过滤。参见 [Caddy 全局日志](https://caddyserver.com/docs/caddyfile/options#log)和[日志字段过滤](https://caddyserver.com/docs/caddyfile/directives/log)。

```caddyfile
{
 log default {
   format filter {
     wrap json
     fields {
       request>headers delete
       request>uri delete
       resp_headers delete
     }
   }
 }
}
```

上线前用隔离测试账号完成一次连接，再用同一张已消费的票据重试。确认第二次没有升级到 101，逐层检查新增错误和访问记录。检查工具只返回命中数量，不打印票据、请求头、完整 URI 或 Cookie。

## 远程桌面与离线浏览器

登录后显示 Ninoid 壁纸和居中 Dock。点击 Nino 打开应用列表，点击蓝色文件夹在 Nautilus 中打开个人开发盘 `/projects`，未开通时打开 `/work`。文本编辑器、终端和 Chromium 按需启动。左上角的红、黄、绿按钮分别用于关闭、最小化和最大化。最小化后再次点击 Dock 图标可恢复原窗口。右键桌面会打开同一个应用列表。桌面不会在工作区中创建示例文件或配置目录。

默认镜像包含 Chromium 和中日韩字体。点击 Dock 的浏览器或在 Web Terminal 中运行 `browser`，离线时默认打开 `/work/` 目录，避免自动执行工作区里的 HTML。启用[受控公网 HTTPS](#受控公网-https) 后打开新标签页。关闭浏览器构建选项或进程额度低于 256 时，菜单和 Dock 隐藏浏览器。

[桌面会话](../../apps/cloud/images/computer-access/desktop/session)使用 Openbox、picom 的 XRender 后端、tint2 和独立的 D-Bus 会话。TigerVNC 固定为 1280 × 800，更新上限为每秒 24 帧，实际刷新率取决于画面变化和链路。X11 使用每次启动生成的授权文件并关闭 TCP。RFB 的 5900 端口仅监听交互容器的回环地址，必须通过持有有效票据的交互网关访问，禁止映射到宿主端口。

先更新交互网关，再为新实例指定镜像 ID。网关会将连续刷新、Fence 和 noVNC 的剪贴板能力声明识别为观看流量。实际剪贴板内容、键盘和鼠标仍按桌面控制权处理。回退时可以让新实例使用原镜像 ID，已运行的电脑应先完成工作区同步再正常退出。

在文件管理器上传 `index.html` 后，运行 `browser /work/index.html`。要访问同一台电脑的多文件应用，可在一个终端启动服务，再在另一个终端打开浏览器。

```sh
python3 -m http.server 8080 --bind 127.0.0.1 --directory /work
browser http://127.0.0.1:8080/
```

- 离线时启动命令接受工作区内文件和回环 HTTP 地址，端口为 1024–65535，保留 5900 给 VNC。浏览器可以执行页面脚本。请只打开可信文件，页面可能访问容器内的其他本机服务。
- 独立电脑使用 `--network=none`、只读根文件系统、非特权用户、零能力及 `no-new-privileges`。带 Chromium 的镜像需要宿主支持非特权用户命名空间。网关使用[专用 seccomp 配置](../../apps/cloud/images/computer-access/chromium-seccomp.json)，在 Moby 默认规则上为浏览器沙箱增加受限的命名空间操作和 `chroot`，适用范围是整个交互容器。部署网关时须保留该文件。浏览器不开放调试端口，CUA 通过同一 X11 桌面执行截图和输入。
- 默认浏览器配置和缓存保存在临时目录。需保留的下载可保存至个人开发盘。需要在「文件」中使用时保存至 `/work` 并等待同步。休眠或停止后页面进程会退出。若需保留允许保存的登录数据，请在关机时单独开启[保留个人登录](#可选节点策略)。
- 网关对交互容器设置 `--ulimit core=0:0`，避免终端断开时进程转储进入工作区快照。升级时先部署网关和 seccomp 文件，再启用新镜像。
- 仅需基础桌面时，构建 `docker build --build-arg BROWSER=none -t shadow-computer-access:basic apps/cloud/images/computer-access`，将网关指向新镜像 ID。终端、VNC、文件和端口原样可用。镜像标签 `shadow.browser` 标识 `chromium` 或 `none`。

### 可选节点策略

默认使用离线、临时桌面。以下设置仅在独立电脑启动时读取，变更策略需回收原租约并重新启动。所有可接管节点必须使用一致的策略与密钥。

- 固定目标策略通过 `SHADOW_COMPUTER_EGRESS` 指定，以电脑 UUID 为键。每项包含 `userId`（所有者 UUID）、`destinations`（精确域名到专用公网 IPv4 的映射）、`bytes`（本次运行双向累计字节上限，最多 1 GiB）。容器仍只有回环网卡。Chromium 和 HTTPS 客户端经 `127.0.0.1:3128` 发起 CONNECT，网关只连接固定 IP 的 443 端口。最多 8 个并发连接、4096 次请求、30 秒空闲超时。网关不解密 TLS，无法验证隧道内的域名、协议或路径；禁止配置共享 CDN、开放代理和内部服务地址。失租、超额或进入排空状态会关闭通道。
- [保留个人登录](../../apps/cloud/deployment.md#保留个人登录)由账号本人在关机时通过 [private-home](harness-hostings.md) 开启或关闭。应用完整迁移（开发盘需要 `0187` 和 `0191`），接入进程单独配置 `SHADOW_PRIVATE_HOME_KEY_FILE`。私有数据在工作区之外加密保存，约每 30 秒尝试提交一次。正常重启或关机等待浏览器写盘。只允许[指定浏览器数据和 CLI 凭据文件](../../apps/cloud/images/computer-access/home.py)，上限 24 MiB、2048 个文件。超限、文件异常或验证失败须排查，禁止覆盖有效副本。关闭并清除或销毁电脑删除在线副本。服务方会话须自行撤销。
- 保留登录态或已开通开发盘的电脑禁用 Bot 工作区、桌面和页面工具。普通桌面通过 `page` 提供 `tabs`、`activate`、`inspect` 和 `focus`，仅返回受限控件信息。调试管道不监听 TCP。移动、双击、滚动、拖拽和 Unicode 输入共用桌面控制权；Unicode 粘贴会覆盖并清空原剪贴板。
- 镜像内置 Git、Node.js、Python 和 venv。`/tmp` 始终是临时目录。`/scratch` 在普通联网电脑上是临时盘，在已开通开发盘的电脑上指向 `/projects`。

## 开发盘与登录

已配置[个人开发盘计划](../../apps/cloud/drive/README.md#分配与检查)的账号，新建独立交互电脑时自动申请。创建和预留在同一事务完成。名额耗尽返回 409 `drive_limit`，没有可用的兼容节点或容量不足返回 409 `drive_unavailable`。未配置计划的账号沿用原来的工作区。已有电脑需要由运维停机开通。

本人启动桌面后打开「电脑 → 概览 → 开发盘 → 在终端打开」，或者从桌面 Dock 打开文件管理器。终端和桌面默认进入 `/projects`。可以把大型仓库、`node_modules`、`.venv`、编译产物和工具链放在这里。`npm install -g` 和 Python 的用户包使用 `/projects/.tools` 下各自的目录。休眠、重启和关机保留文件、目录、权限和链接。系统根分区仍为只读，进程、终端历史、任意 HOME 文件与桌面窗口不会完整保存。

`GET /api/cloud/computers` 中已有的 `computers[].runtime` 增加可选字段 `drive`。这是上一份确认记录，包括逻辑用量、条目上限和扩展登录的授权状态。未开通时省略。后台计数不会回传文件名、盘标识、密钥、节点路径或凭据。`pending: true` 表示已预留，首次有效的节点租约会生成密钥和磁盘。等待 `pending: false` 和桌面就绪后再写入。不要把 `spec.diskMiB` 当作开发盘容量。

```json
{
  "capacityMiB": 4096,
  "usedBytes": 343303119,
  "entries": 74043,
  "maxEntries": 400000,
  "savedAt": "2026-12-28T00:00:00.000Z",
  "extendedLogins": false,
  "pending": false
}
```

| 操作 | 确认条件 |
| --- | --- |
| `POST /api/cloud/computers/:id/actions` 的 `sleep`、`stop`、`restart` | 使用当前 `generation`。202 只表示已接受。等待旧租约结束和 `stopped`，或等待新一代 `ready`。`save_failed` 时修复后重试 |
| `destroy` | 已停机、无活动租约或阻塞任务。带盘电脑须同时提交 `{"action":"destroy","generation":8,"deleteDrive":true}`。缺确认返回 409 `drive_confirmation_required`，过期代次返回 409。删除电脑和私有盘的在线密钥绑定，保留工作区。归档清理见[运维手册](../../apps/cloud/drive/README.md) |
| `private-home` | 本人停机后明确选择「重启后保留登录」。旧授权不会自动扩大范围。已有登录的电脑可点「同时保留 Git、npm 等登录」，再次确认 `retain` 保留旧检查点。启用后可恢复指定浏览器和 CLI 记录，包括 Git、npm 支持的凭据。关闭清除在线登录副本，用户自行写入开发盘的内容需自行清除 |
| 文件票据、项目授权、Bot 和应用 | `files` 仍只访问 `/work`。电脑的开发盘不会出现在项目快照、Bot 容器和已发布应用中。使用者可主动将交付文件复制到工作区。已开通开发盘的电脑禁止授予 Bot 工作区或桌面权限 |

使用同一账号初始化的 SDK 操作电脑。下面仅唤醒已休眠的电脑，`pc` 取自本人的电脑列表。

```ts
if (pc.runtime?.drive && pc.runtime.desired === 'sleeping') {
  await client.controlManagedComputer(pc.id, {
    action: 'wake', generation: pc.runtime.generation,
  })
}
```

```python
runtime = pc.get("runtime") or {}
if runtime.get("drive") and runtime["desired"] == "sleeping":
    client.control_managed_computer(pc["id"], runtime["generation"], "wake")
```

上例 Python 使用 `ShadowClient`。`ShadowPlatformClient` 的第二个参数是完整的命令字典。仅在前端获得用户对删除开发盘的明确确认后，才向 `ShadowClient` 传 `delete_drive=True`，或在 TypeScript 和平台命令中传 `deleteDrive: true`。开通、备份、校验和恢复仅供[节点运维](#节点运维)执行。

### 节点运维

开发盘需完成 `0187`、`0191` 迁移。节点准备、计划分配、备份校验与离线恢复统一见[开发盘运维手册](../../apps/cloud/drive/README.md)。销毁电脑时单独确认开发盘回收，工作区和备份各有独立的保留策略。

`pending: true` 表示预留已计入容量，目标节点尚未完成初始化。返回 `drive_unavailable` 时检查节点路由、访问许可、预算和空闲容量。`drive_limit` 表示本人的盘数已达上限。

## 受控公网 HTTPS

**使用**　在已获准的电脑中选择「进入桌面」，从 Dock 打开 Chromium，直接输入 `https://www.python.org/`。通过「打开终端」或桌面终端使用 Git、npm、pip 和支持环境代理的客户端。下例在全新会话运行，无需改系统代理、获取管理员权限或输入平台密钥。

```sh
cd /scratch
git clone --depth=1 https://github.com/octocat/Hello-World.git
git -C Hello-World pull --ff-only
npm install --ignore-scripts --no-audit --no-fund is-number@7.0.0
node -e "console.log(require('is-number')('42'))"
python3 -m pip install --no-cache-dir idna==3.11
python3 -c 'import idna; print(idna.__version__)'
```

已开通开发盘时，这些命令写入持久目录，重启后无需重装。未开通时，`/scratch` 为个人可执行临时盘（128 MiB，计入电脑内存）。两个交互终端共用 Python 用户目录与 npm 全局前缀。npm 项目依赖仍装在当前项目。临时盘用户应将代码和锁文件保存到 `/work`，等待同步完成，重启后在临时盘还原依赖。只在确认文件总数、体积及链接符合[工作区限制](#文件与运行状态)后才直接在 `/work` 克隆。Git 持久化远端 URL，禁止在其中写入凭据。此策略不授予软件包系统级安装权限。

**部署**　先按本文开头准备交互基础镜像、账号白名单、工作区、路由和网关。在 Linux 节点运行以下步骤。使用与主机和镜像匹配的架构、libc 及同一版本的 Rust 程序。使用 `./cloud build` 或校验过的交付包，二者均重映射构建路径。这里只给受信的交互网关设置策略，禁止向容器注入管理员环境。

```sh
# 从仓库根目录开始。使用已解压的交付包时，改为在包根目录设置
# export SHADOW_EGRESS_BIN="$PWD/bin/ninoid-egress"，跳过源码编译。
cd apps/cloud/compute
./cloud build
export SHADOW_EGRESS_BIN="$PWD/target/release/ninoid-egress"
./cloud network-image shadow-computer-access:local shadow-computer-access:net
export SHADOW_ACCESS_IMAGE="$(docker image inspect shadow-computer-access:net --format '{{.Id}}')"
```

将 `SHADOW_EGRESS_BIN` 设为受信目录下的绝对路径，文件须可执行且组及其他用户不可写。指定上面输出的镜像 ID。`SHADOW_COMPUTER_EGRESS` 以电脑 UUID 为键，并校验所有者 UUID。以下仅示意结构，UUID 和文档网段都要替换。**上线前必须在 `denyCidrs` 填入实际宿主公网映射、集群与管理面 VIP、业务网段、经公网地址路由的内部服务及云商特殊地址**。网关会补充节点当前的本机 IPv4 接口网段，无法从网卡推断 NAT、负载均衡入口或外部路由。配合独立出口防火墙、专用 DNS 和独立低权限运行身份，按节点分发策略。无法确定边界时维持离线。

```json
{
  "470d15e3-e64b-465c-980a-ea00803ec002": {
    "userId": "c54d18ed-506f-4bde-9955-9abeb616c0bd",
    "mode": "public-https",
    "bytes": 536870912,
    "denyCidrs": ["203.0.113.25/32"],
    "denyDomains": ["admin.example.org"]
  }
}
```

- 交互网关沿用 `SHADOW_ACCESS_USERS` 和电脑租约。仅适用于独立电脑。缺少该电脑或本人授权时保持离线。声明出网后，程序、镜像或启动握手失败会拒绝启动该实例。更新或撤销配置时，先保存工作区并停止目标电脑，排空对应网关、更新环境并重启，随后按需启动电脑。仅编辑配置文件不会撤销现有进程。
- `denyCidrs` 接受 1–128 个 IPv4 CIDR，`denyDomains` 接受最多 128 个小写域名，匹配该名称及其子域。仅允许以域名连接公网 IPv4 的 TCP 443。公网明文 HTTP、IP 字面量、SSH、UDP、仅 IPv6 的站点、任意端口和公网入站均未开放。容器仍使用 [Docker 的 none 网络](https://docs.docker.com/engine/network/drivers/none/)。回环上的开发服务沿用原有访问规则。
- 宿主 Rust 中继通过 `docker exec` 的标准流接收 [HTTP/2 CONNECT](https://www.rfc-editor.org/rfc/rfc9113.html#section-8.5)，宿主无新增监听端口。宿主复查域名、端口、系统解析器返回的所有地址及首个 TLS ClientHello 的 SNI，只拨经本次检查的数字地址。明文站点和不支持代理的客户端无法通过该出口。中继不签发证书、不解密内容，站点证书由客户端验证。域名拒绝列表无法识别加密内层目标、转发站点及 DNS 名称中携带的数据。
- 单台电脑每次启动最多 16 条并发隧道、每秒窗口 32 个新请求、累计 8192 个中继请求。无传输进展 45 秒断开。`bytes` 按双向隧道传输累计，含 TLS 握手，最多 1 GiB。本例为 512 MiB，重建实例后重新计数。跨启动的预算与计费需要额外账本。中继拒绝一般返回 403（地址、端口、解析或策略）或 429（并发、速率、流量或次数上限）。握手或超额中断也可能表现为连接关闭。先查账号、租约、出口组件和额度，无需关闭客户端证书校验。
- 独立 Bot 执行器和已发布应用沿用各自策略。工作区授权不会新增终端或浏览器权限。能在这台电脑内执行代码或接管桌面的主体可使用同一出口，连网前须核对其访问范围和程序来源。保留登录态的限制不变。

**复测**　在有权限的 Linux 测试节点设置 `SHADOW_EGRESS_BIN`、`SHADOW_TEST_NETWORK_IMAGE`（上面的 sha256 镜像 ID）、`SHADOW_TEST_NETWORK_DENY_CIDRS`（实际网段，逗号分隔）及 `SHADOW_TEST_PUBLIC_HTTPS=1`。从仓库根目录运行 `pnpm --filter @shadowob/server exec vitest run __tests__/computer-network.integration.test.ts`。测试访问 npm 和 Python 官网，只创建并回收两台临时电脑，检查不同所有者、独立禁用规则、无直连、超额、并发与撤权。仅设置 `SHADOW_EGRESS_BIN` 时可单独复测中继的续期与超时退出，无需 Docker 或公网。真实 Desktop 及工作区恢复另见 [开发环境和访问权限](../decisions/rfc-0002-machine-connector.md#开发环境和访问权限)。

## POST /api/cloud/computers/:id/access

签发票据时，Ninoid 网关使用[同源设备会话](platform-services.md#工作区和计算权限)，独立通用虾豆 API 也支持用户 Bearer 认证。GET /api/cloud/computers 的 canAccess 表示账号和路由配置允许交互，具体实例还须处于 ready、拥有有效租约和匹配的网关。

| 请求 JSON | WebSocket 数据 |
| --- | --- |
| `{"mode":"terminal"}` | 发送文本 JSON `{"input":"ls\n"}` 或 `{"cols":100,"rows":32}`，接收 PTY 二进制输出 |
| `{"mode":"files"}` | 发送文件操作 JSON，按顺序返回文本 JSON |
| `{"mode":"desktop"}` | 双向 RFB 二进制数据，适配 noVNC |
| `{"mode":"port","port":8080}` | 每个连接对应到交互容器 127.0.0.1 的一条双向 TCP 字节流 |
| `{"mode":"preview","port":8080}` | 请求容器内 HTTP 服务的 GET /，单次返回 `{"html":"…"}`，只接受 200、UTF-8、最多 1 MiB |

返回 201 和 `{url,protocol,expiresAt}`。票据有效期 30 秒，只能兑换一次。请求体禁止额外字段。应用端口范围为 1024 到 65535，保留桌面端口 5900。禁止自定义目标主机。无效参数返回 400，权限不足返回 403，实例不可用、无路由或未使用票据达到 32 张时返回 409。工作区加载失败、并发上限或凭证失效时网关关闭连接。重连必须申请新票据。

```ts
const grant = await client.createComputerAccess(computerId, {mode: 'terminal'})
const socket = new WebSocket(grant.url, ['binary', grant.protocol])
socket.binaryType = 'arraybuffer'
socket.onopen = () => socket.send(JSON.stringify({input:'pwd\n'}))
```

Python SDK 调用 `client.create_computer_access(computer_id, "port", port=8080)`。使用返回的 URL，按顺序发送 binary 和 protocol 两个 WebSocket 子协议。网关选择 binary，凭证不进入 URL。

## 文件与运行状态

首次连接从持久工作区的最新版本加载 /work。工作区总输入受现有 256 MiB 传输上限保护。交互副本和托管 Harness 通过[共享工作区](workspace-apps.md)同步。文件操作使用相对路径，根目录传空字符串。工作目录不允许通过符号链接跨目录访问。

- list 返回 items 数组，每项含 name、folder、bytes，最多列出 1024 项。mkdir 创建目录。delete 删除文件或空目录。
- read 返回 data 字段，write 使用 data 写入新文件，内容均为 Base64。每个 WebSocket 文件最多 1 MiB。大文件在 Web 中先同步再走工作区 HTTP 接口，受工作区 256 MiB 总量限制。修改成功返回 `{"ok":true}`，失败返回 `{"error":true}`。
- 「同步工作区」合并本地与远端改动。详情与冲突处理见[工作区规则](workspace-apps.md)。在 /work 中删除文件也会同步到新版本。
- 独立电脑由网关提前启动，关闭标签页后保持运行。网关每 5 秒上报预算与授权，节点公告有效期 15 秒，实例租约有效期 24 秒，每约 1.5 秒复核。每台 Docker 主机仅运行一个交互网关，配置 SHADOW_ACCESS_SLOTS。与 Harness 共用 CPU、内存和运行盘预留账目，两个进程应设置相同的预算。网关的 Docker ID 必须存在于 API 的 SHADOW_ACCESS_ROUTES。
- 脱离网关或凭证失效时关闭会话。旧版依赖 Harness 的交互容器在断开 60 秒后回收，最长运行 1 小时。工作区每秒尝试同步。修改回执仅表示本地写入，关闭前可发送 `{"op":"sync"}` 检查持久化结果。休眠、重启时保存 `/work` 文件，个人开发盘独立提交。进程和临时目录不保留。

## 预览与本机转发

在 Web Terminal 启动应用，例如 `python3 -m http.server 8080 --bind 127.0.0.1`。切换到应用预览，输入 8080。页面在无脚本、无同源权限的沙盒中显示静态首页，外部资源被禁用。

如需多文件应用、脚本或 WebSocket，请在本机仓库根目录设置 SHADOW_API_URL 和 SHADOW_ACCESS_TOKEN（用户令牌），执行以下命令。最后两个参数分别为远程和本地端口。每个本机连接单独申请访问票据。命令仅监听 127.0.0.1，按 Ctrl+C 关闭。本机其他进程也能访问这个临时端口，使用后及时关闭。

```sh
pnpm --filter @shadowob/server cloud:forward "$COMPUTER_UUID" 8080 18080
```

打开 `http://127.0.0.1:18080`。交互容器只有回环接口，开启 HTTPS 出口也不向公网发布服务。

## 本机端到端验收

预先构建上面的默认交互镜像，并在本机准备 `postgres:18.6-alpine` 和 `rustfs/rustfs:latest`。选择已授权的本机 Unix Docker socket，在仓库根目录执行以下命令。

```sh
python3 -B apps/cloud/images/computer-access/test_browser.py
python3 -B apps/cloud/images/computer-access/test_desktop.py
pnpm --filter @shadowob/server exec vitest run __tests__/computer-access.test.ts
pnpm --filter @shadowob/sdk build
export DOCKER_HOST="$(docker context inspect --format '{{.Endpoints.docker.Host}}')"
unset DOCKER_CONTEXT
NINOID_LOCAL_WORKERS=1 NINOID_LOCAL_BROWSER=1 node apps/cloud/testing/local-recovery.mjs
```

[恢复验收](../../apps/cloud/testing/local-recovery.mjs)会创建专用数据库、对象存储、测试账号和两个独立的网关进程。测试专用的 PostgreSQL 和 RustFS 目录分别使用上限 192 MiB 和 128 MiB 的临时内存盘，贯穿两次调度，退出时一并清理。可通过 `NINOID_LOCAL_ACCESS_IMAGE`、`NINOID_LOCAL_POSTGRES_IMAGE`、`NINOID_LOCAL_RUSTFS_IMAGE` 指定本地已有镜像。默认不拉取镜像，不连接线上服务。

设置 `NINOID_LOCAL_BROWSER=1` 会先在空白临时桌面执行 [CUA 验收](../../apps/cloud/images/computer-access/verify_cua.py)：验证文件管理器从 Dock 打开、最小化和恢复同一窗口，确认工作区保持为空，再用工具写入并打开 HTML，截图核对颜色，点击输入框、键入文字并按回车，再验证变色、渲染进程沙箱和监听端口。

[浏览器用例](../../apps/cloud/images/computer-access/browser.test.mjs)通过文件、终端和桌面票据打开工作区页面，核对 RFB 像素和点击后本机应用的响应，检查进程隔离及唤醒和失联接管后的文件。冷启动后确认上次会话的浏览器配置已清空，再从恢复的文件重新打开页面。省略 `NINOID_LOCAL_BROWSER` 可只运行恢复验收。两个网关共用同一本机 Docker 引擎，跨物理机切换需要单独验收。
