# 单机复核手册

[RFC 0002](../../../../docs/decisions/rfc-0002-machine-connector.md) · [部署与操作](../README.md) · [计算 API](../../../../docs/api/compute.md) · [基础对照](summary.json) · [队列保留与重试对照](policies.json)

本目录只包含测试产生的数值、合成身份、状态、非敏感的产物校验值和操作说明。样本没有测试凭据。对照时间为 2026-12-26。受测节点是一台普通 Linux x86_64 VM，2 vCPU、3660 MiB、Docker 27.5、cgroup v2。原有五个服务在场，主机没有登记 Docker runsc，没有变更宿主 Docker 配置。压测客户端也在这台机器上。请用专用测试 VM 复核，禁止使用生产目录、真实项目或公共凭据。

## 独立托管与用户程序

[最新托管复验](hosting-flow.json)覆盖上传程序、私有应用、显式快照选取、只读工作区授权、客户端退出和进程恢复。使用一个单独的 Linux 测试集群，主机在场负载和客户端拓扑以文件内记录为准。按[复验步骤](../README.md#验证直接托管与快照发布)运行。时间是单轮墙钟采样，默认镜像已准备好。服务下线先拒绝新流量，等节点确认回收后再开始需要空集群的测试。

## 电脑配置与工作连续性

使用独立的 native 测试集群。`tests/catalog.py`、`offers.py`、`metrics.py`、`bindings.py` 在该主机运行，分别校验真实模板、调价时的版本约束、同代次资源采样和同键并发选机。报价测试临时修改该独立集群的报价并在 finally 中恢复。客户端只持有隔离项目的证书、回环地址及 `demo.token`。从客户端运行下列程序，需已安装 `websocket-client`、OpenSSH 和匹配的 CLI。`NINOID_CLOUD_HOME` 指向客户端目录。不得对生产集群执行。

```bash
export NINOID_TEST_DISPOSABLE=1
python3 tests/home.py
# 仅在启用 Blender 的测试镜像上运行
python3 tests/scenarios.py
NINOID_TEST_CLI=/path/to/ninoid-cloud python3 tests/ssh_session.py
```

结果分别为 [配置](catalog-product.json)、[价格](offers-product.json)、[容器计数器](metrics-product.json)、[会话路由](bindings-product.json)、[私有主目录](home-product.json)、[SSH](ssh-product.json)和[游戏服务与渲染](scenarios-product.json)。`tests/product.mjs` 在 1320 和 390 像素 CSS 宽度下验证控制台。桌面像素、终端回显和应用正文通过实际网络读取。移动宽度采用浏览器模拟，未覆盖物理触摸屏和软键盘。

## 本地复算

在 `apps/cloud/compute` 执行。只复算数据需要 Python 3，无需联网。完整自检另需 Rust、Cargo 依赖缓存和 Bash，建议安装 Node 与 Python 的 jsonschema 以覆盖控制台语法及契约示例。`tools/check.sh` 还核对仓库内 TypeScript 请求类型与实际导出的 OpenAPI 操作集。

```bash
python3 tools/summarize.py | cmp - evidence/summary.json
python3 tools/policies.py | cmp - evidence/policies.json
python3 tools/products.py | cmp - evidence/products.json
bash tools/check.sh
```

| 文件 | 用途 |
| --- | --- |
| `first / second / third-{fair,runc,systrap}.jsonl` | 权重与同运行时主对照，每个场景 3 轮 |
| `second / third / fourth-fault.jsonl` | 三次在途故障演练。每次只终止本测试驱动的子进程 |
| `fourth-{mixed,reversed}.jsonl` | 两组混合运行时与分配互换，含单槽权重和四槽并行 |
| `flow{1,2}-{live,swap}.ndjson` | 不暂停调度，8 波 × 256 个请求，交换分配后重复 |
| `regression/queue-{1,2,3}.jsonl` | 先后到达的两租户、两种到达顺序、保留位开关 |
| `regression/settled-{retry,retry-swap,backoff,backoff-swap}.jsonl` | 两槽、128 个业务客户端。每个保持 WSS，显式限流后退避。准入后额外重放一次同键验证幂等，再按 ID 轮询 |
| `regression/meter-{1,2,3}.jsonl`、`usage-native.json` | 双运行时 1∶2、同租户项目 1∶3 预留 CPU 的区间分摊。用全局累计值的两次读数之差隔离测量窗口 |
| `regression/release-*.jsonl` | 增加预览审核后的八组双运行时回归。`release-artifacts.jsonl` 同时校验两个租户的产物、版本、跨租户拒绝与回收 |
| `release-*.json` | 在新建原生集群复测默认镜像、节点维护、项目策略、素材、产物流程。重启数据库期间等待健康、代次更新和实例在线，超过期限仍失败 |
| `regression/` 中其他文件 | 委托、素材、排队和恢复策略迭代后的独立回归，不合入早期三轮对照 |
| `regression/{plan,core,batch}-*.jsonl` | 移到 Rust 的调度与准入、有限批量事务。详细口径见 RFC 25.4 |
| `catalog-product.json`、`publish-product.json` | 已注册的专属 runc 节点，逐个验证七项配置、排空、额度、快照选取、重放和独立发布 |
| `operator-product.json` | 运维及项目身份在两种屏宽下实测真实任务、批量策略、容量与用量筛选和素材审核 |
| `meter-before-product.json`、`meter-fixed{1,2,3}-product.json` | 三类资源同时占用，检查新增区间是否会改变已结束项目的费用及分摊时长 |
| `keys-{before,fixed}-product.json` | 同一真实 PTY 场景，用 `tests/terminal_burst.py` 每个字节发一帧，记录每轮第一次断开前确认的命令 |
| `viewer-{modules,bundle}-product.json` | 逐轮记录桌面脚本数、字节、加载时间、首帧与重连，确认真实桌面写入和 Agent 回读 |
| `sessions-product.json`、`cli-product.json`、`console-product.json` | 跨机 PTY、桌面、交还与回读，CLI 及响应式网页。在 localhost 验证服务器证书，经 SSH 转发。宽度来自真实浏览器的视口配置 |
| `web-product.json`、`continuity{,-2,-3}-product.json` | 空项目部署，服务连续性、两个租户、进程故障与代次核验 |
| `native-pressure-{a,early1,early2}.json` 与 `native-pressure-gate{1,2,3}.json` | 原生 runc 三类业务共存场景。前后各三轮，所有请求延迟及 cgroup 与进程采样。`products.json` 按同一档位汇总 |
| 根目录其他 `*.json` | 各条原生路径的专项验证。分别记录各轮成功或拒绝的行为，文件中的示例价格仅用于核对公式 |

**统计口径。** 按最近秩计算分位数。数据库内任务时延为排队与执行两段各取整后相加。初始批量对照从解除调度暂停开始计吞吐。持续客户端从连接全部就绪开始计时，记录客户端从首次发送到首次确认完成的总时间，含排队前退避与 250 ms 结果轮询。准入统计不含校验用的主动重放和读取状态。`wallMs / 成功数 / 3600` 为同工作负载每千次所需节点小时。CPU 取自容器 cgroup，重连后差值不可得时留空。环境内存取实例级累计峰值。进程 RSS 与数据库、宿主、压测端分开，不能直接当作全机内存。样本不足以给出 SLA。

## 原生开发路径

需要 Linux、Docker、Bash、OpenSSL、flock、Python 3 与 Cargo。下面的目录和镜像仅用于本次测试。开发镜像的默认基础为 Debian bookworm。实测复用了节点已缓存的 Debian 兼容基础镜像，Guest 工具没有依赖 Node.js。数据库使用 PostgreSQL 18。应先检查可用内存、磁盘、Docker Unix socket 权限及镜像来源。

```bash
umask 077
scratch=$(mktemp -d)
export NINOID_CLOUD_HOME="$scratch/native"
./cloud build
./cloud image
./cloud init test 0
cp "$NINOID_CLOUD_HOME/instance" "$NINOID_CLOUD_HOME/test-only"
./cloud up
python3 tests/native.py
python3 tests/fleet.py
python3 tests/projects.py
python3 tests/assets.py
python3 tests/artifacts.py
python3 tests/usage.py
python3 tests/policy.py
```

`test-only` 是允许重启该集群专用数据库、终止本夹具容器和修改配额的显式测试标志。只给新建空白测试集群添加。`native.py` 校验标签、资源、默认禁网、快照、同键和数据库重启。`fleet.py` 验证节点维护，`projects.py` 验证同租户不同项目及预算，`assets.py` 验证完整 8 MiB 传输。按顺序执行，各脚本需要空闲额度。

在同一测试集群继续。跨 SDK 用例需仓库已安装 TypeScript SDK 依赖和 Python SDK 依赖。`console.mjs` 使用 apps/web 中的 Playwright 和 Chromium，按测试证书公钥固定信任。可用 `PLAYWRIGHT_ROOT` 指向另一个已安装 @playwright/test 的受信项目根。`wss.py` 另需 Python websockets 15 或兼容版本，需要约 1 分钟。它会临时暂停派发，不能与其他写入测试同时运行。

```bash
export NINOID_TEST_DISPOSABLE=1
./cloud -p demo computer create alpha --runtime runc --wait
bash tests/cross-sdk.sh
node tests/console.mjs
python3 tests/wss.py
./cloud -p demo computer delete alpha --confirm alpha --wait
bash tests/restore.sh "$scratch/recovered" "$scratch/backup.dump"
```

- `tests/restore.sh` 新建另一套离线恢复集群，验证调度暂停、旧凭据失效、保留位、重新登记和文件快照。备份及两个目录均在测试者控制下，不自动删除。
- `tests/upgrade.sh INCOMPATIBLE CANDIDATE` 只在排空并停机的测试目录运行。两个镜像均须受信，前者使用旧版 Guest，后者为有工具清单的兼容版。校验失败时不应改写节点配置。
- `tests/access.py` 和 `tests/loss.py` 另用装有固定 P7 工作负载的受信原生 runc 测试镜像。默认开发镜像会拒绝 `agent.verify`。前者要求测试电脑 alpha，后者要求已停机且零绑定，自行启动测试服务并模拟长时断联，退出后用 `bash tools/db.sh stop` 关闭专用数据库。两者的结果在 [access-regression](access-regression.json) 与 [loss-regression](loss-regression.json)。

### 三类产品的专项测试

用全新的测试目录部署 [四槽专属集群](../README.md)，为基准端单独编译 `cargo build --locked --release --features p7-lab --bin ninoid-cloud` 到另一个 target 目录。控制面、节点与 Guest 始终使用默认构建。只有确认是专用临时集群、可停全部测试进程并清除测试项目时，才将该新目录的 `instance` 复制为 `test-only`。请勿向已有环境添加测试标记。启动后先确认 `placed=0`。设好 `NINOID_CLOUD_BIN` 指向与测试 Supervisor 相同的原生控制程序绝对路径，逐条执行，禁止并行。

```bash
python3 tests/hosting.py
python3 tests/catalog.py
python3 tests/publish.py
python3 tests/metering.py
python3 tests/continuity.py
"$LAB_BIN" bench products
```

`LAB_BIN` 指向上文单独编译的基准端。每次测量前核验没有其他工作负载，需能读取本实验容器的 cgroup、主进程及监督进程元数据。基准执行期间关闭其他客户端，使用预先建立的 WSS。`tests/continuity.py` 会通过 pidfd 精确终止本测试监督进程的 Scheduler、Node Manager 和 Controller 子进程，需要支持 pidfd 的 Python 与 Linux。测试还会要求合成应用和 Bot 自行退出。所有拒绝均单独报告。证据中的旧实现测量作为历史基线保留，当前版本可复跑新实现。`tests/sessions.py`、`tests/cli-hosting.py` 和 `tests/product.mjs` 还需独立客户端、显式测试开关和测试凭据，详见脚本头部。

## 双运行时复跑

仅在可运行受信 OCI 夹具的隔离 VM 使用。详细条件见 [P7 原始夹具](../../testing/cluster-p7/README.md)。准备好 `node:24-bookworm-slim`、`postgres:18`，并允许准备阶段下载校验过的 runsc、runc 与媒体工具。`tools/prepare-lab.sh` 在私有副本中替换入口并加入本次 Rust Guest。额外的 SYS_ADMIN、NET_ADMIN、放宽 seccomp 和 AppArmor 只出现在实验外层。项目提交不能指定镜像、参数或挂载。不要把实验二进制或镜像放进生产池。

```bash
umask 077
scratch=$(mktemp -d)
export NINOID_CLOUD_HOME="$scratch/lab"
export CARGO_TARGET_DIR="$scratch/target"
cargo build --release --locked --bins --features p7-lab
export NINOID_CLOUD_BIN="$CARGO_TARGET_DIR/release/ninoid-cloud"
export NINOID_GUEST="$CARGO_TARGET_DIR/release/ninoid-guest"
mkdir "$scratch/measurements"
for plan in lifecycle assets artifacts meter fair runc systrap mixed reversed fault reserve live swap retry retry-swap backoff backoff-swap;do
  bash tools/lab.sh "$plan" >"$scratch/measurements/$plan.jsonl" || break
done
bash tools/db.sh stop
```

需要在原生 runc 复查委托与失联时，以下步骤从已验证的实验镜像复制内部根文件系统，不使用额外权限运行外层。需单独的默认构建控制器。初始化、任务和恢复均在新测试目录中进行。

```bash
guest_id=$(bash tools/native-fixture.sh)
cargo build --release --locked --bins
export NINOID_CLOUD_HOME="$scratch/agent"
./cloud init agent 0 "$guest_id"
cp "$NINOID_CLOUD_HOME/instance" "$NINOID_CLOUD_HOME/test-only"
./cloud up
./cloud -p demo computer create alpha --runtime runc --wait
python3 tests/access.py
./cloud -p demo computer delete alpha --confirm alpha --wait
./cloud down
python3 tests/loss.py
bash tools/db.sh stop
```

默认构建不含实验适配器。双运行时的外层 Docker 启动 runc，内部真实执行 runc 或 `runsc --platform=systrap`。脚本固定处理代码、补丁和媒体产物。每台实验电脑 500 mCPU、144 MiB、140 PID。单轮成功以末行 `scenario=complete` 为准。每个计划写入单独的文件。重新采样请另设目录，按上表保持轮次与顺序，保留所有失败记录。不要覆盖本次证据。

## 退出和清理

先用 `./cloud down` 停止常规集群，或在实验驱动正常结束后停止专用数据库。保留目录及卷可以重测。只需回收临时数据库时，用下面的命令预览并逐项确认。工具要求临时标记、停机锁、实例名、标签、卷名与挂载全部相符，存在其他容器时拒绝。不会清理用户镜像、备份、全局缓存或服务目录。测试者需另外保管或销毁产生的私有目录、备份及镜像。

```bash
bash tools/dispose-test.sh
bash tools/dispose-test.sh --confirm "$(cat "$NINOID_CLOUD_HOME/instance")"
```

### 交互流回归

使用独立的四槽测试节点，确保项目可创建七种配置，客户端凭据目录只含测试项目所需的证书、回环地址和 `demo.token`。执行前配置 `NINOID_CLOUD_HOME` 和测试专用的 `NINOID_TEST_DISPOSABLE=1`。不要对工作项目运行。每项单独执行，回收完成后再开始下一项。

```bash
python3 tests/terminal_burst.py
node tests/product.mjs --measure-viewer
node tests/product.mjs
```

第一项用逐字节帧测试短时间的输入突发。第二项对每个构建测四个全新上下文。先在源码目录执行 `NINOID_VIEWER_MODULES=1 ./cloud build`，再用已安装的 esbuild 0.28.1 执行 `./cloud build`，分别以这两个版本重启独立 Controller。用 `./cloud --json build-info` 确认 `viewer` 的值。第三项包含创建、接管、交还、独立 Bot 和应用的界面测试。只保存最后一行脱敏 JSON。`tools/products.py` 分别复算中位数、断线数量和回读断言。
