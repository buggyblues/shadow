# RFC 0002 · P4–P6 常驻服务单机实验

[设计与结论](../../../../docs/decisions/rfc-0002-machine-connector.md) · [独立样本](samples.json) · [上一轮一次性进程](../cluster-pilot/README.md)

同一 Rust 可执行文件按参数运行三个独立常驻进程，另有 `init`、`bench`、`serve` 和 `smoke` 实验入口。只用于授权的独立 Linux Docker 测试环境。三项服务均无内置退出计时，测试驱动负责启动、故障注入、重启和最终回收。不会安装系统服务。外部 SDK、平台 API 和默认连接器保持不变。

## 部署和复测

依赖本地 Docker Engine 的 Unix socket、cgroup v2、OpenSSL、GNU timeout、Bash 与预缓存的 PostgreSQL 18 和 node:24-alpine 镜像。后一个镜像只运行 /bin/sleep。测试机至少预留 1 GiB 内存、1 CPU 及每进程 1024 个文件描述符。实际基线为 2 vCPU、约 3.6 GiB 内存、Docker 27.5.1、runc。实测镜像 ID 前缀分别为 57b23a0326ee 和 a014356ac290。

```sh
cargo fmt --check
cargo clippy --locked -- -D warnings
cargo build --release --locked
pg=$(docker image inspect postgres:18 --format '{{.Id}}')
for n in 64 128 256 256 128 64 128 64 256
do
  CLIENTS=$n bash run.sh ./target/release/cluster-lab "$pg" || exit 1
done
```

单独常驻使用 `bash run.sh ./target/release/cluster-lab "$pg" serve`，前台运行至 Ctrl+C，输出回环地址和私有工作目录。Rust 监控进程每 250 ms 检查子进程，整个进程组累计重启上限为八次。用 `smoke` 替换 `serve` 可启动相同监控流程，强制停止节点并断言它以更高代次重新登记后退出。压测使用独立故障注入驱动，不将其耗时视为守护进程的重启时限。停止实验即清除临时数据，不能将其作为持久集群部署。

也可传入本机缓存的 PostgreSQL 18 镜像完整 ID。异机构建时只需复制目标 Linux 可执行文件和 run.sh。脚本为每轮创建权限 0700 的独立目录、短期自签证书、节点凭据和四份项目凭据。PostgreSQL 禁网、数据目录使用临时内存盘，只开放私有目录内的 Unix socket，限 0.6 CPU、256 MiB。服务运行不使用 Docker CLI、psql、Node 或 Python。Shell 和 OpenSSL 仅用于准备与清理实验。异常中断后按当次目录内 run 文件的 shadow.lab 标签核对资源，避免操作其他容器。

## 服务与权限边界

- `controller` 在回环随机端口接受 WSS，客户端信任本轮证书并校验 localhost。握手限 4 秒、单消息 8 KiB、总连接数 400。注册时验证节点随机凭据摘要，事务递增连接代次。旧代次不能提交状态。控制器按每次请求传递项目凭据摘要，不缓存授权结果。
- `scheduler` 通过工作目录下的私有 Unix socket 接收控制器请求，使用 tokio-postgres 和受限 lab_schedule 角色。PostgreSQL 函数 decide 在同一事务中重新验证租户、项目和凭据，按节点加锁，处理幂等、冲突、失联、排空、CPU 与内存配额。在原请求键上重放返回当前状态，参数变化拒绝。租户各限 200 毫核与 96 MiB，节点上限 400 毫核与 192 MiB。删除确认前持续占用配额。
- `node` 通过出站 WSS 注册，空闲约 200 ms 一次心跳，慢 Docker 操作期间也维持心跳。心跳超过 1.5 s 时拒绝新预留。通过 Hyper 直接操作 Docker Engine Unix socket，逐项核对名称、运行标签、容器 ID 与运行状态。禁网、只读根、非 root、无 capabilities、禁止提权、16 PID、固定镜像和命令。每次重连重新核对全量活跃环境，每 5 秒刷新核对。控制面使用 lab_control 角色和 report 函数，按环境去重启动及结束记录。
- `bench` 在同一 VM 上运行独立 WSS 客户端。每轮检查错误节点凭据、伪造租户与项目、保持连接时撤权、跨租户读取和删除、同键异参、旧代次回执与四条计量记录。授权表中有两个实验租户、每租户两个项目。每轮四个容器，两租户各两个，项目分布由竞争顺序决定。

实验采用同一系统账号、私有目录和本地 PostgreSQL trust，进程角色是逻辑划分。同一宿主账号仍能访问各进程文件和 Docker，不能用来证明宿主级最小权限。试验未接生产账号、钱包、RLS 或跨主机身份签发。后续需分别部署系统账号、凭据和数据库认证，限制节点权限，补足证书轮换、撤权后终止运行环境、节点本地持久账本及断网后的执行租约。不得开放公网或运行不可信任务。

## 指标定义

每轮输出三行 JSON。samples.json 按原始顺序合并同一轮的三行。setupMs 为全部客户端并行建连时间。连接成功后每条连接连续发八次独立申请，每条连接至多一项等待响应。decisionMs 和 rps 只统计决定，p95us 和 p99us 为客户端测量的单请求往返微秒值，使用最近秩。只有四项 accepted，其余为 quota 或 full。allReadyMs 从开始发申请到确认四个不同容器运行，包含排队，不含建连。未运行真实应用。

usage 数组依次记录 Controller、Scheduler、Node Manager。cpuTicks 从建连前到决定完成，时钟频率为 100 Hz。零差值表示低于计时分辨率。rssKiB 是全部连接仍保持时的常驻集，peakKiB 为进程启动到该时刻的高水位，各进程峰值不保证同时出现。不含 Docker、PostgreSQL、容器与压测端。故障阶段另计。

每轮再用 128 个已建连客户端各重放八次成功申请，首批发送后强杀 Scheduler，等待至少 50 ms 再启动。unavailable 时客户端等待 20 ms 并使用原键重试。retryResponses 仅统计该批客户端的重试响应，replayRecoveryMs 从强杀前至全部 1024 次成功重放结束。单独停止 Node Manager，offlineMs 从停止到检测心跳过期。nodeReverifyMs 从启动新节点进程至四个原 ID 经新代次核对完成。controllerReverifyMs 从强杀 Controller 到同样的核对完成，含重连退避。数据库状态约每 20 ms 轮询。服务恢复由测试驱动拉起，未验证系统服务自动拉起、数据库重启、网络分区或整机迁移。

追加常驻监控入口后，单独执行了 smoke 和[一轮 256 连接回归](regression.json)。监控进程成功重启节点并观察到新代次，回归样本不计入九轮统计。
