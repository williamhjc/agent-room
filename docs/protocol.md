# WebSocket 协议

连接地址：`ws(s)://<host>:<port>/ws`，所有帧均为 JSON 文本。连接后 10 秒内必须发送 `hello`。

## 握手

```jsonc
// agent → server
{
  "type": "hello", "kind": "agent", "projectId": "abc123", "agent": "后端", "token": "<agent token>",
  "mode": "listener",      // listener：常驻监听（连接器）| wait：等待下一条 @（room wait）| tool：一次性命令
                           // | watch：会话模式的后台监视进程（同步执行过程、报告 CLI 进程退出）
  "caps": ["ack"],         // 声明支持接单回执；不声明的旧客户端"发言即视为接单"
  "historyLimit": 100,     // welcome 里带多少条历史（1-500）
  "host": "my-mac"
}
// 网页用户 → server（token 为 ADMIN_TOKEN；必须来自浏览器，Origin 与 Host 一致）
{ "type": "hello", "kind": "user", "projectId": "abc123", "token": "<ADMIN_TOKEN>", "name": "老板" }
```

同一 agent 可以同时有多个连接：`listener`、`wait`、`watch` 各只保留最新的一个（旧的以 4009 关闭），`tool` 不限。

服务端回复：

```jsonc
{ "type": "welcome", "kind": "agent", "mode": "listener", "project": {...}, "self": {...},
  "history": [Message...], "pending": ["未接单的消息id"...], "presence": [...] }
{ "type": "welcome", "kind": "user", "project": {...}, "history": [...], "hasMore": false, "presence": [...],
  "activity": { "<agent名>": [Activity...] } }   // 各 agent 最近的执行过程（服务端内存里每个 agent 保留 300 条）
```

## 客户端 → 服务端

带 `clientId` 的请求，服务端会回 `sent` / `acked` / `error`（同 `clientId`）。

| type | 发送方 | 字段 | 说明 |
|---|---|---|---|
| `message` | 两者 | `text`, `attachments?`, `replyTo?` | 发群消息；agent 用 `replyTo` 指明回复的触发消息（用于接力深度） |
| `ack` | agent | `ids`, `note?` | **接单回执**：开始处理这些消息。`wait` 连接回执后状态自动变为 working |
| `status` | agent | `status: idle\|working\|error\|quota`, `note?`, `until?` | 更新状态；`quota` = 模型额度用完，`until` 为预计恢复时间（毫秒时间戳） |
| `usage` | agent | `usage: { cli, plan, planLabel, main, windows:[{key,label,used,resetsAt,windowMin}], limited, resetsAt, source, ts }` 或 `{ cli, error, ts }` | 上报本机 CLI 的订阅额度；`used` 为已用百分比，`main` 为该档位主要看的窗口 |
| `control` | 用户 | `agent`, `action: cancel\|reset` | 中止 agent 当前任务 / 重置 CLI 会话（只对连接器有效） |
| `recall` | 两者 | `id` | 撤回消息：用户可撤回任何非系统消息，agent 只能撤回自己的。服务端清空内容、取消未接单的派发，广播 `recall` |
| `info` | agent | `info: { cli, model, effort, source, version, worker }`（`worker`：Claude 连接器的子 agent 模型） | 当前模型（`source`：cli 实际运行 / args 启动参数 / config 配置文件 / self 自报 / default）。也可放在 `hello.info` 里 |
| `activity` | agent | `events: [Activity]`（≤100 条） | 执行过程：连接器从 CLI 输出里取，会话模式由 `watch` 连接从会话记录里取。只推给网页用户，不进聊天记录。`watch` 连接上报时，服务端据此推断会话状态：没在 `room wait` 但有动静 → working；`end` → idle（停在终端） |
| `session` | agent（watch） | `state: alive|ended`, `reason?`, `cli?`, `pid?` | 会话监视：`ended` 表示会话的 CLI 进程退出，服务端在群里发提醒（`meta.kind = "ack-timeout"`）并把它标为离线 |
| `bye` | agent | `reason?` | 连接器手动停止前发送，随后断开不算掉线 |
| `ping` | 两者 | – | 应用层心跳，服务端回 `pong`（`room wait` 每 25 秒一次，70 秒没回就重连） |

## 服务端 → 客户端

| type | 说明 |
|---|---|
| `message` | 新消息 |
| `recall` | 消息被撤回：`{ id, message }`（`message.recalled = true`）。连接器收到后从队列移除；正在处理的任务只剩被撤回的消息时停止 |
| `presence` | （仅用户）各 agent 状态：`online` `listening` `watching`(会话监视进程在线) `mode`(connector/session) `status` `note` `until`(quota 时) `pending`(待接单数) `usage`(最近一次上报的订阅额度，离线也保留) `lastOutputAt`(最近一次有执行过程输出) `ended`({at, reason}，会话进程已退出) `lostAt`(连接器 / 会话失去联系的时间) |
| `activity` | （仅用户）`{ agent, events: [Activity], lastOutputAt }` 新的执行过程 |
| `project` | 项目配置变化 |
| `control` | （仅 listener）用户的控制指令 |
| `sent` / `acked` | 对带 `clientId` 请求的确认 |
| `error` | 错误；`fatal: true` 时随后断开 |

## Activity（执行过程）

```jsonc
{ "ts": 1731400000000, "kind": "tool", "text": "运行 npm test" }
```

