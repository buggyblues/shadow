# Linux 个人开发盘

本组件服务于 Ninoid Desktop 的[交互电脑](../../../docs/api/computer-access.md#开发盘与登录)。节点上的 Rust 进程为每个活跃租约提供一块加密文件系统。电脑关机后保留磁盘，释放来宾和挂载进程。主目录中的受支持登录由[私人登录服务](../deployment.md#保留个人登录)独立保存。

## 三个数据边界

| 位置 | 持久化 | 可见范围 |
| --- | --- | --- |
| `/projects`，`/scratch` 指向这里 | 节点本地 SQLCipher 文件，保存内容、目录、权限、链接、时间及工具链 | 本人打开的终端、桌面和该电脑中的进程 |
| `/work` | 现有的版本化工作区，经文件通道同步 | 文件面板和经过单独授权的项目交付流程 |
| 受支持的浏览器及 CLI 登录 | 本人同意后单独加密，独立密钥与检查点 | 在该电脑上执行的程序可能使用登录信息 |

项目目录和凭据副本有不同的生命周期。不要把令牌放进仓库地址、脚本、历史或交付文件。删除登录副本不会检查用户文件，也不会撤销服务方令牌。运行不可信程序应使用不带个人登录的独立环境。

## 节点准备

1. 用独立的非 root Linux 服务账号，确保可以使用 `/dev/fuse`、`fusermount3` 和本机 Docker，具备 Rust 工具链、C 编译器、OpenSSL 开发文件与 pkg-config。Docker 权限属于受信管理边界，只交给节点服务。生产环境应使用专属数据分区、外部密钥保管和独立备份存储。禁止多台节点共享同一个可写 SQLite 文件。
2. 先应用 [0187](../../server/src/db/migrations/0187_computer_drives.sql) 和 [0191](../../server/src/db/migrations/0191_drive_plans.sql) 及全部前置迁移。账号服务和交互网关一起升级，旧网关退出后再开通。授权、路由、账号与工作区桶继续使用[现有配置](../../../docs/api/computer-access.md#部署)。
3. 按[联网镜像说明](../../../docs/api/computer-access.md#受控公网-https)构建 `shadow-computer-access:net`。即便只用离线桌面也复用该基础镜像。出网需要单独授权，部署开发盘不会打开网络。以下命令从仓库根目录执行。

```sh
cargo build --release --locked --manifest-path apps/cloud/drive/Cargo.toml
export SHADOW_DRIVE_BIN="$(realpath apps/cloud/drive/target/release/ninoid-drive)"
docker build -f apps/cloud/images/computer-access/Dockerfile.drive \
  --build-arg DESKTOP_IMAGE=shadow-computer-access:net \
  --build-arg DRIVE_UID="$(id -u)" --build-arg DRIVE_GID="$(id -g)" \
  -t shadow-computer-access:drive apps/cloud/images/computer-access
export SHADOW_DRIVE_IMAGE="$(docker image inspect shadow-computer-access:drive --format '{{.Id}}')"
```

若设置了 `CARGO_TARGET_DIR`，请使用实际构建产物的规范绝对路径。镜像用户、宿主挂载账号的数字 UID/GID 必须一致且非零。不能使用 `allow_other`、`--privileged`、可写宿主机根目录或向来宾传递 FUSE 设备来绕过权限错误。

| 网关及节点管理命令的变量 | 要求 |
| --- | --- |
| `SHADOW_DRIVE_BIN` | 受信的绝对路径，普通可执行文件，属主为 root 或服务账号，组和其他人不可写 |
| `SHADOW_DRIVE_ROOT` | 已创建、属主为服务账号、0700 的规范绝对路径。每个 Docker daemon 使用自己的持久目录 |
| `SHADOW_DRIVE_KEY_FILE` | 权限 0600、属主为服务账号、无链接的 32 字节独立随机二进制密钥。只传文件路径。不得复用会话或登录密钥，不挂进账号 API 和来宾 |
| `SHADOW_DRIVE_IMAGE` | 上述带 `shadow.drive=v1` 的不可变镜像 ID。保留原 `SHADOW_ACCESS_IMAGE` 服务未开通的电脑 |
| `SHADOW_DRIVE_BUDGET_MIB` | 该节点允许预留的物理空间，独立于来宾 `/work` 内存盘。两块 4096 MiB 盘可设 32768，需核对实际余量 |
| `SHADOW_DRIVE_BACKUP_ROOT` | 可选的独立备份挂载，0700，不能与磁盘目录重叠。恢复时需要同一节点身份、控制库记录和专用密钥 |
| `SHADOW_DRIVE_COLLECT` | 设为 `1` 时，网关在节点公告后最多处理一条已提交的销毁记录。默认手工回收。未知文件、异常链接、写锁未释放时保留并排查 |

节点每次按 `ceil(3.04 × 容量 MiB) + 192` MiB 预留，覆盖数据库上界、写前日志和额外空间。新申请加入后，预留合计不可超过节点预算，宿主可用空间需至少达到合计再加 512 MiB。这个检查对已写入的文件仍保守预留，独立分区和宿主硬配额仍然必要。删除大文件后逻辑用量立即降低，后台分批回收的页可供本盘复用。文件大小可能保持历史峰值，不能用当前逻辑用量计算物理成本。

## 分配与检查

以下命令在可信管理环境执行，`DATABASE_URL` 指向对应控制库。使用该电脑所有者的真实 UUID 及已获授权的电脑 UUID。控制库、Docker 和密钥路径都不得通过客户请求设置。

```sh
pnpm --filter @shadowob/server cloud:drive plan "$USER_UUID" 4096 400000 2
pnpm --filter @shadowob/server cloud:drive stats "$USER_UUID" "$PC_UUID"
pnpm --filter @shadowob/server cloud:drive check "$USER_UUID" "$PC_UUID"
```

- `plan USER MiB ENTRIES COUNT` 设置该账号今后创建个人交互电脑时的规格和总名额。已有的手工盘、休眠盘和预留中的盘都占名额。仅适用于已有创建、代码、交互权限的账号，不撤销项目权限或自动改造旧电脑。`unplan USER` 只移除未来的默认分配，旧盘继续绑定。
- 对已有电脑，先手动保存临时盘上需要的文件，休眠后执行 `pnpm --filter @shadowob/server cloud:drive provision "$USER_UUID" "$PC_UUID" 4096 400000`。不自动迁移已经丢弃的临时目录。必须是本人的独立电脑，不能有活动租约或冲突的 Bot 工作区、桌面授权。相同规格重复操作只核对原盘，不能重建或扩容。支持 16–65536 MiB，64–2000000 个条目。上限是参数范围，实测规模见 RFC。
- `stats`、`check`、`backup`、`verify-backup` 和 `recover` 只允许停止或休眠且无租约的电脑。`check` 验证页认证、数据库完整性、外键、逻辑用量与条目数。遇到校验失败、密钥错误、缺盘或版本倒退必须保留现场。不得清空绑定换一块新盘。

## 备份、恢复与退役

管理命令只接受 `SHADOW_ACCESS_USERS` 中的账号。先在控制面阻止启动，核对所有者、电脑、节点、无活动任务和写锁。以下操作相互独立，不要串成一个自动化脚本。

1. **备份**　先 `check`，再运行 `pnpm --filter @shadowob/server cloud:drive backup "$USER_UUID" "$PC_UUID"`。页校验与 WAL 检查点完成后复制密文，以磁盘标识和提交序号命名，禁止同名覆盖。记录返回的 `usage.seq`。用独立通道保存相同检查点的控制库、磁盘绑定和密钥版本，备份目录应落在独立的受保护存储。私人登录和工作区分别走自己的备份流程。
2. **恢复演练**　运行 `pnpm --filter @shadowob/server cloud:drive verify-backup "$USER_UUID" "$PC_UUID"`。命令只使用控制库的当前绑定和检查点，把加密归档恢复到节点私有目录中的全新临时位置，验证完整性和逻辑用量后清理。不会打开或重建原盘，也不更新控制库。节点需有足够空间容纳一份数据库副本及至少 512 MiB 余量。核对返回的序号、条目数和逻辑字节数。
3. **恢复**　保持停机。隔离故障盘并保留原件，在原节点、原绑定下恢复，目标目录必须不存在或仅有写锁。核实归档序号恰好等于控制库检查点。运行 `pnpm --filter @shadowob/server cloud:drive recover "$USER_UUID" "$PC_UUID"`。在同一文件系统的暂存目录中检查密钥、归属、版本和完整性，通过后原子安装。再次 `check`，随后启动并在用户终端验证 `git fsck --full`、依赖导入和项目离线测试。不得调低检查点、改写节点身份、覆盖损坏的原件或用旧档顶替新提交。找不到匹配的档案时中止并升级为数据恢复事件。
4. **退役**　用户停止电脑，确认同时删除开发盘。数据库提交后，原节点只处理 `cloud_retired_drives` 中的记录。可在原节点运行 `pnpm --filter @shadowob/server cloud:drive collect "$DISK_UUID"`，或开启前述单条自动回收。回收只处理已解绑定、无写者、目录成员符合预期的在线副本。清理失败保留退役记录。归档和控制库备份有各自的保留期，需单独执行删除及审计。

备份不是持续复制。当前恢复命令只支持同一节点身份下的精确检查点。若需要切换节点、灾备演练或密钥轮换，先隔离原写者并另行验证迁移流程。不要直接替换主密钥。不要在电脑运行中复制数据库和日志文件。

## 验证

从仓库根目录运行。容器和集成验证只放在获授权的隔离 Linux 测试节点，使用测试目录、专用密钥和已应用上述迁移的临时 PostgreSQL。`verify-development-drive.py` 需要启用 Python 断言、非 root 账号可用的 FUSE、独立临时空间和足够的磁盘余量。保留结果中的阶段、耗时、数据规模和采样峰值，勿保存密钥。

```sh
cargo test --locked --manifest-path apps/cloud/drive/Cargo.toml
python3 -B apps/cloud/testing/verify-development-drive.py --binary "$SHADOW_DRIVE_BIN" --mib 1024 --files 100000
pnpm --filter @shadowob/server exec tsx scripts/verify-computer-drive.ts --isolated-test
SHADOW_TEST_DRIVE=1 pnpm --filter @shadowob/server exec vitest run __tests__/computer-drive.integration.test.ts
```

第一组校验权限、配额、损坏、回滚和归档。第二组覆盖大文件、小文件、离线恢复、回收和同步后中断。第三组挂载两块盘并启动两个独立来宾。最后一组在临时数据库模式中校验同权租户、节点绑定、并发申请、回执、退役和恢复。详见 [开发环境和访问权限](../../../docs/decisions/rfc-0002-machine-connector.md#开发环境和访问权限)。
