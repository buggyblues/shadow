# 云电脑应用会话

电脑所有者可以授权应用在指定云电脑上提交和管理自己的轮次。项目 Bot 使用[原生 Bot 托管](project-agents.md)。应用会话只对获批的应用有效，不可转移。

## 应用协议

[完整服务](../../apps/server/src/bootstrap/application.ts)与[账号服务](../../apps/server/src/platform-api.ts)使用同一套[应用授权处理器](../../apps/server/src/modules/applications/routes/application-session.handler.ts)。

| 所有者授权路径 | 应用请求前缀 | 挑战前缀 | 请求凭据 |
| --- | --- | --- | --- |
| `/api/cloud/computers/{id}/applications` | `/api/cloud/applications` | `application-session-v1:` | `Bearer application_<secret>` |

## 授权 API

电脑所有者使用[账号凭据](platform-services.md#工作区和计算权限)访问所有者授权路径。应用不能代替所有者批准请求。

| 请求 | 结果 |
| --- | --- |
| GET | `{sessions}`，仅含未过期且未撤销的授权 |
| POST `{challenge}` | 201，`{id,code,createdAt,expiresAt}`，同一电脑的同一有效请求重试为 200 |
| DELETE /{sessionId} | 200，`{id}`，立即撤销 |

每台电脑最多五个有效会话，第六个返回 429。冲突、过期或被撤销的 challenge 不能重复使用。挑战值为 64 个小写十六进制字符。面板用 Web Crypto 创建 32 个随机字节，按小写十六进制编码为 secret。将上表对应的挑战前缀与 secret 拼接，按 UTF-8 编码后计算 SHA-256，小写十六进制摘要即 challenge。仅把 challenge 放到授权链接。短码为该摘要前八位转大写，供用户核对。禁止把 secret 放入 URL、项目文件、浏览器存储、日志或 Studio 配置。

## 面板 API

请求相对于上表对应的应用请求前缀。使用无 Cookie 的跨源请求，在 `Authorization` 中显式携带对应凭据。账号 JWT 无法代替应用证明。服务端逐次检查有效期、电脑所有权和授权，执行操作还要检查运行策略。

| 请求 | 结果 |
| --- | --- |
| GET /session | 正等待批准时返回 202 和 `{pending:true}`。批准后为 `{pending:false,expiresAt,project:{name,revision},turns}`，最多 20 个本会话的轮次 |
| POST /turns | `{clientId,text,revision}`，返回 `{turn,replayed}`，沿用项目队列 |
| POST /turns/{turnId}/cancel | 仅允许本会话的轮次，返回 `{turn}` |
| DELETE /session | `{disconnected:true}` |

过期或已撤销的会话返回 410，跨会话取消返回 404，工作区版本不符返回 409。会话只可查询该授权提交的轮次，无法读取整个项目历史、开通机器、操作发布和交易。面板只把回复当纯文字显示，插入草稿需要用户动作。

## SDK 与验证

TypeScript SDK 支持 listApplicationGrants、approveApplicationGrant、revokeApplicationGrant、getApplicationSession、sendApplicationTurn、cancelApplicationTurn、disconnectApplication。Python 对应 list_application_grants、approve_application_grant、revoke_application_grant、get_application_session、send_application_turn、cancel_application_turn、disconnect_application。前面三项为所有者操作。其余方法的首个参数为面板 secret。

[协议测试](../../apps/server/__tests__/project-agent.integration.test.ts)覆盖批准、错误证明和撤权。部署验收还须通过实际网关验证允许的入口，测试夹具自行挂载的路由不能代表部署配置。
