# Studio 与虾豆的隔离回归

Ninoid 独立构建创作服务、Studio、Hub 和测试夹具。虾豆提供账号、PostgreSQL、RustFS 和跨服务测试执行器。

## 账号服务部署包

在隔离环境构建共享包和 SDK 后，按[业务验收](../../../docs/api/business-verification.md)设置 `NODE_ENV=test`、`DATABASE_URL`、`MINIO_*` 和 `SHADOW_TEST_OBJECT_STORE=1`。数据库用户需要能创建和删除临时数据库，对象存储用户需要能创建和删除空间。使用专用的回环实例，主机名均为 `127.0.0.1`，PostgreSQL URL 不带额外查询参数。Redis 可选，也须使用独立测试实例。不要在生产机或共享数据库上运行。

以下命令使用 Node 24 和 pnpm 10.19.0，构建目录必须尚不存在。

```sh
pnpm --filter @shadowob/server build
context="$(mktemp -d)/accounts"
node apps/cloud/deploy/api-context.mjs "$context"
(
  cd "$context/deps" && pnpm --filter @shadowob/server install --prod --frozen-lockfile --ignore-scripts
)
cp -R "$context/runtime/." "$context/deps/apps/server/"
node apps/cloud/testing/account-package.mjs "$context/deps/apps/server" "$PWD/apps/server/dist/index.js"
```

[部署包验收](account-package.mjs)启动编译后的账号进程、完整 API 和调度器，省略第二个参数时只验证账号制品，使用随机回环端口和独立生成的临时凭据。验证无迁移记录的存量库保护、双进程并发空库迁移、禁用回执触发器或缺少钱包、流水引用、交易幂等键任一唯一约束时拒绝启动、首次创建管理员、普通用户权限、钱包与订单、重启保留会话、跨进程撤销后拒绝请求和正常退出。测试只清理自己创建的随机数据库、桶及测试对象。此项单独验证运行目录和生产依赖，网关、镜像和真实第三方服务另行验收。

[存量升级演练](account-upgrade.mjs)另建一个随机数据库，用部署包内的 SQL 还原到 `0170`，写入模拟的旧用户、好友、Space 消息、订单、权益、流水和报价。首次启动必须因重复登录地址拒绝迁移，原始数据库版本与余额都不能变化。为另一个测试用户更正地址后重新启动，使用原密码登录，核对原始 ID、已兑换的邀请会员、好友和消息、钱包与流水、订单与已购权益。重复的默认报价和旧制租赁条目应暂停，保留原价供复核。测试结束后删除演练数据库。

