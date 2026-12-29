# Ninoid Cloud · 云电脑与托管运行时

Ninoid Desktop「电脑」入口的个人开发盘使用 [Rust 挂载服务](../drive/README.md)和 [`runtime.drive`](../../../docs/api/computer-access.md#开发盘与登录)，项目目录是 `/projects`。下文 `NINOID_TRUSTED_LOCAL_DISK` 与 `homeUsage` 属于独立计算运行时的专属节点实验，两套磁盘格式和运维命令不得混用。

[RFC 0002](../../../docs/decisions/rfc-0002-machine-connector.md) · [接口与双语言 SDK](../../../docs/api/compute.md) · [样本与复算](evidence/README.md)

**托管 Ninoid Bot**　请从项目的「创建 Bot」选择云电脑和原生执行器，参见[原生托管接口与 SDK](../../../docs/api/harness-hostings.md)。本页的 `bot.*` 是独立运行消息程序的实验接口，使用不同的身份、任务协议与计量。

在普通 Linux VM 上运行一套隔离的开发集群。Rust Controller 提供同源管理台、HTTPS 和 WSS，Rust Scheduler 选择节点并按租户权重派发任务，Node Manager 连接本机 Docker，Guest 在容器中执行已登记工具。PostgreSQL 保存授权、电脑、任务、文件、快照、事件和计量，数据库事务保证一次预留只被占用一次。默认只监听回环地址。每个私有目录代表一个调度域。

**开发状态**  当前使用一台普通 Linux VM 做验收。已验证有界工作区、受信独占开发盘、常驻服务、受控 Agent 作业、真实终端与桌面、独立 Bot 进程和私有应用发布。排空、撤权和取消都可能影响运行中的任务，先在独立开发目录验证。新协议独立交付，不迁移旧 demo 的数据、凭据或路由。平台账号、设备接入与支付尚未接通。不要开放公共共享节点，也不要把实验夹具部署到生产环境。

### 选择要运行的资源

用户提供程序或指定外部服务。Ninoid Cloud 不内置通用 Agent，也不随实例提供模型或第三方账号。自研控制面与执行基础设施使用 Rust。Python 和 JavaScript 是用户提交的程序可选择的语言，具体可用性取决于 Guest 镜像。

| 手里的东西 | 使用入口 | 运行和数据边界 |
| --- | --- | --- |
| 能按行收发 JSON 的 Bot 或个人助理（PA） | **托管概览 → 发布 Bot**，或 `bot deploy` | 程序按协议回应就绪与消息。每个会话独立提交状态和回执。不会把模型密钥传给程序，也没有通用出网 |
| 静态页面、HTTP 应用或 HTTP 形式的助理服务 | **托管概览 → 发布应用**，或 `app deploy` | 默认项目私有，动态服务监听 `127.0.0.1:$PORT`。验活后切流，应用进程内数据需另做持久化安排 |
| 需要终端、桌面、持久目录或自定义进程的项目 | **云电脑** | 先检查系统、依赖与网络限制。仅在电脑里启动的进程随该电脑停机。需要与电脑解耦时从快照另行发布 |
| 已由第三方运行的 PA | 在自己拥有的私有项目中使用 **Studio → Bot → 创建 Bot → 连接个人助理** | 连接、试发与撤销由 Studio 管理。运行时间和模型计费归原平台，不分配计算实例 |

Bot 和应用都能在空项目里[直接发布](#在没有云电脑的项目中运行-bot-和应用)。发布只接受明确选择的文件，不继承电脑环境或凭据。控制台一次载入一个 UTF-8 入口文件，文件名和内容合计上限 96 KiB。程序编辑器初始为空，点击“载入示例代码”可以查看协议样例。私密信息不要写入代码。多文件清单使用 CLI、SDK 或从快照选择文件。详见[发布协议与 SDK](../../../docs/api/compute.md)。

## 选择部署路径

- 在虾豆仓库根目录执行 `pnpm install --frozen-lockfile`，再进入 `apps/cloud/compute`。`build.rs` 校验 `viewer-libs.txt` 中锁定的 xterm.js 与 noVNC 文件摘要，浏览器连接时从本机加载模块，不访问第三方 CDN。缺少这些依赖时 Cargo 会警告并生成无图形查看器的版本。打包需要全部文件，也可用 `NINOID_WEB_LIBS` 指向包含这两份已安装依赖的目录。运行包内已附源文件和许可。
- `./cloud build` 和 `./cloud package` 优先使用工作区已安装的 esbuild 0.28.1 合并浏览器桌面模块。可设 `NINOID_ESBUILD` 指定工具绝对路径。`viewer-rfb.sha256` 锁定产物，构建不下载脚本。缺少打包工具时使用原始模块，设置 `NINOID_VIEWER_MODULES=1` 可以做同源对照。用 `./cloud --json build-info` 查看 `viewer` 的值（bundle、modules 或 headless）。运行主机无需安装打包工具。
- 在源码目录执行 `./cloud build` 供本机开发。要在其他普通 Linux VM 部署，可从源码目录执行 `./cloud package /absolute/path/ninoid-cloud.tar.gz`。支持 GNU/Linux x86_64 与 aarch64 目标。跨编译要另备对应工具链，显式传入 `x86_64-unknown-linux-gnu` 或 `aarch64-unknown-linux-gnu`。当前仅实测了 x86_64。
- 运行包包含默认构建的两个 Linux 程序、控制台、脚本、镜像定义、`openapi.json`、`API.md`、`build.json`、`SHA256SUMS`、许可证和可编译源码。它不包含数据库、令牌、配置、基础镜像或 FFmpeg 安装包。内网部署需提前准备兼容的数据库和 Guest 镜像。源码目录中的实验模块默认未编入计算服务。
- 部署到空目录，先比对通过可信渠道收到的归档摘要，再执行以下命令。校验和只能检查内容完整性，不能替代发行签名。使用运行包时跳过 `cloud build`。二进制依赖目标系统兼容的 glibc。可在 `source/` 中运行 `cargo build --locked --release --bins` 复查源码。

```bash
tar -xzf ninoid-cloud.tar.gz
cd ninoid-cloud
sha256sum -c SHA256SUMS
./cloud build-info
./cloud preflight --runtime runc
# 已准备目标镜像时可跳过构建
./cloud image
./cloud smoke ninoid-guest:dev
```

`preflight` 不需要凭据或集群目录，只读取本地 Docker 版本、宿主资源与运行时配置。它不能代替真实的 Guest 探针。可用 `--runtime systrap` 检查原生注册，失败返回非零。受支持的 [Docker Engine API](https://docs.docker.com/reference/api/engine/) 范围为 1.41–1.47，与服务端取最高共同版本。Docker CLI 与 Node Manager 使用同一个本地 Unix socket。默认 `/var/run/docker.sock`，可用绝对路径 `NINOID_DOCKER_SOCKET` 指定。不会沿用远程 Docker context。

`smoke` 创建独立目录、专属测试数据库与短期 runc 实例，验证策略、执行、授权范围、文件回滚、Bot 连续消息与重复投递、应用原始响应和用量守恒。成功时只清理自己创建的实例和数据库。中断后按提示检查该目录中的 `dev`，使用 `cloud down` 和 `tools/dispose-test.sh` 进行具名清理。现有集群配置不参与该测试。

## 为 Ninoid Desktop 的交互电脑启用 HTTPS

在 Linux 节点准备好 Ninoid 交互桌面基础镜像。从源码使用 `./cloud build` 生成 `ninoid-egress`，交付包则直接使用 `bin/ninoid-egress`。随后运行 `./cloud network-image shadow-computer-access:local shadow-computer-access:net`。设置交互网关的 `SHADOW_EGRESS_BIN` 绝对路径和新镜像 ID，再按[交互电脑网络策略](../../../docs/api/computer-access.md#受控公网-https)配置电脑、所有者、流量及基础设施禁用网段。没有对应授权时电脑保持离线。此命令只生成可选镜像层，现有 Bot、应用及集群 Guest 的网络权限不变。

## 第一次运行

需要 Linux、Docker Engine 本地 Unix socket、cgroup v2、Bash、flock、OpenSSL、Python 3、GNU 工具及 PostgreSQL 18 容器镜像。从源码编译另需 Rust 与 Cargo。Rust 使用标准库文件锁，建议使用当前稳定工具链。构建机与运行机可分开，二进制及 Guest 基础镜像的架构和 libc 需匹配。不要把 Docker socket 授权给项目用户。代码包不包括密钥或服务器地址。

```bash
cd apps/cloud/compute
export NINOID_CLOUD_HOME="$HOME/.config/ninoid/cloud/studio"
./cloud build
./cloud image
NINOID_NODE_MIB=1408 NINOID_NODE_SLOTS=4 ./cloud init studio 18443
./cloud up
./cloud tenant put local --pool private --allow-runc --machines 10 --cpu 1800 --mem 1408 --pending 64 --active 4
./cloud doctor
./cloud profiles
./cloud -p demo whoami
```

示例按一台至少 2 vCPU 且有足够可用内存的专属开发机编写。示例留出一个槽位供滚动发布。省略设置时默认节点只有 576 MiB 和两个任务槽，租户额度也更低。公共共享环境不可照搬这里的 runc 授权。

`init` 需要全新绝对路径。它创建 0700 目录、仅用于 localhost 的证书、独立数据库卷、控制与调度角色、一个 `private` 池中的受信租户 `local`、专属 runc 节点 `vm1` 和有效期七天的 `demo` 项目凭据。`up` 打印控制台 URL。端口传 0 或省略时启动后读 `address`，重启可能换端口。启动前可设置 `NINOID_CLOUD_BIN` 和 `NINOID_GUEST` 指定预编译二进制，`NINOID_PG_IMAGE` 指定预缓存数据库镜像 ID，`NINOID_GUEST_BASE` 指定已批准的 Debian 兼容基础镜像。可给 `image` 和 `init` 分别传入同一专用标签，初始化后固定镜像 ID。

```bash
./cloud -p demo computer options
./cloud -p demo computer create edit --preset terminal --runtime runc --wait
printf 'Ninoid 云电脑\n' | ./cloud -p demo files put edit story.txt - --key put-01
printf '{"name":"story.txt"}' | ./cloud -p demo task run edit text.stats --input - --key stats-01
# 接管后进入 Guest 内的真实 shell。按 Ctrl+] 断开，随后可重连同一会话。
./cloud -p demo computer hold edit
./cloud -p demo terminal edit
./cloud -p demo computer save edit --wait
./cloud -p demo computer release edit --wait
./cloud -p demo snapshot create edit draft
./cloud -p demo computer sleep edit --wait
./cloud -p demo snapshot restore edit draft --confirm draft
./cloud -p demo computer start edit --wait
./cloud -p demo files get edit story.txt ./downloaded-story.txt
./cloud -p demo computer delete edit --confirm edit --wait
```

打开 `./cloud up` 输出的控制台，在项目身份下也可接管电脑，打开终端或桌面。桌面与终端共享 Guest 的 `/tmp/work`。断开仅释放当前输入通道。`save` 提交工作区并继续接管，`release` 在保存完成后释放控制权并重建实例。遇到保存失败时先修复文件再保存，确需放弃未保存改动才使用 `computer discard edit --confirm edit`。休眠恢复文件，进程和桌面只在原实例仍存活时保留。

### 使用场景模板

控制台优先展示 Linux 的自动化脚本、开发或桌面、应用、Bot、多人游戏房间与 CPU 渲染。仅在已验证的专用节点上提供可执行开发盘。更多环境中可查看其他系统的资源与授权要求。选择模板后可展开操作步骤，模板不会自动运行。

- 可选渲染镜像可用 `NINOID_WITH_BLENDER=1 ./cloud image ninoid-guest:render` 构建。以此镜像初始化一个全新集群，或按下文的受控升级流程更换镜像。节点必须探测到 Blender 和终端才能提供 `render`。接管后执行 `blender -b -t 1 --factory-startup --python-exit-code 1 -P scene.py`，交还后取回 `orbit.png`。
- `game` 提供 `room.py`。保存快照后用应用托管发布该入口。通过 `./cloud -p demo app serve <应用名> --port 0` 打开本机私有入口。两人轮流加 1 到 3，先到 21 获胜。每步带回合编号，重复提交会被拒绝。游戏状态保留在服务进程，重启重置。未开放公网和 UDP。

### 给一段工作选电脑

```bash
./cloud -p demo computer options
./cloud -p demo computer quote --runtime runc --preset terminal --storage-mib 16
./cloud -p demo computer create studio --runtime runc --preset terminal --storage-mib 16 --wait
./cloud -p demo computer select review system.info --computer studio
./cloud -p demo task dispatch review system.info --computer studio --key review-1
./cloud -p demo computer bindings
```

`select` 只预览。第一次派发在成功受理时固定工作地点。解绑使用 `./cloud -p demo computer unbind review --id <绑定 ID>`。有未完成任务时先等待任务结束。控制台会从集群发现当前区域、套餐、内存、存储和价格。报价变更后需要重新确认。自定义脚本需要锁定报价时，给 `quote`、`create` 带上 `--region`、`--offer-version`。报价不扣费。`runc` 示例仅适用于显式允许它的专属租户节点。

```bash
./cloud -p demo computer hold studio
./cloud -p demo ssh studio
# 在 SSH 中先按 Ctrl-b，再按 d。可改用网页或 CLI terminal 接回同一个 shell。
./cloud -p demo computer save studio --wait
./cloud -p demo computer release studio --wait
./cloud -p demo computer get studio
```

主目录启用后，命令行读写的 `$HOME` 在 `/data`。项目文件在 `/tmp/work`。首次打开交互会话后，默认每 60 秒尝试一起保存，断开查看器后仍继续。在详情页可更改间隔，也能用 `./cloud -p demo computer autosave desk --every 300 --version 1`，版本来自 `computer get` 的 `config_version`。先关闭正在写数据库的程序，再手动保存或交还。项目快照和发布只取项目文件。重启和交还会结束进程。SSH 使用已验证的 WSS 和本机 OpenSSH，控制面不暴露主机 SSH 账号。查看[接口说明](../../../docs/api/compute.md)了解会话租约、断线与持久化条件。

### 选工作环境，按需把快照发布成应用

在项目的云电脑列表选择「创建电脑」。空项目直接展示用途卡片和「自定义配置」。列表只显示本项目获准使用的运行时和节点具备的能力。`terminal` 提供 `report.py`，接管后可执行 `python3 -B report.py`，`desktop` 提供 Linux 图形桌面，`media` 支持制作图片预览，`workspace` 用于整理文件。`site` 和 `bot` 分别提供静态首页和 Python 会话示例。默认资源与文件见[配置表](../../../docs/api/compute.md#按用途选择配置)。

以下示例在一个新名字下运行。可以先编辑 `index.html`，接管时请先保存并交还。快照按 UUID 锁定，发布时仅带入入口及明确指定的依赖，删掉电脑后服务仍能独立访问。

```bash
./cloud -p demo computer create webedit --preset site --runtime runc --wait
pin=$(./cloud --json -p demo snapshot create webedit ready |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["snapshot"]["id"])')
./cloud -p demo computer sleep webedit --wait
./cloud -p demo app publish landing webedit "$pin" index.html --runtime runc --version 0 --key first-page --wait
./cloud -p demo app request landing /
./cloud fleet list --kind app
./cloud usage --kind app --hourly-price 0.25
./cloud -p demo app stop landing --version 1 --confirm landing
./cloud -p demo computer delete webedit --confirm webedit --wait
```

需要样式等依赖时重复传 `--include css/site.css`。从 `bot` 预设发布时，先为对应电脑另建快照，再用 `bot publish notes BOT_PC SNAPSHOT_ID notes.py --version 0 --key first-bot --runtime runc --wait`。不需要编辑环境时可直接部署本地文件。

### 在没有云电脑的项目中运行 Bot 和应用

这段可以在 `up` 后单独运行。初始版本为 0，每次部署或回滚携带最新版本号和新幂等键。重试同一请求时使用原键。示例使用 [Bot 程序](examples/notes.py) 与[静态首页](examples/index.html)，自定义动态服务的入口需监听 Guest 内的 `127.0.0.1:$PORT`。

```bash
./cloud -p demo bot deploy notes examples/notes.py --key first --version 0 --runtime runc --wait
./cloud -p demo bot send notes '审阅开场' --session film --key m1 --wait
./cloud -p demo bot receipt notes m1
./cloud -p demo app deploy site examples/index.html --key first --version 0 --runtime runc --wait
./cloud -p demo app request site /
./cloud -p demo app history site
# 在单独的终端执行 ./cloud -p demo app serve site --port 0，打开输出的本地地址。用 Ctrl+C 结束。
./cloud -p demo bot stop notes --version 1 --confirm notes
./cloud -p demo app stop site --version 1 --confirm site
./cloud --json cluster status
# 确认 placed 和 pendingRemoval 已清零后统计整段用量
./cloud usage --hourly-price 0.25
./cloud down
```

`files get` 拒绝覆盖本地文件，校验 SHA-256 后写入 0600 新文件。电脑名在删除后保留墓碑，重复创建示例请换电脑名和操作键。`task run --detach` 返回任务 ID，后续使用 `task wait ID`、`task get ID`、`task cancel ID`。`--json` 便于自动化，传输异常与服务端拒绝均返回非零。客户端等候超时不会主动取消服务端任务，先用原键复查。默认只提交一次。可用 `task run --retries 3` 在收到明确临时拒绝时退避并保留原键。网络结果不明、预算耗尽和授权失败时不自动重试。

## 独占节点的 Linux 开发机

只给互相信任的开发者开放。普通本地卷使用同一块宿主磁盘，没有内核级按卷配额或自动跨主机接管。指定新私有目录启用，保留其他集群的配置。

```bash
export NINOID_CLOUD_HOME="$HOME/.config/ninoid/cloud/dev-lab"
NINOID_TRUSTED_LOCAL_DISK=1 NINOID_NODE_MIB=896 ./cloud init dev-lab 0 ninoid-guest:dev
./cloud up
./cloud tenant put local --pool private --allow-runc --cpu 1500 --mem 768 --machines 3
./cloud -p demo computer options
./cloud -p demo computer create lab --runtime runc --preset development --wait
./cloud -p demo computer hold lab
./cloud -p demo terminal lab
```

在终端使用 `cd "$HOME"` 进入 `/workspace`。这里直接保存代码仓库、依赖和数据库。`/tmp/work` 则在提交后才与 Agent 共享。交还、丢弃会话和项目版本回滚均不会回退开发盘。删除电脑会删除它的卷。`storageMiB` 固定为 0，表示未使用小容量自动保存盘。

```bash
cd "$HOME"
python3 -m venv --without-pip .venv
printf '%s\n' 'exec .venv/bin/python -m http.server 8000 --bind 127.0.0.1' > start.sh
ninoid-service install start.sh
ninoid-service show
```

服务只监听电脑内部。`install` 从普通文件复制最多 32 KiB 的 UTF-8 Bash 脚本，安装即运行。修改原稿后要重新安装。程序应以前台方式运行，按需把日志写到自己的目录并限制大小。`ninoid-service disable` 停止并移除启动项。查看电脑详情中的服务状态、退出码和恢复次数。终端断开后服务继续运行，交还会触发容器更换，休眠时停机，重新启动时从盘中读取脚本。应用需要自行保证幂等和崩溃恢复。

## 控制服务主备进程

已初始化但尚未启动的测试集群可执行 `./cloud up --standby`。启动后用 `./cloud doctor`、`./cloud --json cluster status` 和 `./cloud metrics` 核对节点、调度心跳与两个任期。直接运行二进制的运维使用 `service serve --standby`。从已有运行方式变更前，先安排维护、排空并安全停止。不要并行启动两个监督进程。

此选项使用两个 Controller 候选进程、两个 Scheduler 候选进程、一个监督进程和原有节点管理器。外部地址和证书在子进程接管时保持不变。已建立的连接会中断，重新连接后查询原任务。连接断开不代表任务取消。每次监督进程重新启动时，动态端口可能改变。进程接管不能处理整机或数据库仲裁失效。主库提升必须由数据库运维完成并隔离旧主。

节点完成任务后立即回传。工作提交后，控制面用数据库通知唤醒调度器，调度器通过 Controller 已建立的 WSS 提醒对应节点。消息只有唤醒用途，实际任务仍按节点代次和租约重新读取。丢通知时空闲调度每次最多等 240 ms，空节点最多等 300 ms。不要把这些间隔用作端到端延迟承诺。

## 日常操作

| 目的 | 命令与注意事项 |
| --- | --- |
| 选择集群或身份 | 按集群切换 `NINOID_CLOUD_HOME`，原生 CLI 还接受 `--home`。用 `-p NAME` 或 `NINOID_CLOUD_PROFILE` 选择凭据，默认是本地管理员 |
| 看健康和队列 | `./cloud metrics`、`./cloud status`、`./cloud doctor`、`./cloud cluster status`、`./cloud logs`。纯控制面未注册节点时 doctor 报未就绪 |
| 限制突发 | `./cloud cluster limit 64`、`./cloud nodes slots vm1 2`。`cluster pause` 只暂停派发与放置，已接收任务仍有排队期限。用 `cluster resume` 恢复 |
| 节点维护 | `./cloud nodes drain vm1` 拒绝新任务和放置。已有任务可排尽。等各项目休眠或停止电脑，保留授权时用 `nodes resume vm1`，退役用 `nodes disable vm1` |
| 运维视图 | `./cloud fleet list --node vm1`，支持 `--tenant`、`--project`、`--after`，与 `usage` 一样支持 `--kind computer`、`--kind app` 或 `--kind bot`。先排空，按返回的真实 ID 和代次调用 `./cloud fleet sleep ID --generation GEN --node vm1 --confirm ID`，再查列表确认回收。此命令不取消作业或强制收回人工控制 |
| 排队保留位 | `tenant put` 可选 `--reserved-pending 2`。占用全局和租户排队容量，保证后来者的准入机会。停用租户后仍保留，显式配置为 0 才释放。默认无保留位 |
| 租户授权 | `tenant put NAME` 全量替换配额，`tenant list` 查当前值。`tenant disable NAME` 停止该租户运行中的电脑并取消未结束作业。`enable` 不自动重启 |
| 项目凭据 | `project issue local studio --save studio --ttl 3600`。再次签发需 `--rotate`，会停止现有实例并撤销子授权。`project revoke local studio` 立即拒绝后续访问 |
| 限定 Agent | `-p demo access issue edit reviewer --tools system.info,project.digest --save reviewer --ttl 600`。只可访问此电脑、所列工具和自己的任务。`-p demo access revoke edit reviewer` 撤回 |
| 人工控制 | `-p demo computer hold edit` 暂停自动派发，等待在途工作结束后才能取得。用 `terminal edit` 或控制台桌面操作。`computer release edit --wait` 保存后交还 |
| 账本与事件 | `usage --tenant local --project demo --hourly-price 0.25` 估算占用与分摊。核对租户合计用 `allocatedCost`，按预留 CPU 分配节点时间。控制台可在用量页临时设置每小时单价。`events --audit --after 0` 获取集群事件，`-p demo events --after 0` 限定当前项目 |
| 限制单个项目 | `project configure local demo --active 1 --pending 4 --monthly-limit 200`，全量替换，0 继承租户。还可限制最大电脑数、CPU 和内存 |
| 查接口 | `./cloud schema` 离线导出 OpenAPI，`./cloud schema task.submit` 查看请求字段。线上服务路径 `/api/compute/v1/openapi.json` |
| 低层调试 | `printf '{"op":"cluster.status"}' \| ./cloud --json rpc`。只读标准输入，凭据不放入请求 JSON |
| 停机 | 先确认全部项目已停止或休眠。`./cloud down` 停止本目录的监督进程与数据库，保留卷和配置。没有全局清理命令 |

普通开发镜像不内置压测脚本。由 `computer get NAME` 检查 `tools` 和 `online` 后选择工具。

项目默认逻辑文件单个上限 96 KiB，最多 96 个文件，Base64 值合计 256 KiB，每台 8 个快照。仅保存逻辑文件修订。单个操作默认排队 120 秒，执行超过 60 秒标为 unknown，回收前继续占用资源。调用方需核对结果再决定是否重做。外部副作用仍需业务自己去重。

## 迁移空闲实例

适用于停机维护。两个节点都须注册，运行相同的固定镜像，具有匹配的运行时、资源池、租户与所需能力。先停止新外部流量，等在途业务处理完成。请用户保存并交还交互会话。迁移使用已提交数据冷启动，会中断进程和连接。`diskPinned=true` 的开发盘单独做离线备份与恢复。

```bash
./cloud nodes list
./cloud nodes drain vm1
./cloud --json fleet list --node vm1
# 用本次清单中的真实数字。先核对实例 ID、代次和目标节点
./cloud fleet move 102 --node vm1 --to vm2 --generation 7 --confirm 102
# 全局清单也会包含已从源节点退出、还在等待目标的实例
./cloud --json fleet list
./cloud --json nodes list
```

- `removing` 且 `movingTo` 有值时等待源节点核实退出。不要通过修改数据库或忽略失联强行创建副本。原节点重新连接后会继续处理。若原节点永久损坏，当前版本不支持跳过此确认。
- `pending`、`node=null` 且 `movingTo=vm2` 时可以等候，或核对另一个合格节点后用 `./cloud fleet replan 102 --node vm2 --to vm3 --generation 7 --confirm 102` 改派。`--node` 此时是当前预留节点。改派、放置都会推进代次。命令超时先重新读取清单，分页用 `--after`。
- `409 disk_pinned` 表示开发盘绑定，`409 move_in_progress` 表示节点有迁入预留，`429 move_capacity` 表示目标不足，`409 stale_target` 需要刷新实例。`503 no_eligible_node` 需核对在线、排空、镜像、租户与能力。
- 确认新一代 `ready`、`online=true`、`movingTo=null` 后，由项目身份读文件、检查服务或发送有幂等键的试验消息。核对业务后再恢复流量。维护完成后执行 `./cloud nodes resume vm1`。

管理台的「实例分布」中，排空节点的空闲实例显示「迁移」，等待目标且已退出的实例显示「改派」。运维只需要资源元数据。TypeScript 和 Python 管理客户端使用同一契约，以下 `row` 来自刚刚读取的实例清单，`confirmedId` 来自操作者输入。两种操作按所处状态任选其一。

```ts
await admin.moveIdle(row, 'vm2', confirmedId)
// 仅在已确认退出并等待原目标时
await admin.replanMove(detached, 'vm3', confirmedId)
```

```python
admin.move_idle(row, "vm2", confirm=confirmed_id)
# 仅在已确认退出并等待原目标时
admin.replan_move(detached, "vm3", confirm=confirmed_id)
```

## 设置月预算

管理台的「租户」和「项目授权」可分别设置月预算。项目持有者从选机页或电脑列表查看本项目余量。管理台输入货币金额，支持小数点后六位。CLI 和 SDK 输入整数微单位。

```bash
# 用管理员凭据核对集群当前报价和策略版本
./cloud --json cluster status
./cloud --json budget get art
./cloud --json budget get art --project game
# 示例需要已配置 CNY 报价，且两条规则当前版本均为 0
./cloud budget set art --version 0 --currency CNY --limit-micros 90000000
./cloud budget set art --project game --version 0 --currency CNY --limit-micros 30000000
./cloud --json -p game budget get
# 明确移除项目上限。先查看实际版本，保留租户上限和本月占用
./cloud budget clear art --project game --version 1 --confirm game
```

项目、租户任一额度不足都会拒绝申请。0 禁止新增正金额。删除、休眠与缩容不会退回当月已占额度。预计金额按 UTC 自然月累计，不能用来开票。`monthlyLimit` 只控制任务数，单台审批金额另设。预算变更请刷新后重新预览。恢复后先核对历史和原币种，设置报价再开放申请。参见[API、TypeScript 和 Python](../../../docs/api/compute.md#预算和实际费用)。

## 批量配置集群、租户与项目

单个 `tenant put` 和 `project configure` 会替换整条策略。批量管理先导出，再按目标编辑 JSON。为防覆盖，示例写入新的私有目录。输出不含凭据，仍包含内部节点名和项目名，请留在仓库外。

```bash
umask 077
cfg=$(mktemp -d)
./cloud --json policy export >"$cfg/base.json"
cp "$cfg/base.json" "$cfg/desired.json"
# 编辑 desired.json，可调整 limit、tenants、projects 和 nodes 里的 slots
./cloud policy plan "$cfg/desired.json"
```

逐条确认 `changes` 中的 `before` 和 `after`，核对集群名和 `clusterId`。把已审核的 `fingerprint` 作为确认值。不要用脚本直接确认未经审核的提议。

```bash
./cloud policy apply "$cfg/desired.json" --confirm REVIEWED_FINGERPRINT
./cloud policy plan "$cfg/desired.json"
```

应用后第二次预览应返回空差异。重新应用旧摘要、审批后修改文件、配置发生变化或在另一集群上执行会拒绝。若要恢复旧策略，在当前集群上对 `base.json` 重新预览并核准。省略记录表示保持不动，新增租户需另行停用。若在途队列不再容纳新的保留位，应用会整批失败。控制台 **租户 → 批量配置** 提供相同的两步流程。详见[接口约束](../../../docs/api/compute.md)。

## 素材断点上传

在已有电脑上运行以下命令，替换源路径与目标路径。若上传中断，重复同一条 put 命令。设备名、素材名、长度和摘要须匹配。服务端返回 `resumedFrom`，0 表示从头传，已完成的上传返回文件长度。CLI 仅在整份内容校验后写入新的下载路径。

```bash
./cloud -p demo assets put edit source.png /absolute/path/to/source.png
./cloud -p demo assets list edit
./cloud -p demo assets get edit source.png ./downloaded.png
./cloud -p demo assets delete edit source.png --confirm source.png
```

将素材名与上传响应中的摘要作为 `asset.digest` 或 `media.thumbnail` 的输入。素材单份 8 MiB，每电脑合计 16 MiB，按 64 KiB 分块。素材不随工作区快照回滚，电脑删除时一并清理。生产大文件和跨机传输仍需独立存储。

## 从源素材到审核版本

给 `media.preview` 传冻结的 JPEG 或 PNG 素材。用本项目已就绪的 `edit` 电脑执行。下例在 Bash 中生成一张预览。摘要来自实际上传与任务回执。下载不会覆盖本地文件。

```bash
set -euo pipefail
source_sha=$(./cloud -p demo --json assets put edit frame.png /absolute/path/to/frame.png |
  python3 -c 'import json,sys;print(json.load(sys.stdin)["sha256"])')
receipt=$(printf '{"asset":"frame.png","sha256":"%s"}' "$source_sha" |
  ./cloud -p demo --json task run edit media.preview --key preview-01 --input -)
read -r id sha < <(printf '%s' "$receipt" | python3 -c 'import json,sys;r=json.load(sys.stdin)["result"];print(r["artifact"],r["sha256"])')
./cloud -p demo artifacts list --status pending
./cloud -p demo artifacts get "$id"
./cloud -p demo artifacts download "$id" "./preview-$id.jpg" --sha256 "$sha"
```

检查下载内容、源文件摘要、镜像、工具和派发序号后，由项目持有人在同一终端选择一个操作。

```bash
./cloud -p demo artifacts approve "$id" --sha256 "$sha"
# 如需拒绝，改用以下命令，拒绝会删除预览内容
# ./cloud -p demo artifacts reject "$id" --sha256 "$sha"
```

也可以在控制台选择 **云电脑 → 素材 → 生成预览 → 产物审核**。受限 Agent 即使能渲染也不能代替项目审核。已接收版本在删除原电脑后仍可下载。要删除已接收版本的内容，使用 `artifacts remove "$id" --sha256 "$sha" --confirm "$id"`。记录与版本号保留。每项目最多 128 份在途、待审核或已接收的预览，每份不超过 96 KiB。当前存于此集群的 PostgreSQL，尚未发布到 Studio。

## 浏览器和远端 CLI

控制台随 Rust 可执行文件提供，无 CDN 或第三方网络依赖。浏览器只使用同源 HTTPS。先用可信通道核对临时集群证书，向本地测试客户端提供该集群的 `cert.pem`。在操作端做 SSH 本地转发，远端不开放控制端口。

```bash
ssh -N -L 127.0.0.1:18443:127.0.0.1:18443 YOUR_AUTHORIZED_TEST_HOST
```

打开 `https://127.0.0.1:18443/`，通过受保护的凭据管理器提供自己的短期令牌。管理员可管理配额、暂停、排空、查看用量和审计。项目凭据默认打开托管概览，显示各类服务首批记录中最近发布的三项，完整记录及已下线服务在分类列表中。“会话任务”按会话选择或绑定电脑，单机卡片中的“运行工具”直接使用该电脑。两者均由调用方明确指定已授权的工具和参数。受限工具凭据只显示获准的电脑和任务。切换身份先退出。浏览器不写入令牌到 URL、Cookie 或 Web Storage。原生 CLI 客户端目录只需 `address`、`cert.der`、被授权的 `NAME.token`。不要分发整个服务目录、数据库密码、签名私钥或管理员令牌。转发端口变化时同步客户端 `address`。短期令牌过期后由授权方重新签发。

## 先建控制面，再登记本机节点

```bash
export NINOID_CLOUD_HOME="$HOME/.config/ninoid/cloud/studio-two"
./cloud init-control studio-two 18444
./cloud up
./cloud tenant put art --pool dedicated --machines 2 --pending 16 --active 2 \
  --weight 2 --cpu 1000 --mem 288 --monthly-limit 500 --allow-runc
./cloud nodes put work --tenant art --pool dedicated --runtimes runc --slots 2
./cloud project issue art game --save game
image=$(docker image inspect ninoid-guest:dev --format '{{.Id}}')
./cloud service configure-node work --image "$image" --runtimes runc --slots 2
./cloud down
./cloud up
./cloud doctor
```

节点身份和项目身份分开，`configure-node` 校验本地镜像、资源和 runtime 后创建 `node.json`，拒绝覆盖。受信 runc 要求节点归属和租户 `--allow-runc` 同时满足。共享预研节点必须显式使用 `--shared-preview`，普通构建只接受 systrap 共享。原生 systrap 要求 Docker 已登记 `runsc`、明确的 `--platform=systrap` 参数并通过 Guest 核对，缺能力时停止，无自动回退。此流程只为单机验证。不同机器之间的身份分发、证书轮换与断联围栏留给跨机验收。

## 升级 Guest

用独立标签构建和保留已批准的候选及旧镜像。先排空节点，等待积压清零，确认所有电脑已停止或休眠，再停止服务。以下命令对比当前镜像 ID 并检查新镜像的临时 Guest。失败时仍保留原配置。核对探针返回的工具范围后启动，确认健康再恢复调度。回滚使用相同流程并交换新旧 ID。

```bash
./cloud nodes drain vm1
./cloud fleet list --node vm1
# 等所有电脑释放，确认没有排队和运行中任务
./cloud down
old=$(python3 -c 'import json,os; print(json.load(open(os.environ["NINOID_CLOUD_HOME"]+"/node.json"))["image"])')
./cloud upgrade-image "$old" ninoid-guest:candidate
./cloud up
./cloud doctor
./cloud nodes resume vm1
```

在初始化、节点登记和升级时，每个运行时都需要用真实的临时容器验证 Guest。运维负责校验镜像供应链。切换控制面二进制前也需先执行 `down`，避免运行中替换程序引发进程归属歧义。

## 备份与新集群恢复

```bash
./cloud down
./cloud backup "$HOME/studio-private.dump"
export NINOID_CLOUD_HOME="$HOME/.config/ninoid/cloud/recovered"
./cloud restore "$HOME/studio-private.dump"
./cloud up
./cloud status
./cloud nodes list
./cloud project list
```

仅在停机且没有绑定实例时执行。备份包含项目文件、任务产物与授权摘要。导出到新的私有文件后加密保管。仅从可信的同版本备份恢复，目标必须是新目录。恢复后调度暂停、节点和旧凭据失效。用原池和归属重新 `nodes put ... --rotate` 后 `nodes resume NAME`，重新签发项目凭据，按上节配置本机节点并重启。确认 `doctor`、策略、快照和节点所有权后才执行 `cluster resume`。旧集群和恢复副本不得同时持有同一份可写资源。

### 给每台电脑预留开发盘

在新建的受信 Linux 专属节点上，可以把 `NINOID_DISK_POOL` 指向独立空挂载点。示例给两台电脑各 10 GiB 和 100,000 个 inode。还会为镜像探针单独留一份同等容量，全部硬限额之和不能超过当前可用空间和 inode 数的 80%。请在分配账本和实际数据盘上都保留余量。

先由操作员检查 Linux 的项目配额支持。需要已挂载的本地 ext4 或 XFS，启用项目配额记账与强制执行，挂载选项含 `rw,nosuid,nodev,prjquota`，允许执行。挂载点必须是文件系统根目录，root 所有，模式 0755，不允许子挂载、路径别名、逗号、空白和其他文件，允许空的 `lost+found`。仅使用已校验的节点二进制，初始化前确认磁盘完全空闲。命令不格式化磁盘，不修改系统挂载表。内核需支持 `quotactl_fd`，精简内核还需检查配额模块。

```bash
POOL=/srv/ninoid-homes
# 以节点账户登录，只在初始化时提权。按安装位置指定受信二进制。
sudo /opt/ninoid/bin/ninoid-cloud disk-pool init "$POOL" \
  --node-uid "$(id -u)" --slots 2 --mib 10240 --inodes 100000
./cloud --json disk-pool check "$POOL"
export NINOID_CLOUD_HOME="$HOME/.config/ninoid/cloud/quota-lab"
export NINOID_DISK_POOL="$POOL" NINOID_TRUSTED_LOCAL_DISK=1
NINOID_NODE_MIB=896 ./cloud init quota-lab 0 ninoid-guest:dev
./cloud up
./cloud --json nodes list
./cloud -p demo computer create dev --preset development --runtime runc --wait
./cloud --json -p demo computer get dev
```

`disk-pool init` 只在全新挂载点执行一次，部分失败时保留现场，不会覆盖旧记录。`check` 日常使用节点账户。节点配置固定绑定本地池和身份。Docker daemon 必须与 Node Manager 看见相同挂载，使用同一用户映射。停服和维护后先核对 `findmnt` 及 `check`。盘丢失、配额变化、归属记录损坏或清理失败时停止分配受影响的盘，保留现场。不要创建同名空卷或手改租约。挂回原盘后重新检查，再启动。专属节点的 Docker 权限仍按宿主管理权限保护。

`nodes list` 的 `diskCapacity` 同时给出名额、每盘上限和已分配数。即使电脑休眠也要保留盘。没有空位时创建请求返回 `429 disk_pool_full`，清理完成后才归还名额。普通本地卷没有独立限额。不要把同一租户的有限额节点和不限额节点混为备份目标，节点失联时不会借用另一个空目录。

跨盘恢复使用 `NINOID_DISK_POOL=/srv/new-homes ./cloud verify-set DIRECTORY --for-restore` 做预检，随后在相同目标环境执行 `restore-set` 和 `service configure-node`。目标池须全空、有不同标识、每盘字节和 inode 上限相同且名额不少于来源。未通过全部归档校验、导入和身份重新绑定前，禁止启动服务。重新签发节点与项目凭据。离线备份不复制服务主角色、正在运行的进程或备份后的写入。

### 包含开发盘的离线备份

目前限单节点、同版、可信备份。先停止写入并正常退出数据库等有状态应用，提交项目并让所有电脑、Bot、应用停止或休眠。确认没有待处理任务后再停集群。不要从不受信任的来源恢复数据库。备份内含项目、文件及授权摘要，按敏感数据处理。

```bash
set -eu
./cloud down
archive="$HOME/backup-studio-01"
./cloud backup-set "$archive"
./cloud verify-set "$archive"
# 将完整目录和单独保存的摘要送往独立故障域。示例使用当前 VM 的新目录。
export NINOID_CLOUD_HOME="$HOME/.config/ninoid/cloud/recovered-01"
./cloud restore-set "$archive" ninoid-guest:dev
./cloud up
./cloud nodes put vm1 --rotate --tenant local --pool private --runtimes runc
./cloud nodes resume vm1
./cloud project issue local demo --save demo
./cloud service configure-node vm1 --disk-tenant local --image "$(docker inspect --type image --format '{{.Id}}' ninoid-guest:dev)" --runtimes runc
./cloud down
./cloud up
./cloud doctor
# 核对原租户、配额、授权和镜像。确认原站点不会继续承接写入后恢复调度。
./cloud cluster resume
```

保留原节点名、池、租户名和足够的 CPU、内存及任务槽位。示例省略了自定义容量，恢复自定义配置时须在注册和配置两处显式传入。开发盘数据通过无网络的临时 Guest 流式导出。程序仅使用已经在运行机上的显式指定镜像。数据库和每个盘各有摘要。单独保存并比对 `manifestSha256`，摘要不能证明备份来源。`backup` 拒绝遗漏开发盘的导出。`verify-set` 无需运行服务。不要手工去掉 `restore.pending`，失败的目标保持隔离，修复原因后换空目录恢复。备份不会自动上传、加密或持续复制。

每个盘最多 200,000 个条目、名称累计 24 MiB、逻辑内容 256 GiB。最多 256 个卷。仅支持普通文件、目录、受限相对链接和已知解释器链接。执行位、文件内容和秒级修改时间会保留。绝对路径、父目录引用、特殊设备、套接字等不受支持的类型使备份失败。硬链接按独立文件还原。稀疏文件按逻辑长度分配空间。不要依赖所有者、ACL、扩展属性或纳秒时间戳。恢复前为展开后的内容预留足够空间。

## 外部管理的同步数据库（预研）

本地默认只用单库。需要验证数据库换主时，先独立复制已完成迁移的同一计算库。由外部管理进程负责选主、写入隔离和备份。只有确认旧主已经失去写权限，新主完成提升且下一个同步备库已就绪，才原子替换本机写入端配置。不要让用户或节点选择数据库地址。

- 在私有控制目录用所有者的 0600 常规文件 `database.cluster` 固定对应 `cluster status` 的小写 `cluster_id`。另一个 0600 文件 `database.json` 存放类似 `{"socket":"pg_b","standby":"ncc"}` 的配置。socket 只能是该目录内的 `pg` 或 `pg_` 开头的子目录，应用仅连接本地 Unix socket。不可将它挂载给工作负载。
- 要求启用 fsync，`synchronous_commit=remote_apply`，`synchronous_standby_names` 精确匹配一个指定的小写备库应用名。应用名用于配置核对，不能代替复制身份认证。同步链中断可能阻塞提交。使用专用复制账号、限制接入和监控写入延迟。
- 用 `./cloud --json service database-check` 单次验证实际写入端的集群、读写模式和同步备库。用 `./cloud service serve` 启动前台控制进程，或分别交给外部服务管理器。受管模式禁止本地数据库启动、停库、升级、数据导出和单库迁移，需由数据库运维工具执行。不要恢复为原单库启动流程。
- 网络分区或尚未隔离旧主时，保留不可写状态。禁止把超时解释为安全换主，或在缺少同步副本时静默降级。未确认的请求应查原回执或复用原操作键。该探针仅反映检查时刻，不能证明平台持续可用。

双进程组合测试额外设置 `NINOID_TEST_STANDBY=1`。源码中的 `tests/database_failover.py` 仅用于全新隔离的 Linux 测试目录。运行前显式设置 `NINOID_TEST_DISPOSABLE=1`、`NINOID_TEST_RECOVERY` 为不存在的绝对目录、`NINOID_PG_IMAGE` 为本地 PostgreSQL 18 镜像 ID、`NINOID_TEST_IMAGE` 为本地 Guest 镜像、`NINOID_CLOUD_BIN` 为计算服务绝对路径。故障注入只操作刚创建且经校验的临时资源。测试额外的 `NINOID_WRITER_DELAY=23` 可模拟人工切换等待。该试验没有独立仲裁或跨主机网络。


### 在 Linux 开发盘运行定时任务

在已授权电脑的终端里执行下列命令。脚本从开发盘的 `$HOME` 启动，输入为 Bash，输出和退出状态仅保留在开发盘。标准套餐与公共共享节点不包含这项能力。

```bash
cd "$HOME"
cat > report.sh <<'SH'
python3 -c 'import datetime, os; print(datetime.datetime.now(datetime.timezone.utc), os.environ["NINOID_RUN_ID"])'
SH
ninoid-schedule install report --every 1h report.sh --timeout 2m
ninoid-schedule run report
ninoid-schedule list
ninoid-schedule history report
# 检查完历史后再停用或移除
ninoid-schedule disable report
ninoid-schedule remove report
```

也可用 `--daily 09:30` 按 UTC 每天执行。间隔 5 秒至 30 天，超时 1 秒至 1 小时，缺省 5 分钟。每台电脑最多 8 份计划，一次只启动一份前台脚本。安装时复制脚本，更新需先停用和移除。依赖文件须保存在开发盘。任务运行中重复手工触发会被拒绝。停用会取消运行中的前台进程组，等待取消完成后再移除。重新启用用 `ninoid-schedule enable NAME`。

每次启动前，先保存运行 ID 和下一次时间。电脑休眠时不会自动开机，开机后多次错过的时间合并为最近一次，只补跑一次。进程中断时，结果不明的那次标为 `interrupted`，不重放。每个计划保留最近 8 次结果和每次前 2048 字节合并输出，避免打印凭据。`NINOID_RUN_ID` 供业务去重，`NINOID_SLOT_UTC` 为计划秒时间戳，`NINOID_SKIPPED` 记录合并次数，`NINOID_TRIGGER` 区分 `manual` 和 `schedule`。外部系统仍需按业务键实现幂等，尤其要考虑恢复旧备份时游标回退。


### 授权开发盘读取指定 HTTPS 资源

默认没有出站授权。使用 `service sources` 在运行 Node Manager 的私有目录管理只读来源，示例中的域名需替换成运营方实际审核的公开站点。先在该节点检查现有策略和目标项目，完整保留其他仍有效的授权。文件表示**整份节点配置**。修改采用当前文件的 SHA-256 作为版本条件，首次部署版本为 `none`。策略只适用于此节点的受信租户和指定项目，不随电脑备份复制。

```bash
./cloud --json service sources
# 仅供尚无授权的新测试节点。请使用新建的私有目录
dir=$(mktemp -d)
until_time=$(($(date +%s) + 3600))
cat > "$dir/sources.json" <<JSON
{"version":1,"grants":[{"tenant":"local","project":"demo","expires":$until_time,
 "resources":[{"name":"status","url":"https://example.org/","bytes":131072}]}]}
JSON
./cloud --json service sources "$dir/sources.json"
./cloud --json service sources "$dir/sources.json" --apply-if none
```

用户在这台电脑的终端中读取。目标必须是新文件，命令不会覆盖已有文件。可以先读取 `ninoid-fetch list` 的授权摘要。

```bash
cd "$HOME"
ninoid-fetch list
ninoid-fetch get status status.html
sha256sum status.html
```

- 只接受固定的公开 HTTPS GET。运营方审批域名和路径时仍需核对实际所有者、内容来源和许可证。不接受用户拼接地址、请求头、查询参数、跳转、自定义端口或上传。此阶段仅取公网 IPv4，使用内置根证书验证服务端。只收 200 响应，单个资源至多 1 MiB，7 秒网络时限。
- 未固定摘要时只接受 UTF-8 文本、HTML、JSON、XML。二进制必须预先提供通过可信渠道核对的 `sha256`，64 位小写十六进制。系统不会自动执行下载结果。Python 依赖可以先获取完整的 wheel 到新文件，使用 `python3 -m venv env` 和 `env/bin/python -m pip --isolated --disable-pip-version-check install --no-index --no-deps --only-binary=:all: 具体文件名.whl` 安装。需要的每个依赖都要独立审核。
- 最长授权 30 天，节点同时最多处理 8 个读取，进程内每分钟节点最多 120 次、单项目最多 24 次。重启会清空这组速率计数。生产还须在独立出口实施网络、流量和成本控制。节点只记录资源别名、范围、耗时、字节数和结果。
- 撤销时从完整配置中删除对应条目，传入 `--apply-if CURRENT_SHA256`。仅用于清空整台测试节点时可用 `{"version":1,"grants":[]}`。撤权不能召回已经交付给用户的字节，失效配置不会自动降级为直连。客体仍使用独立网络命名空间，不得把宿主机目录或 Docker socket 挂进工作负载。

## 开发与排错

- `cargo test --locked --all-features` 包含配置、路径、工具、幂等及 CLI 约束。以 `tools/check.sh` 核对证据和脚本。端到端步骤见[复核手册](evidence/README.md)。
- `cloud.log` 仅供当前集群运维。使用 `doctor` 分辨控制面、调度器与节点。`runtime_unavailable` 查模板与池，`no_eligible_node` 查在线状态、归属与排空，`reconcile_first` 表示旧实例需先 `computer stop --wait`。
- `service serve` 在 60 秒内最多快速拉起子进程 12 次。控制面异常时节点停止接单，失去联系超过 12 秒尝试停止已知实例。Guest 75 秒收不到有效操作或存活检查时退出。恢复后核对原代次，失去确认的任务保留 unknown。
- `service controller`、`service scheduler`、`service node` 可单独启动。开发监督进程共用一个 OS 用户，数据库角色和协议授权无法隔离已失陷的宿主管理员。生产部署需要独立账户、密钥托管、服务监督、镜像供应链验证、备份加密及容量验证。

### Ninoid 对话和工具

`studio-link` 为私有项目配置账号、项目与 Bot 的只读链接。`agent-config` 生成受信宿主的独立工具清单，`agent-stdio` 通过标准输入输出接收 MCP 工具调用。两条路径共用 Controller，均可被项目授权撤回。查看[创建、注册、撤权与接口](../../../docs/api/compute.md#studio-私有对话和-agent-工具)。

Agent 需要读取共享输入或新建报告时，单独签发 `input.read` 或 `report.create`，生成 `agent-config --reports` 清单后再审核。文件只限 `inputs/` 下的文本和 `reports/` 下新建的 Markdown。不要把其他凭据放入 Agent 配置目录。[调用示例](../../../docs/api/compute.md#明确共享输入和新建报告)包括 CLI、TS 和 Python。可用 `task dispatch daily file.list --key files-1 --observe-ms 1000 --detach` 让短任务尽量在首响应内完成。等待超时后用 `task wait ID` 对账。

`tests/reports.py --host /path/to/ninoid/tests/agents-integration/host/cloud-report-stdio.mjs --samples 12` 仅用于空的临时开发项目，需要 `NINOID_TEST_DISPOSABLE=1`、`NINOID_TEST_COMPUTE_OWNER` 和 `NINOID_TEST_CLOUD_BIN`。客户端目录只需要测试项目的 `demo.token`、`address` 和 `cert.der`。可选 `--gguf /private/model.gguf` 使用本地 `llama-cpp-python` 运行合成文件选择实验。权重、令牌、工具清单和提示内容均不归档。

### 查看 Linux 开发盘实际占用

`./cloud --json computer get NAME`、SDK 与电脑详情页返回 `homeUsage`，可观察 `allocatedBytes`、`logicalBytes`、`files` 和 `sampled`。只统计专属节点的本地开发盘，跳过外部链接，同一个文件有多个硬链接也只算一次。`partial=true` 表示有条目未计入。电脑离线或采样过期时为 `null`。普通本地卷的 `limitBytes=null`。启用内核配额后，`usedBytes / limitBytes` 与 `usedInodes / limitInodes` 展示项目实际用量与上限，包含目录和部分元数据。两种用量任一达到 90% 时提示清理。文件扫描有遗漏时，以内核读数观察配额。

在一次性 Linux 环境复验，先用 `tests/home_usage.py` 和 `tests/product.mjs --development-only` 验证真实链路。`tests/bounded_storage.py` 单独对比临时映像，要求私有空目录、非特权用户、已校验的 `NINOID_TEST_FUSE_BIN`、`NINOID_TEST_FUSE_LIB`、`NINOID_TEST_FUSE_VERSION`，本地开发镜像 `NINOID_TEST_IMAGE` 和 `NINOID_TEST_DISPOSABLE=1`。默认复现 Git 失败，另跑 `--single-check` 仅在临时映像上使用内核权限检查。均会终止自建的测试挂载进程检查恢复。不要在业务卷、共享目录或生产节点执行。

## 从 Ninoid Studio 申请 Linux 电脑

默认只在已有授权内选机。操作员可在项目持有者的 `studio-link` 命令追加 `--provision-currency CNY --provision-max-monthly-micros 8000000`，允许指定编辑者确认单台每月估算最多 8 元的电脑。独立开关 `--provision-unpriced` 允许用户接受未知报价，两种方式互斥。请勿把项目凭据交给模型。

面板本地提示工作类型，用户可更改。预览在两分钟内有效，复用优先。核对电脑和估算后确认，等待就绪，再运行或附加内容。重试相同确认不会重复建机。详见[接口与双语言示例](../../../docs/api/compute.md#从对话选择或申请-linux-电脑)和 [选机与接入](../../../docs/decisions/rfc-0002-machine-connector.md#选机与接入)。

## 为已发布的应用或 Bot 安装独立 HTTPS 入口

1. 操作员先核对自己控制的域名、独立站点和证书。使用与管理台不同的站点及受限系统账号。默认应用只允许 GET 和 HEAD，需要公开写操作时在申请时显式传入 `--allow-write`，应用自行实现业务授权。GET 本身也需要避免产生副作用。
2. 在私有目录中申请单服务凭据。把授权文件安全交给独立入口进程，权限 0600。另给渠道服务端提供它自己的 `signingKey`，保留路由令牌在入口。不要把路由文件放进站点、代码仓库或前端包。
3. 入口的 `--home` 只需要面向受信回环控制器的 `address`、`cert.der`。使用独立 PEM 证书链与私钥。只在核实域名、证书、网络隔离与容量后考虑显式 `--public` 和非回环地址。命令不会注册 DNS、签发证书或创建远端服务。

```sh
./cloud -p demo endpoint issue app garden --host site.example.test --out "$PRIVATE/site.json"
./cloud -p demo endpoint issue bot inbox --host bot.example.test --out "$PRIVATE/bot.json"
./cloud -p demo endpoint list
./cloud --home "$EDGE_HOME" endpoint serve --listen 127.0.0.1:9443 \
  --route "$PRIVATE/site.json" --route "$PRIVATE/bot.json" \
  --cert "$PRIVATE/chain.pem" --key "$PRIVATE/key.pem"
```

每条授权默认 24 小时。新凭据就绪后先更换入口，再用 `./cloud -p demo endpoint revoke ID` 撤销旧凭据。确认丢失时先用 `endpoint list` 核对。默认服务于 8 个应用并发请求，另有 56 个排队位置，超时 250 ms。按每个应用域名配置 `--app-concurrency` 1–24、`--app-queue` 0–63 和 `--app-wait-ms` 1–1000，两种位置合计不能超过 64。Bot 入口单独限制 16 个并发请求。详见[签名与双语言示例](../../../docs/api/compute.md#独立应用域名与-bot-回调)。

## 从源码复测 Linux 计算服务

下列 `tests/` 脚本和 `evidence/` 结果在虾豆源码树 `apps/cloud/compute`。开发包不含测试项目和试验脚本，使用包内的 `./cloud smoke` 可独立验收。

### 验证直接托管与快照发布

仅在可销毁的独立 Linux 测试机上使用。先按上文构建默认运行程序和含 Python、终端、桌面的 Guest 镜像。测试使用私有 runc 节点，生成独立项目与测试凭据。`continuity.py` 会主动终止这个测试目录的进程并检查恢复。浏览器测试需要已安装 Chromium 和 `@playwright/test`，可通过 `PLAYWRIGHT_ROOT` 指向已安装该包的项目。如在另一台机器上运行浏览器测试，只拷贝测试项目的 `demo.token`、`cert.pem`、`cluster`、`instance` 和 `test-only`。用隧道连接重启后的回环地址，客户端的 `address` 写本地端口。不要复制操作员凭据。

```bash
set -eu
umask 077
export NINOID_CLOUD_HOME="$(mktemp -d)/lab" NINOID_TEST_DISPOSABLE=1
export NINOID_CLOUD_BIN="${CARGO_TARGET_DIR:-$PWD/target}/release/ninoid-cloud"
export NINOID_NODE_MIB=1024 NINOID_NODE_SLOTS=4
./cloud init hosting-test 0 ninoid-guest:dev
cp "$NINOID_CLOUD_HOME/instance" "$NINOID_CLOUD_HOME/test-only"
./cloud up
./cloud tenant put local --pool private --allow-runc --cpu 1600 --mem 1024 \
  --machines 8 --pending 64 --active 4
python3 tests/hosting.py
python3 tests/publish.py
python3 tests/cli-hosting.py
python3 tests/continuity.py
node tests/hosting_console.mjs
node tests/product.mjs
./cloud down
bash tools/dispose-test.sh --confirm "$(cat "$NINOID_CLOUD_HOME/instance")"
```

先核对[回执与恢复样本](evidence/hosting-flow.json)里的业务断言，再对比时间。测试集群目录仍含临时凭据，确认已处置该测试实例后单独清理。测试没有接入外部消息、模型或正式账号。

### 验证 Linux 共享计算节点

仅用于隔离的单机测试环境。需本机 cgroup v2、已按 [gVisor 安装说明](https://gvisor.dev/docs/user_guide/install/)校验并安装的 `runsc`、Docker 登记 `runsc` 且 `runtimeArgs` 明确仅含 `--platform=systrap`、Python 3.11+ 与 `websocket-client`。准备默认构建的 Guest 镜像，包含 Python 和 tmux。下面的测试会杀掉该测试目录的 Node Manager、吊销测试项目并换发凭据。临时目录只给本机测试用户读写，不指向现有实例。

```bash
set -eu
export NINOID_CLOUD_HOME="$(mktemp -d)/lab" NINOID_TEST_DISPOSABLE=1
export NINOID_CLOUD_BIN="$(pwd)/target/release/ninoid-cloud"
./cloud --json preflight --runtime systrap
./cloud init-control shared-x 0
cp "$NINOID_CLOUD_HOME/instance" "$NINOID_CLOUD_HOME/test-only"
./cloud up --standby
for t in north south; do
  ./cloud tenant put "$t" --pool shared --machines 5 --weight 1 --cpu 1200 --mem 640 \
    --active 1 --pending 12 --reserved-pending 2
  ./cloud project issue "$t" work --save "$t"
done
./cloud nodes put vm1 --pool shared --shared-preview --runtimes systrap --cpu 1600 --mem 704 --slots 2
image=$(docker image inspect ninoid-guest:dev --format '{{.Id}}')
./cloud service configure-node vm1 --image "$image" --runtimes systrap --cpu 1600 --mem 704 --slots 2
./cloud down
./cloud up --standby
python3 tests/shared_node.py
# 仅在可以安全容纳一次 232 MiB 测试分配的临时 VM 上执行
NINOID_TEST_GUEST_MEMORY_LIMIT=1 python3 tests/shared_memory.py
# 安装了 Playwright 与 Chromium 时，可在同一台测试机另做一次界面验证
# NINOID_TEST_GUEST_MEMORY_LIMIT=1 python3 tests/shared_memory.py --console
# node tests/shared_memory_console.mjs
# python3 tests/shared_memory.py --finish-console
./cloud down
bash tools/dispose-test.sh --confirm "$(cat "$NINOID_CLOUD_HOME/instance")"
```

每轮核对运行时、来宾身份、宿主 cgroup、同名文件与任务回执。在两租户各有一笔已入队写入时中断节点进程，重连后按原键复查。随后让一个租户在终端占用 96 MiB 数据缓冲区并连续计算 15 秒，测另一租户写入。最后断开再接回终端，撤权并复核另一租户。销毁命令仅清理已停的测试库和专属卷，测试目录仍包含私密凭据。样本见 [共享节点结果](evidence/shared-node-product.json)。`--shared-preview` 仅供预研。

**内存耗尽和交互恢复**　默认原生节点对无本地开发盘的运行中实例核对容器 ID、标签和 Docker 的退出状态。只有明确的 `OOMKilled=true` 才报告 `guest_oom`。若正在接管，确认“恢复上次保存的内容”将丢弃未保存修改和已退出的终端进程，并重新开放任务。其他原因造成的退出保持原有处置策略。已保存文件来自最后一次成功保存，正在执行且结果不明的写入不会自动重试。详见[内存测试](evidence/shared-memory-product.json)和[双窗口验证](evidence/shared-memory-console-product.json)。

`session.discard` 接受 `ifMatch: {id, generation, workspace_seq}`。从同一份 `computer.get` 结果带入三个字段。过期或不完整的条件返回 `409 stale_target`，重新读取并让用户确认。控制台发送三项条件。CLI 和两个 SDK 也可显式指定。

```bash
./cloud -p north computer get mypc
# 仅示意参数位置，请传入上一步看到并确认的三个值
./cloud -p north computer discard mypc --confirm mypc --id "$id" --generation "$generation" --workspace-seq "$seq"
```

```ts
// previous 为展示给用户、由用户确认的 ComputeComputer
await cloud.discardSession(previous.name, previous.name, previous)
```

```python
cloud.discard_session(previous["name"], confirm=previous["name"], expected=previous)
```

### 复核 Studio 草稿提示

只使用审核过的独立 Ninoid 源码。用 Node 24 或更新版本及 Python 3.11 运行 `python3 tests/studio_hints.py /private/before.ts /private/after.ts`。输入文件为前后两个版本的 `plugins/agents/src/chat/computer-purpose.ts`。试验使用固定的 110 条合成回归短句。输出仅含模块摘要和对应的分类标签。示例见[用途回归](evidence/studio-hints-product.json)。修改提示后还要在 Studio 侧运行输入框联调，确认用途选择不发送原始草稿。

### 在专用测试集群验证两个 SDK

`tests/cross-sdk.sh` 会在同一个临时项目中创建电脑、托管应用和 Bot，测试更新、回滚、交互会话和撤权。准备独立的 `init` 测试目录，runc 节点预留 2000 mCPU、768 MiB、3 个运行位。部署候选和已休眠电脑均会占用实例名额。默认的 2 个名额会在发布应用时返回 `quota`。试验使用 8 个名额，保留生产租户的配额。客户端只需要该临时项目的 `demo.token`、`address`、`cert.pem` 和测试标记。

```bash
# 仅在新建的独立测试集群中配置，tenant put 会替换整条租户策略
./cloud tenant put local --pool private --allow-runc --cpu 2000 --mem 768 --machines 8
NINOID_TEST_DISPOSABLE=1 bash tests/cross-sdk.sh
```

如果还要覆盖开发盘，在 `init` 前启用 `NINOID_TRUSTED_LOCAL_DISK=1`，在该测试命令前另加 `NINOID_TEST_DEVELOPMENT=1`，使用临时专属本地卷。TypeScript 打开终端后用过期代次尝试放弃更改。Python 接回原进程，保存后用旧工作区序号发起同一操作。两者都应收到 `stale_target`，会话和已保存文件不受影响。
