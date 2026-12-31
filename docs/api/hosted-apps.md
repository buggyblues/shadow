# 静态应用、社区游戏与摸鱼盲盒

工作区可以保留项目源码和私有文件。发布时选择静态输出目录的一个版本，或上传可直接打开的 HTML / ZIP。虾豆保存不可变的文件清单，沿用工作区的 RustFS 对象、去重、配额和回收。从 Ninoid 电脑发布独立网站或后端服务时，请使用[电脑应用库](independent-computer-apps.md)。已通过 `/api/cloud/hostings` 部署的托管程序仍使用原接口管理。社区试玩只接受静态游戏。

## 从私人版本到公开试玩

1. 使用当前站点的一方账号会话。写请求携带同源 `Origin`，JSON 请求携带 `Content-Type: application/json`。
2. `POST /api/v1/hosted-apps` 创建私人版本，返回 201。提交 `kind`（`app` 或 `game`）、`title`（1–100 字符）、可选 `description`（最多 500 字符）、`width` 与 `height`（各 160–4096，默认 960 × 540）和下表中一种 `source`。
3. `POST /api/v1/hosted-apps/{id}/publish` 允许作者把该游戏关联到社区动态。应用不能执行这一步。此时只有作者能打开游戏。
4. `POST /api/v1/notes` 创建动态，传入 `title`、`gameReleaseId`、`visibility: "public"`。使用 `POST /api/v1/notes/{noteId}/publish` 显式公开。动态修改、公开和撤回须发送 `If-Match: "1"`，其中数字是最新 `revision`。在已发布的动态上可用 `PATCH /api/v1/notes/{noteId}` 关联新版本或传 `gameReleaseId: null` 解除关联。发布一条动态需要标题和实际内容，游戏本身可作为内容。
5. 只有作者能绑定、替换或公开自己的游戏。同一版本最多出现在一条公开动态中。公开空间还要求空间未归档且作者仍有编辑权限。撤回用 `POST /api/v1/notes/{noteId}/unpublish`。动态和托管版本生命周期相互独立。

| 来源 | 字段 |
| --- | --- |
| HTML | `{"type":"html","html":"<p>Preview</p>"}` |
| ZIP | `{"type":"zip","base64":"…","entry":"dist/index.html"}`，可省略入口 |
| 工作区 | `{"type":"workspace","workspaceId":"…","revision":7,"path":"dist","entry":"index.html"}`，私有工作区内明确指定的单文件或目录，入口相对于目录 |

请求体上限 12 MiB。压缩包与单个文件各不超过 8 MiB，展开后最多 128 个文件、16 MiB。仅上传可共享的静态构建产物。拒绝路径穿越、链接、重复路径、隐藏文件和常见密钥文件名。文件名检查无法识别源码里的秘密。入口和脚本应当兼容离线运行，脚本依赖请提前打包。多文件包支持 HTML 中的相对脚本、样式、图片和样式中的相对资源。动态资源可使用 `window.hostedAsset("assets/cover.png")` 获取包内 Blob URL。

## 查询与撤销

| 请求 | 行为 |
| --- | --- |
| `GET /api/v1/hosted-apps` | 自己的有效版本。`after` 为上页末尾 UUID，`limit` 默认 30，上限 100。可按 `kind`、`visibility`（`private` 或 `community`）过滤，返回 `{items,nextCursor}` |
| `GET /api/v1/hosted-apps/{id}` | 元数据含 `id,ownerId,kind,title,description,width,height,entry,visibility,createdAt,revokedAt,playPath`。无权限或已下架返回 404 |
| `GET /api/v1/hosted-apps/{id}/play` | 只在同源 `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` 打开返回的 `playPath`。浏览器发送 `Sec-Fetch-Dest: iframe` 和 `Sec-Fetch-Site: same-origin`。响应使用独立的不透明源、禁用外部网络资源和缓存。没有原始对象地址或访问令牌 |
| `DELETE /api/v1/hosted-apps/{id}` | 仅作者可永久下架，返回 204。所有后续播放请求失效，保留关联动态的文字和讨论。最后一个引用释放后才会回收对象。已下载内容无法远程收回，Hub 会定时复查正在运行的版本 |
| `GET /api/v1/playbreak` | 游客可读。每轮从随机位置开始，以 `cursor` 继续，`limit` 默认 8，上限 50。返回 `{items,page:{nextCursor}}`。每项是含 `game:{releaseId,title,width,height,playPath}` 的公开动态。使用已有动态的点赞、收藏、评论和分享 |

## 举报和审核

`POST /api/v1/notes/{noteId}/reports` 仅接受公开动态，需登录。`reason` 可为 `spam`、`unsafe`、`copyright` 或 `other`，`detail` 最多 500 字符。作者不能举报自己。同一账号对同一动态重复提交只记录一次，返回 204。

`GET /api/v1/notes/reports/queue` 接受 `cursor` 和 `limit`，仅审核员和管理员可读。返回 `{items,page:{nextCursor}}`，每项有 `id,noteId,reason,detail,createdAt`。审核员可通过动态撤回接口停止公开。`PUT /api/v1/notes/reports/{reportId}/resolve` 提交 `{}` 并返回 204，仅结束该举报的审核。

## 客户端与验收

使用 [TypeScript SDK](../../packages/sdk/src/platform.ts) 或 [Python SDK](../../packages/sdk-python/shadowob_sdk/platform.py) 的 `ShadowPlatformClient`。依次调用 `createHostedApp`、`publishHostedApp`、`createNote`、`publishNote` 和 `listPlaybreak`。Python 方法使用相应的蛇形命名。播放使用浏览器沙盒，客户端不模拟浏览器的播放请求头。

见[隔离验收配置](../../apps/cloud/testing/README.md)。构建 Hub 后运行 `node apps/cloud/testing/integration.mjs --suite flow hosted-games-flow`，使用临时账号、数据库命名空间及两个临时对象桶验证真实发布和撤回流程。
