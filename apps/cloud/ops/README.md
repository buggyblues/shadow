# Ninoid 数据备份与本地告警

线上运行入口仍为五个应用与存储容器。运维工具由宿主机普通部署用户的 cron 运行，直接使用已有 Docker CLI、Python 3.11+、GnuPG 2.4+ 和系统日志。没有新监听端口、外部通知或新增的 Docker socket 挂载。应用切换不必重装计划，每次检查从当前 Compose 清单读取服务名。

## 范围和恢复目标

- 每分钟检查一次，距上次成功快照 6 小时时开始下一份全量备份。失败后间隔至少 5 分钟重试，超过 6 小时 30 分钟未成功会告警。磁盘可用容量不足时停止新备份。最近 7 天全留，之后到 30 天每天留最后一份，并保护最近三份。只有新备份成功且最近三份密文校验通过后才清理过期包。不是连续 WAL 归档，不能承诺任意秒恢复。
- 仅备份 `ninoid` 数据库和 `ninoid-media`、`ninoid-workspaces` 两个私有桶的当前对象。先列对象，数据库计数和[逻辑导出](https://www.postgresql.org/docs/18/app-pgdump.html)共享一次 `pg_export_snapshot`。核对沙盒、Harness 检查点、插件、媒体引用，再读对象并复核清单。源对象变化、引用缺失、摘要不符、启用桶版本控制、新增数据库角色等均中止发布。只支持当前单一自定义角色和未版本化私有桶。
- `postgres.dump.gpg` 是加密的 PostgreSQL 18 自定义格式归档。`rustfs.tar.gpg` 包含加密清单、逐个编号的对象与摘要。对象名仅用作 S3 键。两条流均通过 [GnuPG 接收方公钥](https://www.gnupg.org/documentation/manuals/gnupg/GPG-Key-related-Options.html) 加密后落盘。`summary.json` 只有版本、聚合计数、密文校验与时间等运维信息。
- 备份不含镜像、OAuth 客户端密钥、部署环境文件、证书卷和第三方配置。保留可重建的发行包、受限的凭据恢复渠道和 Hub 验证材料。恢复私钥丢失将无法解密。密文摘要用于查损坏，不能证明来源可信，仅恢复可信 SSH 主机上的备份。
- 正式机本地轮换无法抵御整机丢失。恢复端每次执行 `pull.py` 才会新增独立副本，异地恢复点以最近一次成功拉取为准。演练回执超过 7 天会提醒。恢复副本与密钥分目录存放，均禁止进入源码。建议再将私钥离线保管。

## 初始化和检查

只在恢复端生成一次密钥。目录必须尚不存在。`recovery.asc` 与 `gnupg/` 为私密材料，文件权限 0600，未设置交互口令。正式机只接收 `recipient.asc`。换钥先归档旧私钥并单独核对，发布脚本拒绝自动覆盖已有公钥。

```sh
cd apps/cloud/ops
KEYS="$HOME/.local/share/ninoid-recovery"
sh init-key.sh "$KEYS"
sh publish.sh "$HOST" "$KEYS/recipient.asc"
```

在正式机 `~/ninoid-cloud` 执行以下命令。`tick` 只在需要时备份，`backup` 立即备份，`monitor --deep` 强制核验最新密文。`status` 读取最近采样，检查缺失或超过三分钟即返回失败。

```sh
python3 -B ops/current/ninoid.py tick
python3 -B ops/current/ninoid.py monitor --deep
python3 -B ops/current/schedule.py install
python3 -B ops/current/schedule.py check
python3 -B ops/current/ninoid.py status
```

`ops-data/status.json` 保存检查结果和待确认故障。`samples.jsonl` 保存有大小上限的历史样本。`alerts.jsonl` 及本机系统日志 `ninoid-ops` 记录告警。检查覆盖本机回环 HTTPS 的 SNI、证书、网关、两个后端、登录跳转、公开目录、匿名拒绝、容器重启、端口、协议授权人数、数据库连接、RustFS 两桶、磁盘、内存、负载、备份与恢复时效。一般故障连续两次触发，备份异常、计算授权越界、重启和端口漂移立即触发，同一故障每 6 小时提醒，恢复时只记录一次解除。整机停机或外部 DNS 故障需要独立探针才能发现。

- 备份异常先看 `backup.json` 的阶段码、剩余空间和容器健康。保留最后成功包和最近独立副本，修复原因后执行 `backup` 及 `monitor --deep`。
- 停止定时任务使用 `python3 -B ops/current/schedule.py uninstall`，只移除受管段。回退工具可将 `ops/current` 原子切回旧的已验证目录。不会切换应用、删除备份、修改存储卷或退出用户。
- 发布账号镜像时保留 `minio`、`postgres` 两个运行依赖并验证下面的集成测试。当前备份检查使用镜像内的这两个客户端。

## 在恢复端演练

从 `apps/cloud/ops` 运行。预先准备归档里对应的账号、PostgreSQL 与 RustFS 镜像，程序不自动拉取镜像。只有已信任、确认兼容的本地镜像才可用于演练。导入私钥到新机器时，在 0700 的 `$KEYS/gnupg` 内用 `gpg --homedir "$KEYS/gnupg" --import "$KEYS/recovery.asc"`，同时保留匹配的 `recipient.asc`。

```sh
COPIES="$HOME/Backups/ninoid-cloud"
ID=$(python3 -B pull.py "$HOST" "$COPIES" --keys "$KEYS")
python3 -B ninoid.py drill "$COPIES/$ID" --keys "$KEYS"
python3 -B pull.py "$HOST" "$COPIES" --keys "$KEYS" --ack "$ID"
```

演练先验证密文和解密结果，再向新建的[隔离网络](https://docs.docker.com/reference/cli/docker/network/create/)与[临时卷](https://docs.docker.com/engine/storage/tmpfs/)导入数据。运行 [pg_restore](https://www.postgresql.org/docs/18/app-pgrestore.html) 时遇错即退出。重新读取每张表的行数并回读每个对象，核对长度、SHA-256、元数据和持久引用。结果写到恢复端 `verified-<ID>.json`。不绑定端口、不挂载现有目录、不复用业务凭据。退出后只清理本次随机标签的容器和网络。演练实例每容器内存上限 1 GiB，超出时应准备独立的大容量恢复环境。演练时长不含下载、完整应用启动和流量切换。

真实故障先停止新写入，保留现场，选择已验证的可信快照。先演练，再在空白、隔离的新栈恢复数据库和两个私有桶，核对清单与逐项读取，恢复部署凭据并按需撤销旧会话。在测试入口验证账号、项目、附件和权限，确认后切换流量。当前工具只实现临时演练，不提供覆盖生产卷或自动切流命令。

## 测试

```sh
python3 -B -m unittest -v test_ops
NINOID_OPS_LOCAL="$RELEASE" NINOID_LOCAL_PROJECT=ninoid-test \
  DOCKER_HOST="$(docker context inspect --format '{{.Endpoints.docker.Host}}')" \
  python3 -B -m unittest -v test_local
```

集成测试只接受已有的本机专用 Compose 栈、回环证书和 Unix Docker socket。先取消 `DOCKER_CONTEXT`，测试会在临时目录生成独立密钥，恢复到全新实例并模拟密文损坏，验证告警、去重、重试和恢复。
