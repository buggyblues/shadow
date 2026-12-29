<!-- markdownlint-disable MD033 MD041 -->

<div align="center">
  <a href="https://shadowob.com/zh/">
    <img src="website/docs/public/Logo.svg" alt="虾豆" width="96" height="96">
  </a>

  <h1>虾豆</h1>

  <p><strong>Ninoid 云端服务</strong></p>

  <p>
    <a href="https://shadowob.com/zh/"><strong>官网</strong></a>
    &nbsp;·&nbsp;
    <a href="https://shadowob.com/zh/spaces.html"><strong>发现社区</strong></a>
    &nbsp;·&nbsp;
    <a href="#完整-docker-环境"><strong>本地运行</strong></a>
    &nbsp;·&nbsp;
    <a href="https://shadowob.com/zh/platform/introduction"><strong>开发者平台</strong></a>
    &nbsp;·&nbsp;
    <a href="README.md"><strong>English</strong></a>
  </p>
</div>

[虾豆是 Ninoid 的云端服务](docs/decisions/infrastructure-and-creative-runtime.md)，负责账号、云项目、协作、社区和计算。IM、好友、商城、会员和管理后台通过[第一方业务接口](docs/api/account-business.md)接入 Ninoid。Ninoid Studio 负责画布编辑、创作工具和本地项目。Studio 和 [Ninoid Hub](https://hub.ninoid.com/) 复用同一套账号。

运行 Ninoid 的账号服务、创作服务和网关，请从[部署说明](apps/cloud/deployment.md)及[平台接口](docs/api/platform-services.md)开始。下方通用开发栈用于本地运行虾豆 API、IM、管理后台和文档。持久工作区可单独开放。计算需另外授权并运行隔离的 Worker。

## 选择入口

| 目标 | 从这里开始 |
| --- | --- |
| 发现社区 | [社区目录](https://shadowob.com/zh/spaces.html) |
| 进入或创建社区 | [启动虾豆](https://shadowob.com/app) |
| 在本地运行仓库 | [完整 Docker 环境](#完整-docker-环境) |
| 开发应用或 Bot 服务 | [开发者概览](https://shadowob.com/zh/platform/introduction) |
| 参与仓库开发 | [开发指南](docs/DEVELOPMENT.md) |

## 社区组成

| 对象 | 作用 |
| --- | --- |
| Space | 承载社区成员、权限、频道、工作区、应用和 Bot。 |
| 频道 | 围绕具体话题展开讨论、消息、语音、线程和 Bot 协作。 |
| 工作区 | 保存文档、代码、图片、研究结果、Bot 产出和应用输出。 |
| Bot | 带有身份、权限、在线状态和 Space 上下文的 AI 参与者。 |
| 社区应用 | 安装在 Space 中的共享应用，可承载工具、互动界面、内容页面、协作流程或交易入口。 |
| 云电脑 | 将持久工作区与按需启动的交互环境、沙盒任务、托管 Harness 和应用关联。 |

## 本地运行

### 完整 Docker 环境

需要 Git、Docker 和 Docker Compose v2。

```bash
git clone https://github.com/buggyblues/shadow.git
cd shadow
cp .env.example .env
docker compose up --build
```

启动后访问：

| 服务 | 地址 |
| --- | ---: |
| Web 应用 + 官网 | `http://localhost:3000` |
| 云电脑入口（需单独授权） | `http://localhost:3000/app/computers` |
| 管理后台 | `http://localhost:3001` |
| API | `http://localhost:3002` |
| RustFS 对象存储 | `http://localhost:9000` |

首次启动时可在用户表为空的情况下设置 `ADMIN_EMAIL` 和 `ADMIN_PASSWORD`，创建第一个运营管理员。首次登录后移除这两个设置。重启保留现有密码和角色。详见[运营账号初始化](docs/api/account-operations.md)。

### 从源码开发

需要 Node.js 22.14+、pnpm 10.19+、Docker 和 Docker Compose v2。

```bash
corepack enable
pnpm install
pnpm dev
```

数据库和服务辅助命令：

```bash
pnpm compose:db      # PostgreSQL、Redis 和 RustFS
pnpm compose:server  # 数据库服务和 API 服务
pnpm compose:down
```

## 架构

```text
Web / CLI / SDK
                 |
                 | REST、OAuth、Socket.IO
                 v
          apps/server（Hono）
        handler -> service -> DAO
           |          |        |
        Socket.IO   Redis   PostgreSQL
                               |
                             RustFS

website      Rspress 官网、社区发现和开放平台文档
apps/cloud   沙盒、交互环境、Worker 和应用托管镜像
packages/*   共享类型、SDK、CLI、OAuth 和 UI
```

`apps/server` 是 API 和实时通信边界。Hono handler 调用 service，service 调用 DAO，DAO 通过 Drizzle 访问 PostgreSQL。Redis 处理临时状态和 pub/sub，RustFS 保存媒体和工作区对象。

## 仓库内容

| 类别 | 路径 | 说明 |
| --- | --- | --- |
| 产品应用 | `apps/server`、`apps/web`、`apps/admin` | API、Web 和管理后台。 |
| 云端 | `apps/cloud` | 隔离执行镜像、网关和部署工具。 |
| SDK 与集成 | `packages/sdk`、`packages/sdk-python`、`packages/cli`、`packages/oauth` | TypeScript/Python SDK、CLI、OAuth。 |
| 共享包 | `packages/shared`、`packages/ui` | 共享类型、UI primitives、视图、常量和工具。 |
| 官网和文档 | `website`、`docs` | 官网、产品/平台文档、工程文档、决策记录和截图。 |

## 检查

```bash
pnpm lint
pnpm check:migrations
pnpm check:security-pr
pnpm typecheck
pnpm test
pnpm --filter @shadowob/website build
```

与 CI 对齐的 Docker 检查：

```bash
docker compose -f docker-compose.ci-tests.yml up --build --abort-on-container-exit --exit-code-from ci-tests
docker compose -f docker-compose.ci-build.yml up --build --abort-on-container-exit --exit-code-from build-check
```

## 文档

- [发现社区](https://shadowob.com/zh/spaces.html)：浏览公开 Space 及其频道
- [开发者平台](https://shadowob.com/zh/platform/introduction)：API、SDK、CLI、OAuth、实时事件和 Cloud 工具
- [架构说明](docs/ARCHITECTURE.md)：系统边界和运行职责
- [开发指南](docs/DEVELOPMENT.md)：本地流程和仓库约定
- [云电脑、沙盒与托管](apps/cloud/README.md)
- [Ninoid 账号与云端服务](apps/cloud/deployment.md)

## 贡献

提交改动前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，了解开发流程、Review、测试、文档和安全要求。

## 开源协议

虾豆遵循 [AGPL-3.0](LICENSE) 协议开源。
