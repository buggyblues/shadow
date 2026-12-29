# 一次性沙盒任务

此版本供受信任的内部用户验证执行链路。每个任务启动一个临时容器。任务可指定工作区版本并将产物回写到 RustFS。API 负责鉴权、PostgreSQL 元数据和私有对象读写，只有单独启动的 Worker 需要 Docker 权限。

## 接口

Ninoid 网关要求[同源设备会话](platform-services.md#工作区和计算权限)。独立部署通用虾豆服务时也可以使用用户 Bearer JWT。仅创建任务需要账号位于服务器环境变量 `SHADOW_SANDBOX_USERS` 中（逗号分隔的用户 UUID，默认关闭）。移出名单后仍可查询和取消自己的任务。未登录返回 401，其他身份或未开放创建权限返回 403。任务不存在或属于其他用户均返回 404。

| 方法和路径 | 结果 |
| --- | --- |
| POST /api/cloud/sandbox-jobs | 新任务返回 202 和任务对象。相同账号、键及规范化参数重试返回 200 和现有任务。参数变化返回 409 |
| GET /api/cloud/sandbox-jobs/{id} | 200，任务对象 |
| POST /api/cloud/sandbox-jobs/{id}/cancel | 200，排队中立即取消，运行中登记取消请求，终态保持不变 |
| GET /api/cloud/sandbox-jobs/{id}/artifact | 成功后返回 200 和 JSON 产物，其他状态返回 409 |

```sh
curl -X POST "$BASE/api/cloud/sandbox-jobs" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: sample-1' \
  -d '{"task":"text-stats","input":"你好 world","timeoutSeconds":30}'
```

键为 1–128 个 ASCII 字母、数字或 `._:-`。JSON 请求上限 256 KiB，`text-stats` 仅允许上述三个字段。input 必填，最多 32768 字节 UTF-8，禁止 NUL。timeoutSeconds 为 1–300 的整数，默认 30，从领取开始计时，包含容器创建。缺键或参数非法返回 400。示例产物为 `{"bytes":12,"words":2,"lines":1}`。words 统计连续非空白片段，lines 按 CR、LF 或 CRLF 切分，保留末尾空行，空字符串计零行。

任务对象包含 id、task、timeoutSeconds、status、createdAt、startedAt、deadlineAt、cancelRequestedAt、completedAt。时间采用 ISO 8601，未发生的事件为 null。轮询至 succeeded、failed、timed_out 或 cancelled。运行中的取消先检查 cancelRequestedAt，Worker 每 500 ms 检查一次。正常情况下清理容器后进入终态，失联时按下方续租规则处理。排队状态为 queued，运行与清理期间为 running。

## Node.js 和 Python

仅用于内部测试，默认关闭。服务端需将用户 UUID 同时加入 `SHADOW_SANDBOX_USERS` 和 `SHADOW_SANDBOX_CODE_USERS`。Worker 进程也要设置 `SHADOW_SANDBOX_CODE_USERS`，逗号分隔。缺少 API 授权返回 403，缺少对应 Worker 时任务继续排队，可主动取消。调整白名单后重启相应进程，已领取的任务需单独取消。

提交仍使用同一路径和幂等键。例如 Python 任务把输入转为大写并输出日志。

```json
{
  "task": "python",
  "input": "from pathlib import Path\nPath('out.txt').write_text(Path('in.txt').read_text().upper())\nprint('done')",
  "files": [{"name":"in.txt","content":"hello"}],
  "outputs": ["out.txt"],
  "timeoutSeconds": 10
}
```

- task 取 python 或 node。input 为 Python 3 或 Node.js 24 ES 模块源码，最多 32 KiB。仅使用镜像内置能力，无联网安装依赖。
- files、outputs 可省略，默认空数组。任务 JSON 最多内联 8 个共 32 KiB 的 UTF-8 输入文件，最多声明 8 个输出路径。大文件通过下方的工作区文件接口传输。工作目录为 272 MiB 临时内存文件系统，任务结束销毁。
- GET /api/cloud/sandbox-jobs/{id}/artifact 返回 `{"files":[{"name":"out.txt","content":"HELLO"}]}`。只收集显式声明的普通文件。缺失、符号链接或输出总量超过 4 MiB 会失败。二进制或超出内联文本预算的输出使用 encoding 字段标记为 base64，content 保存编码后的内容。
- GET /api/cloud/sandbox-jobs/{id}/logs 返回 `{"stdout":"done\n","stderr":"","exitCode":0,"error":null}`。执行结束后读取，非流式。stdout 和 stderr 各限 8 KiB，超限终止。错误码为 process_failed、log_limit 或 invalid_output。退出码可能为 null。没有结果时（包括超时、取消、容器启动失败和文本统计）返回 409，非本人返回 404。
- 日志和产物可能包含源码或输入，禁止传入凭据。使用专用隔离主机，禁止向不受信任的租户开放。共享宿主内核的 Docker 容器不能替代强隔离虚拟机。

## 本地运行

在目标测试库配置 DATABASE_URL，执行迁移并用上述白名单配置启动服务。Worker 与服务使用同一个库。在仓库根目录执行以下命令。

```sh
pnpm db:migrate
docker build -t shadow-sandbox:runtime -f apps/cloud/images/sandbox-runner/Dockerfile.jobs .
SHADOW_SANDBOX_IMAGE=shadow-sandbox:runtime pnpm --filter @shadowob/server cloud:worker
```

Worker 启动时将本地镜像解析为不可变 ID，每个进程串行执行，可并行启动多个进程。固定 Docker context，使用专用主机，禁止将 Docker socket 交给 API 或容器。容器以 UID 1000 运行，禁用网络，根文件系统只读，限制 1 CPU、448 MiB、64 个进程。镜像只从 stdin 读取任务，stdout 仅输出一个 JSON 产物。不能由调用者选择镜像、命令、凭据或挂载。

### 排队、失联和结果保留

先排空旧 Worker，再应用迁移 0139、0140 并同步升级 Worker 与 API。新旧执行器不得交叉领取。旧任务保留原来的空过期时间。新任务返回两个 ISO 8601 字段，未设置时为 null。TypeScript、Python 均通过 ShadowSandboxJob 读取。

- `queueUntil` 为最迟领取时间，入队后 15 分钟。超时会清除输入并标记 timed_out，startedAt 为 null。源码排队时明文暂存，领取或取消时清空。
- 每个账号最多 32 个排队与执行中的任务，最多同时运行两个。单独的输出预算为 256 MiB，已完成结果按 JSON 字节数计入，未完成任务提前为统计结果预留 64 字节，代码任务预留 6 MiB。额度不足返回 429 和 sandbox_quota，同键重试仍返回原回执。配额与工作区存储分开，未接入计费。
- `artifactExpiresAt` 为日志与产物的保留截止时间，生成结果后保留七天。超过时间两个接口立即返回 410 和 artifact_expired，后台分批清除内容并释放额度。任务状态、幂等回执和工作区版本不受影响。建议需要长期保存的结果设置 writeBack 并检查 writeStatus 或及时下载。
- Worker 每约 4 秒续租，租期 20 秒，收尾最长允许延续至执行截止后 60 秒。过期租约禁止发布工作区和结果。API 每 5 秒及 Worker 领取前批量处理失联任务，撤销租约并标记 timed_out 或 cancelled。已经领取的任务不会自动重跑。正常容量下数据库失联收敛目标约 25 秒，队列积压或数据库不可用时会延迟。
- 容器 PID 1 有独立倒计时，从启动起最多为本次剩余执行预算，上限 300 秒。执行器消失时容器仍会退出，Docker 自动删除。任务已失联不等于容器已退出，原 daemon 再次上线后会按任务 ID 和标签核实并清理残留容器。容器禁网，不挂宿主项目目录。

## 持久化工作区

迁移 0124 增加 PostgreSQL 文本快照，0125 增加 RustFS 文件清单。先升级 API 和所有 Worker，再允许工作区任务入队。旧 Worker 无法恢复快照。工作区属于登录用户。`SHADOW_WORKSPACE_USERS` 只授权工作区的文件、历史、恢复和配额查询。已有 `SHADOW_SANDBOX_USERS` 用户保留工作区权限。两者取并集，各以逗号分隔用户 UUID，默认均为空。未授权的用户返回 403 和 `sandbox_disabled`，有存储权限的其他用户请求此工作区时返回 404。存储授权不会开启任务提交、代码执行、云电脑、交互、应用发布或 Harness 托管。

| 路径 | 行为 |
| --- | --- |
| POST /api/cloud/sandbox-workspaces | 提交 `{"name":"demo","files":[{"name":"counter","content":"1"}]}`，返回 201 和首版元数据。名称 1–80 字符，files 默认空数组 |
| GET /api/cloud/sandbox-workspaces | 每个工作区只列出最新版本的 workspaceId、name、revision、createdAt，按 workspaceId 升序 |
| GET /api/cloud/sandbox-workspaces/{id} | 返回最新元数据及 files。可传 `?revision=1` 读取历史版本 |
| PUT /api/cloud/sandbox-workspaces/{id} | 提交 `{"revision":1,"files":[]}` 以当前版本号为条件整体替换文件，返回 workspaceId 和新 revision。过期版本返回 409，未列出的文件仅从新版移除 |

`GET /api/cloud/sandbox-workspaces` 始终返回 `{items,next}`。下一页将 `next` 原样作为 `cursor` 传回，值为 `null` 时结束。首屏省略 `cursor`，`limit` 默认 30，取值 1 到 100。非法值、重复参数和未知参数返回 400。SDK 的 `listSandboxWorkspaces()` 和 `list_sandbox_workspaces()` 自动取完整列表。交互界面可用 `listSandboxWorkspacesPage({ limit, cursor })` 或 `list_sandbox_workspaces_page(limit=30, cursor=cursor)` 按需读取。

使用 TypeScript SDK 跨任务复用文件。每次提交使用新的幂等键，网络重试应复用原键和参数。

```ts
const ws = await client.createSandboxWorkspace('demo', [{ name: 'counter', content: '1' }])
const job = await client.submitSandboxJob({
  task: 'python',
  input: "from pathlib import Path; f = Path('counter'); f.write_text(str(int(f.read_text()) + 1))",
  workspace: { workspaceId: ws.workspaceId, revision: ws.revision, writeBack: true },
  outputs: ['counter'],
}, crypto.randomUUID())
for (let attempt = 0; attempt < 60; attempt++) {
  const current = await client.getSandboxJob(job.id)
  if (current.status !== 'queued' && current.status !== 'running') {
    if (current.writeStatus === 'saved') {
      const updated = await client.getSandboxWorkspace(ws.workspaceId, ws.revision + 1)
      console.log(updated.revision)
    } else {
      console.log(current.status, current.writeStatus)
    }
    break
  }
  await new Promise(resolve => setTimeout(resolve, 1000))
}
```

- 任务必须指定确切版本，不能同时提供非空 files。默认只读，运行中使用临时副本。writeBack 为 true 时必须声明 outputs。只合并成功任务声明的文件，同名覆盖，其余保留。启用 RustFS 后，较大的文件在 objects 中列出。
- 任务返回 workspace 和 writeStatus。执行失败、取消、超时或只读时 writeStatus 为 null。成功写回为 saved，新版本等于基础版本加一。任务终态与新快照在同一事务提交。
- 执行成功仍可能写回失败。conflict 表示已有更新，limit 表示合并超限，missing 表示基础版本缺失，storage_error 表示快照存储或校验失败。产物仍可获取。出现冲突应读取最新版，人工或按业务规则合并后再 PUT。
- 恢复整个版本时调用下文的 `restore`，以便一起保留二进制文件。只想用一组文本替换全部文件时才使用 PUT。历史版本保持不变。用户删除时级联清理工作区元数据。任务日志、产物独立保留。不要存入密钥。工作区独立于云电脑 PVC。

## RustFS 存储与迁移

API 和 Worker 复用现有 MINIO_ENDPOINT、MINIO_PORT、MINIO_USE_SSL、MINIO_ACCESS_KEY 和 MINIO_SECRET_KEY。为每个环境分配独立的私有桶，禁止匿名读取和公开媒体代理。SHADOW_WORKSPACE_BUCKET 不能和 MINIO_BUCKET 同名。运行账号只需该桶的读取和写入权限，初始化账号需要建桶权限，审计账号需要列举权限。不要把存储凭据传入沙盒。

1. 备份数据库，部署迁移 0125。先让所有 API 和 Worker 运行支持两种格式的版本，暂时保持 SHADOW_WORKSPACE_BUCKET 为空。
2. 在管理终端配置目标库 DATABASE_URL 和上述连接参数。在仓库根目录运行以下命令。初始化只在桶不存在时建桶，已有桶的访问策略保持原样。

```sh
export SHADOW_WORKSPACE_BUCKET=shadow-sandbox-workspaces
pnpm --filter @shadowob/server cloud:workspace-storage --init
pnpm --filter @shadowob/server cloud:workspace-storage
```

3. 确认桶为私有后，在 API 和 Worker 设置相同的 SHADOW_WORKSPACE_BUCKET 并重启。新快照按账户和文件内容去重，PostgreSQL 保存版本、名称、字节数与 SHA-256。历史内联快照继续可读。任务容器只收到已验证的文件，外部 API 不返回桶名、对象键或存储凭据。
4. 无参命令只统计 pendingBefore。执行下列迁移命令，每次处理至多 100 个版本，重复至 pendingBefore 为 0。每个文件上传后回读校验，完成整版后才替换数据库里的内联内容。中断后可重跑，版本号保持不变。已迁移的版本依赖原桶，回退时保留双读代码和原桶配置。

```sh
pnpm --filter @shadowob/server cloud:workspace-storage --apply --limit 100
pnpm --filter @shadowob/server cloud:workspace-storage --audit
```

审计只读，按版本累计 logicalBytes，按桶内 v1/ 前缀的当前对象累计 storedBytes。missing 和 sizeMismatch 分别统计缺失和大小不符的对象。审计不读取正文，内容摘要在实际读取时验证。unreferenced 包含上传中、并发冲突、事务回滚或账号删除后未被引用的对象。不要依据一次审计直接删除对象。自动回收受下方配置控制。

RustFS 故障、配置不符或文件校验失败时，工作区读写返回 503 和 storage_error。任务恢复失败不运行用户程序。执行成功后写回失败时，writeStatus 为 storage_error，保留任务产物。修复存储后可读取最新版本并通过 PUT 合并产物。任务日志和产物仍单独存于 PostgreSQL。

## 目录与二进制文件

升级时先暂停领取任务，重新构建 Dockerfile.jobs 并同时更新 Worker 和镜像。新协议按顺序传输任务头、原始字节和结束标记，旧镜像不兼容。先完成 RustFS 配置。下列接口沿用工作区 JWT 和账号白名单，rev 为正整数，path 使用 UTF-8 URL 编码。

| 请求 | 行为 |
| --- | --- |
| GET /api/cloud/sandbox-workspaces/quota/usage | 返回 bytes、quota、versions、objects 和 maxTransfer，容量单位为字节 |
| PUT /api/cloud/sandbox-workspaces/{id}/file?revision={rev}&path={path} | 请求体为原始文件字节，建议 application/octet-stream。新增或替换单个文件，返回 workspaceId 和新 revision |
| GET /api/cloud/sandbox-workspaces/{id}/file?revision={rev}&path={path} | 返回 application/octet-stream，X-Content-SHA256 为预期摘要。完整接收并验证后才使用文件 |
| DELETE /api/cloud/sandbox-workspaces/{id}/file?revision={rev}&path={path} | 在新版本移除该路径，历史文件仍可访问，返回 workspaceId 和新 revision |

工作区详情的 files 是内联文本，objects 为其余路径的元数据数组，每项含 name、bytes、sha256 和 binary。binary 标记原始字节传输，也可用于大文本。两组共同组成文件树。直接 PUT 工作区仍是全量替换，会移除未包含的对象。保留其他路径时请使用单文件接口。

路径以斜杠分隔，目录由文件路径隐式创建，不保留空目录。支持中文和空格，每段以字母、数字、下划线、点或 @ 开始，可以包含空格、短横线、括号、逗号和加号，末尾不能是点或空格。最多 32 段，每段 255 字节，总长最多 512 个 UTF-16 代码单元。拒绝绝对路径、反斜杠、相对跳转和文件与目录重名。参数错误返回 400，路径冲突或版本过期返回 409，无权限访问的其他用户文件返回 404。

单版本最多 1,024 个路径。单次上传上限 256 MiB，按流暂存到 API 主机临时目录，计算摘要后上传并校验，结束时删除临时文件。确保临时目录容量及反向代理的请求上限和超时满足要求。单次任务可恢复最多 256 MiB 的对象文件，超限返回 413。传输时间计入任务时限。任务按声明路径写回，不能通过工作区文件接口直接执行命令。

```python
from pathlib import Path

ws = client.create_sandbox_workspace("demo")
with Path("input.bin").open("rb") as source:
    saved = client.upload_sandbox_file(ws["workspaceId"], 1, "素材/input.bin", source)
with Path("copy.bin").open("wb") as target:
    for chunk in client.download_sandbox_file(ws["workspaceId"], saved["revision"], "素材/input.bin"):
        target.write(chunk)
```

TypeScript SDK 的 uploadSandboxFile 接受 Blob 或 ArrayBuffer，downloadSandboxFile 返回 Response，可通过 body 流式写出。两种 SDK 均支持查询配额与单文件删除。

## 配额和回收

- 先停旧回收进程，执行迁移 `0145_workspace_accounting`，再升级 API 和 Worker。迁移期间会阻塞快照和检查点写入，首次按历史数据回填 `workspace_usage` 与 `workspace_object_refs`。此后增删和内联转对象存储均通过数据库触发器在同一事务内计量。禁止手工清空其中一张表或绕过触发器恢复部分历史。
- API 和 Worker 使用相同的 `SHADOW_WORKSPACE_QUOTA_BYTES`，默认每账号 1 GiB。内联文本、RustFS 清单和 Harness 检查点按同账号内容摘要去重。只要仍有历史引用就继续占用配额。版本数包括空版本。超限上传返回 413，任务写回返回 limit。任务产物、日志、临时文件与未引用对象不计入工作区额度。
- 发布前以最多 8 路并发核对缺少存储引用的对象，保护正在核对的对象免受物理回收。完成后在账号写锁内重新检查当前配额、版本和事务结果。冲突或超额可能留下未引用的上传对象，由后续扫描按保护期清理。
- 平台 API 可以独立执行回收，无需计算 Worker。默认 `SHADOW_WORKSPACE_MAINTENANCE=disabled`。确认私有桶只服务一套数据库、已备份且旧的 `SHADOW_WORKSPACE_GC` 已关闭。先设 `dry-run`，检查数据库 `workspace_gc_status` 中该桶、该模式的 `outcome`、`last_attempt_at`、`last_success_at` 和候选计数 `revisions`、`objects`。试运行仅写运维状态，保留历史与对象。确认后可设 `apply`，并将 `SHADOW_WORKSPACE_GC_BUCKET` 明确设为 `SHADOW_WORKSPACE_BUCKET` 的值。桶账号需要枚举、读取及删除权限。
- 同一桶、同一模式每小时最多启动一轮，失败保留上次成功时间，重试会重新核对剩余引用。默认 `SHADOW_WORKSPACE_RETENTION_DAYS=30`。始终保留每个工作区与每个 Harness 身份的最新版本，及任务、种子、应用回滚和有效挂载引用的工作区版本。每轮每账号至多回收 500 个过期快照和 500 个过期检查点。全桶每轮至多删除 500 个最后修改已超过 24 小时且仍无存储引用的对象。历史回收不可逆，过期版本读取返回 404。启用桶版本控制时，旧对象版本还需由桶生命周期规则清理。


### 历史和恢复

- `GET /api/cloud/sandbox-workspaces/:id/history?limit=30&before=12` 按版本倒序返回当前用户的 `{items,next}`。before 为不包含的上界，首屏省略。limit 为 1 到 100，默认 30。next 为空表示已到末页。
- `POST /api/cloud/sandbox-workspaces/:id/restore` 提交 `{"revision":7,"from":3}`。从保留的旧版本复制清单并创建版本 8，返回 201 和工作区元数据。恢复前验证 RustFS 文件摘要，缺少原版本返回 404，头版本冲突返回 409，配额不足返回 413，存储异常返回 503。恢复不影响已发布应用的固定版本。
- TypeScript 使用 `listSandboxHistory(id,before?)` 和 `restoreSandboxWorkspace(id,revision,from)`，Python 使用 `list_sandbox_history` 和 `restore_sandbox_workspace`。Web 在「文件与历史版本」中可查看、下载、上传、删除和恢复文件，停机时也可使用。
- 升级隐藏文件支持时同步重建沙盒和 Ninoid Worker 镜像。沙盒通过标准输入执行源代码，保留用户自己的 .main.py 和 .main.mjs 文件。隐藏文件也随工作区同步与部署，请勿写入令牌、密钥或本地凭据。
