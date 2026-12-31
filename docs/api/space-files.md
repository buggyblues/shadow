# Space 文件与付费交付

## 工作区归属

一个 Space 对应一个共享文件工作区。它和云电脑的私有磁盘、项目附件、Bot 工作区分别管理。完整服务保留 `/api/servers/:serverId/workspace` 路由。列表、搜索、目录下载、文件历史以及复制和删除都检查当前 Space 成员身份。频道消息附件还要通过原频道访问检查。原频道变为私密、被删除或成员被移除时重新判断。客户端更新元数据不能移除来源信息。

- 上传新文件使用 `POST /api/servers/:serverId/workspace/upload`。先上传再编辑时使用本人通过 `POST /api/media/upload` 独立上传取得的 `url`。服务只允许把本人上传的对象或本文件已有版本写入文件和历史版本。普通外部 URL 作为元数据保存，不能用来取得内部文件签名。
- 普通文件复制到另一 Space 时需要两边的成员身份。副本归目标 Space。频道附件和受保护文件不能跨 Space 粘贴。剪切保留原客户端的复制后删除行为。需要保留文件 ID 时使用同一 Space 内的 `PATCH` 修改 `parentId`。
- 单次粘贴和 `/commands` 批处理都在事务内执行。复制、剪切或删除文件夹逐项检查后代。任一节点不可见时整体回滚。路径不允许 `.` 和 `..`。并发重名按既有规则自动加后缀。
- Space 图标接受本人上传的头像地址。旧客户端上传的普通媒体要先验证上传人，再解码重编码生成独立公开图标。原文件保持私有。频道附件不能直接发布为壁纸或付费文件。

## 交付与撤权

用户通过第一方 `GET /api/v1/business/entitlements/:entitlementId/download` 下载自己的有效文件权益。文件读取前和返回前均复查。历史查看入口 `POST /api/paid-files/:fileId/open` 签发五分钟内有效的查看凭据，只在签发设备或个人令牌仍有效、对应权益仍可用时接受。登录设备退出、个人令牌撤销或账号停用后须重新授权。优先使用返回的 HttpOnly Cookie 或 `x-paid-file-grant-token` 请求头。禁止记录查看凭据。

`WORKSPACE_FILE_IN_USE` 表示仍有未结束的文件权益。服务拒绝覆盖、删除、剪切和跨 Space 复制，允许保留 ID 的移动。先处理交付、续费或退款，或单独上传新版本。`MEDIA_UPLOAD_REQUIRED` 表示缺少本人的普通媒体上传记录，重新上传后重试。

## 升级验证

迁移 `0199` 按创建时间和 UUID 选取每个 Space 的首个工作区并建立唯一索引。其他工作区的文件放入 `Recovered-` 前缀的目录，保留原节点 ID、内容、版本和权限范围。`workspace_recoveries` 记录旧工作区元数据和新目录 ID，仅用于运维核对。核对节点总量时扣除新增的恢复文件夹。迁移不会为历史文件猜测上传人，已绑定的文件及版本继续可用。升级前签发的旧版查看凭据需要重新打开。回退时恢复一致的数据库备份和配套服务。

[跨 Space 与迁移用例](../../apps/server/__tests__/workspace-authority.integration.test.ts)和[支付与文件验收](../../apps/server/__tests__/commerce-account.integration.test.ts)覆盖并发创建、目录回滚、原始字节、订单授权和撤权。
