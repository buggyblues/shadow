# 独立 Linux 测试节点上的 Docker runc / gVisor systrap 对照

在**专用、空闲、无业务数据**的普通 Linux VM 上运行。节点无需 KVM。实测用 6 vCPU、7 GiB、无 swap、内核 6.8、cgroup v2 + cgroupfs、Docker 29.5.2 与 Python 3.12。其他规格先降低并发。不要在生产 Docker 守护进程上修改 runtime。使用专用节点、未挂载宿主目录的离线镜像和无凭据的测试账号。

## 准备

- 按 [gVisor 官方安装说明](https://gvisor.dev/docs/user_guide/install/)验证平台与发行包。保留同版本 runsc 和配套 gvisor-bin。仅在测试机的 Docker 配置中合并名为 runsc 的 runtime，path 指向已安装的 runsc，runtimeArgs 为 `["--platform=systrap"]`。保留默认 runc。事先记录 `runsc --version`、`docker info`、`uname -a`、节点规格与镜像 ID。
- 使用虾豆 [computer-access 镜像](../../images/computer-access/Dockerfile)，同节点对照用同一份镜像，包含 Chromium。预先准备标签 `shadow-computer-access:verify-chromium`。不同架构需记录各自构建摘要。首次在新内核验证宿主能运行 Chromium 自身沙箱。
- 在虾豆仓库根目录执行。测试脚本使用本机默认 Docker 上下文。不要使用 Python 的 -O 模式，探针依赖断言。压测期间不运行其他工作负载。

```sh
bench=apps/cloud/testing/runtime-comparison
out=$(mktemp -d)
python3 "$bench/isolation.py" --isolated > "$out/isolation.json"
python3 "$bench/compare.py" --isolated --levels 1 4 8 12 --rounds 2 "$out/samples.jsonl"
python3 "$bench/warm.py" --isolated --n 12 "$out/warm.jsonl"
python3 "$bench/compare.py" --isolated --relaxed --levels 4 8 12 --rounds 1 "$out/tolerant.jsonl"
python3 "$bench/compare.py" --isolated --supervised --levels 12 --rounds 1 "$out/supervised.jsonl"
python3 "$bench/jobs.py" --isolated "$out/jobs.jsonl"
python3 "$bench/test_summary.py"
python3 "$bench/summary.py" "$out" --price 1 > "$out/summary.json"
```

## 口径

1. samples 每批同时发起 n 个 docker run，第二轮交换顺序。desktop 标记 TCP 建连，RFB 首包另有 4 秒读超时。成功需要 RFB、PTY、文件、真实 Chromium 控件、鼠标、滚动、拖动、中英文输入、Enter 变色回显与渲染进程基础校验。echo 为到屏幕变色断言的累计秒数，含截图和轮询，不能解释成单次输入延迟。
2. tolerant 延长 RFB 和 PTY 等待到 35 秒、单个工具到 25 秒、页面轮询到 45 秒，额外记录 rfb 首包。仅诊断慢启动，原始超时仍应计入短期限组。desktop 及 rfb 的差值可分离握手等待。默认 125 秒为探针外层截止。supervised 额外复现 1.5 秒心跳，RFB 和 PTY 放宽到 100 秒，页面等待 80 秒，外层截止 180 秒。测试期限不是生产 SLA。
3. warm 每次启动 4 台，验证成功后逐批累积。按[交互网关](../../../server/src/ws/computer-access.gateway.ts)每 1.5 秒执行 touch 更新存活标记，仅复现心跳开销，未运行网关或数据库。全部就绪后等待 3 秒，空闲观测 15 秒。每桌面循环 5 次，每次依次执行 6 个真实工具调用。steps 单位为秒，依次是文件读取、列标签页、页面结构、点击、输入、截图。总耗时含 docker exec，单轮时延为 6 项之和。工具按站点回放，无真实外网、模型或用户资料。
4. 每台上限 1 CPU、1536 MiB、256 PID 和 512 MiB 工作 tmpfs。12 路为超额分配压力测试，禁止把短时实测峰值当作内存预留承诺。节点 CPU 取根 cgroup usage_usec 差值，包含 Docker、runsc 和测量开销。节点增量内存按根 cgroup anon + shmem + kernel 之和减批前基线，含共享内存，不含普通文件页缓存。冷测 100 ms、热测 50 ms 采样，可能漏过更短的峰。容器 memory.peak 与节点观测不可直接相加。空闲仅使用 warm 的 15 秒窗口，冷测后的短窗不用于推导常驻成本。
5. 每千次成本 = 节点小时价格 × 1000 × 批次总秒数 / (3600 × 成功数)。失败计入分子，全失败显示 null。价格 1 表示节点小时，换为合同价可计算同币种成本。只计活跃批次，另算准备、空转、存储、出口、冗余与调度损耗。P50/P95 为成功样本最近秩，不能用少量批次推断生产尾延迟。
6. [原版验收探针](../../images/computer-access/verify_cua.py)保持原样。对比脚本在内存中复用操作部分，以 socket.if_nameindex 检查仅回环。renderer.py.inc 要求渲染器无有效 capability、NoNewPrivs=1、Seccomp=2，并检查有无禁用沙箱参数。extraFilter 为空表示无法证明附加过滤层。此结果不能代替原版安全验收或隔离审计。isolation.py 检查 Docker 配置和不同容器的临时目录，未覆盖凭据代理、跨节点、网络出口或持久卷。

7. jobs 在同一节点发起 32 路离线 Python 任务，按 runc、runsc、runsc、runc 轮换。每个容器限 1 CPU、192 MiB、32 MiB 工作目录，无桌面。每任务在 tmpfs 创建 128 个 64 KiB 文件，构建 SQLite 索引，验证大小、文件内容和数据库完整性。每 25 ms 采样节点内存。记录 docker run 返回时间（含 CLI 和退出），不含随后删除容器。不能与常驻桌面或持久盘 IOPS 等同。

这些数据仅代表实验节点。部署前按[上线验收](../../../../docs/decisions/rfc-0002-machine-connector.md#上线验收)逐项核对隔离、网络和恢复。
