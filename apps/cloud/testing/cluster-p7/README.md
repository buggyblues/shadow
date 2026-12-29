# RFC 0002 P7 · 同机共享环境对照

[决策与结果](../../../../docs/decisions/rfc-0002-machine-connector.md) · [阶梯](steps.jsonl) · [连续](continuous.jsonl) · [同时入队](burst.jsonl) · [隔离观察](isolation.txt)

## 复现前提

只在隔离的 Linux x86_64 测试 VM 上运行，使用 cgroup v2、systemd 驱动、Docker、Rust、Python 3、curl 和 zstd。Docker 用户持有管理权限。外层容器是运行 OCI 工具的实验夹具，使用自己的 PID 和网络命名空间，禁网、无宿主挂载。因嵌套创建挂载和回环接口需要，外层额外获 SYS_ADMIN、NET_ADMIN 并放宽外层 seccomp 和 AppArmor。只允许本仓库固定、受信的测试输入，勿部署为公共节点或对外提供参数。内层进程无有效 capabilities，UID 1000，根只读，使用自己的 32 MiB tmpfs、noNewPrivileges、禁网。没有修改宿主守护进程及默认运行时。

实测节点为 2 vCPU、3660 MiB、Linux 6.8.0-49-generic、Docker 27.5.1、无 KVM。保留原有后台服务。测试使用 node:24-bookworm-slim（镜像 ID 前缀 98f9bb5782a8，Node 24.24.0），Git 2.39.5、ripgrep 13.0.0、FFmpeg 5.1.9。使用 [gVisor 官方发行包](https://gvisor.dev/docs/user_guide/install/) release-20261226.0，核对 SHA-512。宿主 runc 1.2.4 所需 GLIBC 2.38 在该镜像中不可用，改用 Debian 包 1.1.5+ds1-1+deb12u1。结果只代表上述组合。复现脚本用当前 Debian 签名仓库，复测请记录实际版本。依赖的 semver 源码来自镜像内的 npm，脚本验证指定版本生成的补丁摘要，源码变化时应重新审查样本。

## 操作

先在本目录离线执行 `python3 summary.py` 即可从样本重算。实机重跑请在新的私有临时目录中使用本实验的副本。确保已缓存 Node 基础镜像，预留足够内存和磁盘。prepare.sh 只为创建模板访问软件源。实测是分步构建，脚本合并了已验证的构建步骤。

```bash
set -euo pipefail
id=sp7-$(openssl rand -hex 8)
echo "$id"
rustc --edition 2021 -O p7.rs -o p7
bash prepare.sh "$id"
python3 audit.py "$id" > isolation.txt
bash bench.sh "$id" runc:1 runsc:1 runsc:2 runc:2 runc:4 runsc:4 runsc:6 runc:6 > steps.jsonl
ROUNDS=17 bash bench.sh "$id" runc:4 runsc:4 > continuous.jsonl
BURST=1 ROUNDS=1 bash bench.sh "$id" runsc:4 runc:4 > burst.jsonl
python3 summary.py
docker ps -a --filter "label=shadow.p7=$id"
docker image rm "$id:runner"
```

请保留每批原始输出和退出状态。发生异常时根据本次唯一标签确认残留容器并逐项回收。脚本每档启动前要求 MemAvailable 至少为 600 MiB 加上全部环境内存预算，每批发任务前检查 540 MiB。单个外层限制 0.5 CPU、144 MiB、无额外 swap、140 PID。6 路的 CPU 预算已超出物理容量，用来观察拥塞。数据只含成功完成且通过断言的运行，调试期间的版本冲突和启动失败在 RFC 单列。

## 负载与度量

- Rust 负责压力驱动，Docker CLI 仅负责创建外层实验容器。每个内层 Bash 执行脚本处理一个租户的固定任务。工作流程包含复制真实 semver 工程、Git 初始化与提交、rg 查找、变更 JS、Node 测试、校验补丁可逆与摘要、打包验包。再对 FFmpeg 生成的两秒测试片进行缩放与 H.264 编码，ffprobe 校验 48 帧和租户标记。工作目录逐任务保留，文件累计计入内存。没有在线模型推理、浏览器桌面或生产项目数据。
- 两个租户按槽位交错分配，每个环境使用不同标识。单路为基线。独立的 audit.py 替换固定入口为 audit.sh，两个实例都写完同名文件才核对，删除 A 后 B 再验。只验证指定配置和可见结果。两层均有独立的外层容器，不能归因于内层单独阻止了跨租户访问。
- 每档第 0 轮校验冷环境，不参与稳态统计。startupMs 从发起外层 Docker 到内层 Bash 就绪，包含 Docker 启动。codeMs 和 doneMs 从同一轮发起到收到对应输出。wallMs 取该轮最后一项完成耗时。每档先同步发任务，全部完成后才进下一轮。吞吐按成功数除以各轮 wallMs 之和。P95、P99 使用最近秩。每档单次启动，短样本只用于找拐点。
- cpuUs 为外层 cgroup 的 usage_usec 差，包含内层运行时和任务。idle、current 为各环境 memory.current 总和，peak 为各环境 memory.peak 之和，单位字节。峰值可能不同时出现。计量不含宿主 Docker 守护、客户端、模型或其他服务。缓存页由内核记账，结果不可推算长期密度。每千任务节点小时等于 1000 除以每秒成功数再除以 3600。
- 连续组为四个固定环境，每个预热一次再执行 16 轮。另起四个预热环境执行突发组，64 个 Rust 请求线程在屏障后同时提交，两个模拟租户各 32 项，各自固定两槽，每槽独立 FIFO。spans 数组为请求编号、入队、开始、完成，后三项是相对最早入队的微秒。奇数属于 A，偶数属于 B。仅测本地队列，未串联 P6 WSS 与授权数据库。勿把连续组同步批次的推算值当成突发实测。
