# 虾豆云端执行镜像

云端执行与部署归虾豆。当前交付与目标边界见[职责决策](../../docs/decisions/infrastructure-and-creative-runtime.md)，独立计算服务见 [RFC 0002](../../docs/decisions/rfc-0002-machine-connector.md) 和[直接托管指南](compute/README.md#选择要运行的资源)。下表记录现有镜像和 Worker 的用途。

虾豆 API 负责账号、授权、工作区和任务状态。专用计算宿主机上的 Worker 领取租约并运行容器。本目录提供镜像、构建工具和[部署与验收工具](deployment.md)。镜像本身不包含账号凭据，运行应用服务时无须安装本目录的依赖。

| 使用场景 | 镜像或入口 | 构建和运行说明 |
| --- | --- | --- |
| 存储健康检查 | `images/sandbox-runner/Dockerfile` | [本地探针](images/RUNNERS.md) |
| Node、Python 和文本统计任务 | `images/sandbox-runner/Dockerfile.jobs` | [任务、文件和配额](../../docs/api/sandbox-jobs.md) |
| 托管协议自检 | `images/harness-probe` | [Harness 自检](../../docs/api/harness-hostings.md) |
| 终端、文件、预览和远程桌面 | `images/computer-access/Dockerfile` | [交互访问](../../docs/api/computer-access.md) |
| 应用发布和访问域名 | `images/computer-access/Dockerfile.app`、`Caddyfile` | [应用托管](../../docs/api/workspace-apps.md) |
| 按需使用的 WebDAV 工具 | `images/workspace-mount` | 从仓库根目录构建，在容器中运行 `shadowob workspace webdav` |

云电脑使用共享工作区，文件和检查点写入 RustFS。登录账号默认可以管理自己的工作区和停止状态的电脑，容器执行仍需单独授权。启动多个计算宿主机之前先确认各宿主机能访问相同的数据库和对象存储，且有对应版本的执行镜像。

## Ninoid 云电脑与托管运行时（Rust）

用户提供 Bot、个人助理或应用。符合消息协议的程序和 HTTP 服务可直接发布，Linux 电脑按开发或交互需求选用。已由第三方运行的个人助理走 Studio 授权连接，保持原执行位置。下方开发版不内置通用 Agent，权限与上表的历史镜像相互独立。

[RFC 0002](../../docs/decisions/rfc-0002-machine-connector.md) 的新实现位于 [compute](compute/README.md)，提供 Rust Controller、Scheduler、Node Manager、Guest、管理 CLI 与同源控制台，支持按用途和区域报价、按会话派发、Web 终端与桌面、OpenSSH 接管、独立 Bot 和私有应用的版本发布。参阅[计算 API 和 SDK](../../docs/api/compute.md) 与[产品实测](compute/evidence/products.json)与[双运行时对照](compute/evidence/summary.json)。开发环境独立部署，不改现有线上路由。双运行时实验严格限定在独立测试目录。

## 本地检查

在仓库根目录使用 Node 24、npm 和带 pip 的 Python 3。持久化自检在临时目录使用本地测试包，不修改主机工具目录。

```sh
node --test apps/cloud/scripts/smoke/*.mjs
```

[镜像探针](images/RUNNERS.md)单独使用本机 Docker。需要验收完整任务时，请按表中的步骤启用沙盒 Worker、挂载工作区并检查任务输出。