[旧库回放](account-upgrade.mjs)分别从共同版本 `0170` 和云电脑分支 `0173_native_harnesses` 升级。测试检查错误历史被拒绝、邮箱归属冲突时回滚、修正后迁移顺序完整、开发盘计划保留、原生模型来源可用和重启幂等。切换前参见[合并升级](../../../docs/architecture/service-rollout.md#云电脑与账号库合并升级)。

### 账号与创作服务联合验收

在同一条命令前加 `SHADOW_TEST_CREATIVE_ENTRY=/path/to/reviewed/creative/application.ts`，指定经过审核、已安装生产依赖并导出 `createApplication` 的独立创作服务测试入口。该入口仅在测试进程中加载。保持 `NINOID_SESSION_COOKIE` 未设置以验证默认设备 Cookie。测试通过 SDK 请求回环账号 HTTP，并对真实创作应用调用 Fastify `inject`。它验证从创作者 UUID 到好友通知和私信附件，再到个人及团队项目邀请、接受、群聊、附件与撤权的完整流程。无关账号、待确认邀请及同空间的其他项目均须拒绝访问。随后通过测试管理员调账与积分操作，核对插件直购、私信模板卡片购买、发行店铺校验、越权和错价拒绝、退款与重试、会员订阅和余额流水。全程使用测试账本。

### 电脑与托管接口

用上述隔离数据库和对象存储，在仓库根目录执行以下测试。覆盖 HTTP、WebSocket、跨账号资源目录、失效代次、开发盘归属、应用权限、托管调度和计量。测试构造临时用户、项目和工作负载。

```sh
pnpm --filter @shadowob/server exec vitest run \
  __tests__/cloud-pages.integration.test.ts __tests__/resource-directory.integration.test.ts \
  __tests__/studio-computer-control.integration.test.ts __tests__/computer-drive.test.ts \
  __tests__/computer-access.test.ts __tests__/computer-access-tools.integration.test.ts __tests__/computer-apps.integration.test.ts \
  __tests__/harness-studio-scheduler.integration.test.ts __tests__/native-bot-usage.integration.test.ts \
  --maxWorkers=1 --testTimeout=30000
```

实际挂载开发盘和进入桌面需要独立的 Linux 测试节点。分别按[开发盘验证](../drive/README.md#验证)和[交互访问验证](../../../docs/api/computer-access.md#本机端到端验收)运行对应集成用例。执行器安装、原生程序、节点隔离和跨机恢复另按[上线验收](../../../docs/decisions/rfc-0002-machine-connector.md#上线验收)验证。

## 执行入口

以下命令从虾豆仓库根目录运行。先按[独立验收](../deployment.md#独立验收)准备一套专用的测试数据库和对象存储，完成数据库迁移，并构建 `@shadowob/shared` 和 `@shadowob/sdk`。不要使用生产连接、个人会话、真实项目或工作中的开发目录。

| 原入口或验收范围 | 虾豆命令 |
| --- | --- |
| Ninoid `pnpm test:community` | `node apps/cloud/testing/integration.mjs --suite community` |
| Ninoid `pnpm test:runtime-release` | `node apps/cloud/testing/integration.mjs --suite flow chat-runtime-release` |
| Ninoid `pnpm test:plugin-development` | `node apps/cloud/testing/integration.mjs --suite flow plugin-development-flow` |
| 跨端类型覆盖 | `node apps/cloud/testing/integration.mjs --suite types` |
| 云端 Vitest，包括服务、Hub 和跨端契约 | `node apps/cloud/testing/integration.mjs --suite unit` |
| 跨端 Playwright | `node apps/cloud/testing/integration.mjs --suite browser` |
| 指定跨端行为 | `node apps/cloud/testing/integration.mjs --suite flow bot-harness-flow worker-checkpoint-flow` |
| 开发时的热更新 | `node apps/cloud/testing/integration.mjs --suite flow platform-hot-reload` |
| tasks、agents 独立打包和宿主安装 | `node apps/cloud/testing/integration.mjs --suite plugins` |
| 全量插件独立发布验证 | `node apps/cloud/testing/integration.mjs --suite inventory` |

### 准备测试树

为跨服务测试单独检出审核过的产品版本。`SHADOW_TEST_CREATIVE` 必须指向可丢弃的独立检出目录。禁止覆盖工作树、重写索引或在仓库间复制源码。

```sh
test "$(git -C "$SHADOW_TEST_CREATIVE" rev-parse HEAD)" = "$NINOID_SHA"
printf '%s\n' "$NINOID_SHA" > "$SHADOW_TEST_CREATIVE/.studio-revision"
export SHADOW_STUDIO_DIST="$SHADOW_TEST_CREATIVE/apps/studio/dist"
export SHADOW_COMMUNITY_DIST="$SHADOW_TEST_CREATIVE/apps/studio/hub/dist"
export SHADOW_TEST_RUSTFS=1
test "$(cat "$SHADOW_TEST_CREATIVE/.studio-revision")" = "$NINOID_SHA"
(
  cd "$SHADOW_TEST_CREATIVE"
  pnpm install --frozen-lockfile
  pnpm build
  pnpm --filter @ninoid/community build
  pnpm exec playwright install chromium
)
```

设置 `SHADOW_TEST_PLUGIN_ARTIFACTS` 为该构建生成的 `build/plugin-releases/<摘要>` 目录。执行器逐字节核对发行锁。


完整入口还需本机 Caddy 和虾豆 Web 的 Chromium。下列命令通过回环网关验证桌面登录页的多尺寸和语言切换、本地作品入口、真实账号、云项目和会话撤销。

```sh
export SHADOW_TEST_CADDY="$(command -v caddy)"
export SHADOW_TEST_BROWSER=1
export JWT_SECRET="$(openssl rand -hex 32)"
(
  cd apps/web
  pnpm exec playwright install chromium
  pnpm exec playwright test -c playwright.web.config.ts 06_platform --workers=1 --timeout=220000
)
```

## 社区交互回归

在隔离的创作服务集成环境运行 `node apps/cloud/testing/integration.mjs --suite flow browser-flow`，会使用同一临时数据库 schema 下的两个浏览器账号，验证好友搜索、私信、分享和协作邀请。

商家测试还可以接入已构建的 Hub。准备好本机测试数据库、Redis、对象存储和 Chromium 后，在 `apps/server` 里运行以下命令。目录指向 `apps/studio/hub/dist` 的绝对路径。

```sh
SHADOW_TEST_MARKET_BROWSER="$SHADOW_COMMUNITY_DIST" pnpm exec vitest run __tests__/merchant.integration.test.ts
```

浏览器只加载本地构建文件，并把接口请求交给测试进程中的账号服务。两个临时账号会完成文件商品上架、改价确认、购买与评价、下架后再次下载、退款和权限回收。省略变量时保留原有的接口测试。

## 覆盖与信任边界

跨端验收按[业务接入要求](../../../docs/decisions/infrastructure-and-creative-runtime.md)分别验证两个部署入口。完整服务和账号服务挂载的路由与实时事件不同。测试夹具通过后，还需核对目标网关的实际可达性、权限拒绝和撤权行为。

- Ninoid 的 `tsconfig.json` 逐文件列出需要云端服务的用例。Vitest、Playwright 和改动影响检查共用该清单。混合文件中可离线执行的用例继续在本地运行。新增用例默认走本地检查。
- 云端执行器为每次调用创建独立 RustFS 桶，仅向子进程传递测试所需环境。账号进程与创作服务使用同一临时数据库 schema，经回环 HTTP 和 WebSocket 通信。社区用例还核对报告的执行数量、失败数和清理结果。
- Ninoid 的 `test.yml` 仅在受信的 `main` 运行云端任务，包含运行时代码推送、定期检查和手动触发。将环境 `shadow-integration` 限制到受保护的 `main`，配置 `SHADOW_TEST_REVISION` 为虾豆完整提交 SHA，`SHADOW_TEST_READ_TOKEN` 仅允许读取指定仓库内容。凭据只供 checkout 步骤使用，检出后不保留。缺少版本或无权读取时任务失败。
- Pull Request 与其它分支仍执行本地构建及回归，并明确报告云端任务未运行。受信任务使用独立 PostgreSQL、RustFS 和临时网关，无需正式账号、生产密钥、外部登录或线上 DNS。
