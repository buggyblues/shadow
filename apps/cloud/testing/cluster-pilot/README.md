# RFC 0002 · 单机集群调度试验

[架构和决策](../../../../docs/decisions/rfc-0002-machine-connector.md) · [三轮样本](samples.json)

仅在授权的 Linux Docker 测试机上运行。需要本地 PostgreSQL 18 官方镜像和 node:24-alpine（仅借用其中的 shell 与 sleep）。测试进程拥有 Docker 管理权，禁止提供给租户或开放为服务。每轮新建独立、禁网、无端口、数据目录为 tmpfs 的数据库。仅该容器的本地套接字使用 trust。执行环境非 root、禁网、只读根、无 capabilities，限制为 64 MiB、0.15 CPU、16 PID。执行前确认有足够余量。

```sh
cargo fmt --check
cargo clippy --locked -- -D warnings
cargo build --locked --release
pg=$(docker image inspect postgres:18 --format '{{.Id}}')
sh run.sh ./target/release/cluster-pilot "$pg"
```

也可传本地缓存 PostgreSQL 18 的镜像 ID。跨机时只复制 Linux 可执行文件和 run.sh。每次以随机标签限定资源，正常或异常退出尝试清理。主机断电或强杀脚本后按该次 shadow.pilot 标签核对残留。样本使用 Linux x86_64、cgroup v2、runc、2 vCPU、约 3.6 GiB 内存，数据库限制 0.5 CPU、256 MiB。PostgreSQL 镜像 ID 前缀 57b23a0326ee，工作镜像 a014356ac290。

## 断言与计时

- 两个 Rust 子进程分别启动一条 psql 会话，屏障确认双方就绪后各自顺序提交 64 次独立事务。两者反序访问相同的 32 对请求键。以 READ COMMITTED 和池行锁串行检查预留。raceMs 包括进程创建、docker exec、屏障和 128 次申请。仅两个并行客户端，未测 128 并发或持续吞吐。
- 扩到四槽，两个模拟租户各有两个项目。校验同键不同项目冲突、租户超额拒绝、另一租户仍可使用配额。SET ROLE 切到两个普通角色，双方各看到两行，跨租户读取与备注更新均为零。仅 env 表应用 RLS，控制脚本使用临时数据库管理员。无生产身份、项目级策略、钱包或真实扣款。
- 仅 a/0 创建真实容器。createAndExitMs 从启动子进程至主动退出 42，包含预留查询及容器启动。恢复时按名称和标签核验 ID，检查进程和 tmpfs 标记，条件更新状态。twoRecoveriesMs 包括两次独立进程顺序核对，并断言仅一条用量事件。没有重启宿主机或 PostgreSQL。
- 调度代次切换后旧代次状态变更影响零行，排空期间拒绝新请求。removeAndReadmitMs 包括删除容器、检查残留、确认释放前仍满、释放后重新准入、核对另一租户两条预留不变。totalMs 从建表至最后核对，不含数据库容器初始化和最终清理。
- Rust 调用固定参数的 Docker CLI 与 psql。没有常驻节点服务、WSS 控制面、SQLx 连接池或跨机故障切换。单池行锁和全表计数只适合验证一致性。生产改用有界的池、节点、租户及项目计数和固定锁序，保持预留与操作同事务，并单独压测热点。