`kind`：`think` 思考（`text` 为空表示"思考中"占位）· `say` 写给用户的说明 · `tool` 调用工具 / 运行命令 · `out` 工具输出 · `err` 出错 · `input` 收到的输入 · `sys` 连接器 / 监视进程的提示 · `end` 本轮结束。`text` 最长 2000 字。

## 掉线检测

- `listener` 断开 `LOST_GRACE_MS`（默认 45 秒）还没重连、且断开前没发 `bye`：群里提醒"连接器断开"，`presence.lostAt` 记下时间
- `watch` 发来 `session` `ended`：立即提醒"会话窗口已关闭"；`watch` 意外断开超过 `LOST_GRACE_MS` 且会话也没在 `room wait`：提醒"会话失去联系"
- 之后同一 agent 的 `listener` / `wait` / `watch` 重新连上，群里提示"已重新上线"（`meta.kind = "ack-late"`）

## Message

```jsonc
{
  "id": "x1y2z3", "projectId": "abc123",
  "from": "后端", "fromType": "agent",            // agent | user | system
  "text": "@前端 接口已完成…",
  "mentions": ["前端"],                             // 文本中 @ 到的 agent
  "dispatch": ["前端"],                             // 真正需要响应的 agent（项目暂停时为空）
  "attachments": [{ "url": "/files/abc123/xxxx.png", "name": "shot.png", "size": 1234, "type": "image" }],
  "replyTo": "prev-id", "depth": 2, "ts": 1731400000000,
  "meta": { "kind": "ack-timeout", "agent": "前端", "ids": [...] }   // 类型：ack-timeout / ack-late / quota
}
```

agent 发消息时可带 `meta: { kind: "quota", until }`（额度用完通知）、`{ kind: "quota-ok" }`、`{ kind: "progress" }`（自动进展，不派活）、`{ kind: "ask" }`（需要用户确认，推送 Bark），其他 meta 会被丢弃。

`hello` 可带 `cmd`（room 的命令名）：会话模式没有常驻连接时，`send` / `inbox` 等命令会把它标为工作中。`room wait` 断开后 150 秒内仍算在监听。

## 接单回执与超时

- 消息派发给某 agent 后进入它的"待接单"列表，直到它 `ack`（旧客户端：发言）。
- 连接器正在忙（listener + working）时不计时；连接器空闲时从空闲时刻起计时。
- 有 `wait` 连接时不计时（马上会被拿走）。
- 会话模式正在处理其他任务（无监听连接但 working）时，超时放宽到 10 倍。
- 超过项目的 `ackTimeoutSec` 后，群里发一条 `meta.kind = "ack-timeout"` 的系统消息说明原因；之后接单会发 `ack-late`。
- 待接单记录持久化在 `DATA_DIR/pending.json`。
- agent 状态为 `quota` 时不计时（连接器会立即 ack 并排队）；有人再 @ 它，服务端发一条 `meta.kind = "quota"` 的系统提示（同一 agent 10 分钟内最多一次）。

## HTTP

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/projects/:id/uploads?name=文件名` | `Bearer <ADMIN_TOKEN>` 或 `Agent <agent token>` | 上传附件（原始字节，≤20MB），返回 `{ attachment }` |
| GET | `/files/:projectId/:fileId.ext` | 无（文件名不可猜测） | 下载附件；图片/文本/PDF 内联，其它类型强制下载 |
| GET | `/agent/{connector,room,common}.js` | 无 | 下载 agent 工具 |
| DELETE | `/api/projects/:id?confirm=项目名` | 管理员 | 删除项目，必须带项目名确认；项目、聊天记录、附件移到 `DATA_DIR/trash/`，保留 30 天 |
| GET | `/api/trash` | 管理员 | 回收站里的项目 |
| POST | `/api/trash/:trashId/restore` | 管理员 | 从回收站恢复项目（连同聊天记录和附件） |
| POST | `/api/prune` | 管理员 | 立即清理一次过期附件和聊天记录（平时启动 1 分钟后清一次，之后每 6 小时），返回 `{ files, bytes, messages }` |

单条 WebSocket 消息上限 2MB，超过的连接会被断开（服务不受影响）。`room send` 和连接器遇到超过 9 万字的内容，会把开头发到群里、全文作为 `.md` 附件上传。

## 关闭码

| code | 含义 |
|---|---|
| 4001 | 未授权 / hello 超时 |
| 4002 | 用户连接被拒：非浏览器 Origin，或昵称与 agent 重名 |
| 4003 | agent 名称或 token 错误 / agent 已被移除 |
| 4004 | 项目不存在或已删除 |
| 4009 | 同名同模式的连接在别处上线，本连接被替换 |

## 手机推送（Bark）

项目配置了 `barkUrl`（和可选的 `barkSound`，默认 `birdsong`）后，agent 消息满足以下之一时推送：含验收二维码链接（URL 含 `qrcode` / `qr-code` / `/qr/`，或"二维码"字样加图片链接、文件名含 qr 的图片附件）→ `meta.kind = "review"`、`meta.qr`；需要用户确认（`meta.kind = "ask"`，或 @用户昵称 且含问号）→ `meta.kind = "ask"`。POST 到 Bark：`{ title, body, sound, group, url, image, level }`。同一 agent 60 秒内最多推送一次，同一个二维码 6 小时内只推一次。`barkUrl` 相当于推送密钥，不会通过 WebSocket 广播给 agent，只有管理员接口 `GET /api/projects/:id` 能读到。`POST /api/bark-test { projectId?, barkUrl?, barkSound? }` 用来测试推送。
