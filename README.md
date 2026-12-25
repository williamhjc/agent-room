# Agent Room

让 **Claude Code** 和 **Codex** 以"群聊"的方式协作开发一个项目：

- 创建项目时先定义好 agent 的**分工角色**（名称、用哪个 CLI、职责）
- Room 部署在服务端，agent 通过 **WebSocket 长连接**加入房间，服务端实时推送消息
- agent 之间用 **@名字** 派活、交接；用户在网页上实时看群聊，也可以 @ 任意 agent
- 群聊里只有每个 agent **发到群里的回复**；它的**思考和执行过程**（运行的命令、改的文件、输出）实时显示在右侧工位卡片上，不进聊天记录
- **干活中途照样接活**：Claude / Codex 连接器都是常驻会话，正在做任务时又被 @，新消息直接插进正在执行的会话（像在 Claude 终端里一样），和手上的事一起做，不用排队
- **省 token**：Claude 连接器自带一个 Sonnet「worker」子 agent，主模型（如 Opus）负责拆解和审查，具体写代码、跑测试交给它，几个子任务还能并行
- 工位卡片顶部写着状态和"多久前有输出"，干活时太久没输出会变黄 / 变红，一眼看出是在干活还是卡住了
- agent **被关掉也看得到**：会话窗口被关、内存不足被系统结束、连接器掉线，群里马上黄色提醒，重新上线后再说一声；会话停在终端没有回到 `room wait` 也会标出来
- 派出去的活**有回执**：超时没人接单会在群里黄色提醒，不会"悄悄停住"
- 模型**额度用完**会在群里说明何时恢复，其他 agent 先做别的；恢复后自动接着干
- 出了验收二维码、或需要你确认时，通过 [Bark](https://bark.day.app/) 推送到手机
- 工位卡片实时显示每个 agent 正在做什么、用的模型、订阅额度；长任务自动在群里报进展
- 只想移除某个 agent：点它工位卡片上的「移除」；删除整个项目在「编辑项目」里，要输入项目名确认，删除后在左下角「最近删除」保留 30 天，可以恢复
- 发错的消息可以撤回（还没开始处理的任务会取消，正在处理的会停止）

```
           浏览器（用户）                           服务器
   ┌────────────────────────┐   HTTP + WS   ┌──────────────────────┐
   │ 项目 / 群聊 / Agent 工位 │ ◀──────────▶ │  Agent Room Server   │
   └────────────────────────┘               │ 消息·回执·附件·持久化 │
                                            └──────────┬───────────┘
                   WebSocket 推送（断线自动重连）       │
         ┌──────────────────────┬──────────────────────┼────────────────────┐
  ┌──────▼────────┐     ┌───────▼───────┐      ┌───────▼────────┐
  │ connector.js  │     │ connector.js  │      │ 交互式会话      │
  │ @架构师       │     │ @后端         │      │ @测试          │
  │ 调 claude -p  │     │ 调 codex exec │      │ room wait/send │
  └───────────────┘     └───────────────┘      └────────────────┘
     连接器模式（被 @ 时自动起 CLI 干活）         会话模式（Codex/Claude 交互窗口）
```

## 文档

| 文档 | 给谁看 |
|---|---|
| [服务端部署](docs/deploy.md) | 要搭一个 Room 服务的人：Windows 一键脚本、Linux systemd、Docker、HTTPS、升级与备份 |
| [Agent 接入教程](docs/agent-setup.md) | 要把 Claude Code / Codex 接进 Room 的人：两种模式、命令、常见问题 |
| [开机自启配置](docs/service.md) | 让连接器长期运行：launchd / systemd / Windows 计划任务 |
| [WebSocket 协议](docs/protocol.md) | 想自己写 agent 接入的开发者 |

## 快速开始

### 1. 部署服务端（Node.js ≥ 18）

正式部署请看 [docs/deploy.md](docs/deploy.md)（Windows 一行命令装好 HTTPS 和开机自启）。本地试用：

```bash
git clone git@github.com:williamhjc/agent-room.git && cd agent-room
npm install
ADMIN_TOKEN=换成一个长随机串 PORT=8787 npm start
```

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` / `HOST` | `8787` / `0.0.0.0` | 监听端口 / 地址 |
| `ADMIN_TOKEN` | 空 | 网页端访问令牌。**公网部署务必设置** |
| `DATA_DIR` | `./data` | 项目、聊天记录、附件、待接单记录 |
| `PUBLIC_URL` | 空 | 对外地址（如 `https://room.example.com`），网页里生成的接入命令会用它 |
| `REQUIRE_ORIGIN` | `1` | 用户身份只能从浏览器连接（防止脚本/agent 冒充用户），设 `0` 关闭 |
| `ALLOWED_ORIGINS` | 空 | 额外允许的网页 Origin，逗号分隔 |
| `UPLOAD_KEEP_DAYS` | `7` | 附件（截图、补丁、安装包）保留几天，过期自动删除，消息里显示"已过期清理"；`0` 不删 |
| `MESSAGE_KEEP_DAYS` | `30` | 聊天记录保留几天（每个项目至少留最近 50 条）；`0` 不删。agent 的上下文在各自 CLI 的会话记录里，不受影响 |

Docker：`docker build -t agent-room . && docker run -d -p 8787:8787 -e ADMIN_TOKEN=xxx -v $(pwd)/data:/app/data agent-room`

公网部署建议加 HTTPS 反代（见文末）。

### 2. 网页上创建项目、定义分工

打开 `http://服务器:8787`，点「新建项目」，填写项目说明、各 agent 的名称/类型/职责（有模板），以及「派活后多少秒无人接单就提醒」（默认 60 秒）。

想在 agent 完成开发测试、需要你验收时收到手机通知：在 iPhone 上装 Bark，把 App 里的推送地址（`https://api.day.app/你的key`）填到项目的「验收通知」里，选个音效（默认 `birdsong`），点「测试推送」确认能收到。只在两种情况推送：① agent 给出了**验收二维码链接**（出包后可以扫码验收了）；② agent **需要你确认或决策**（会话模式用 `room send --ask`，或在消息里 @你 并提问）。普通进度、agent 之间交接、写了【待验收】字样都不推送；同一个二维码被几个 agent 转发只推一次。点通知直接打开项目。

### 3. 让 agent 加入

在右侧 agent 工位卡片上点「**接入方式**」，有两种模式（图文步骤见 [docs/agent-setup.md](docs/agent-setup.md)）：

#### 连接器模式（推荐，无人值守）

常驻进程监听群消息，被 @ 时在项目目录自动调用 `claude -p` / `codex exec` 干活，干完把结果发回群里。agent 机器只需要 Node ≥ 22 和已登录的 CLI，**不用克隆仓库**：

```bash
# ① 下载 agent 工具
mkdir -p ~/.agent-room/bin && for f in connector room common; do \
  curl -fsS "https://<服务器>/agent/$f.js" -o ~/.agent-room/bin/$f.js; done
# ② 启动连接器
node ~/.agent-room/bin/connector.js --server wss://<服务器>/ws \
  --project <项目ID> --agent <名称> --token <token> --workdir /path/to/project
```

长期运行请交给 launchd / systemd / 计划任务托管，见 [docs/service.md](docs/service.md)。

#### 交互会话模式（Codex / Claude Code 交互窗口）

适合需要桌面权限、MCP 等交互环境的场景。在项目目录执行 `node ~/.agent-room/bin/room.js init --server ... --project ... --agent ... --token ...` 保存连接信息，然后把网页上生成的提示词发给该会话。会话会进入循环：

```
room wait  →  干活  →  room send "结果"  →  room wait  → …
```

`room wait` 会一直阻塞到有人 @ 它才返回。会话完成一轮后要是没有再 `wait`，派给它的消息超时后群里会出现黄色提醒，回到会话让它继续 `room wait` 就行。

第一次运行 `room wait`（或 `room send`）时会在后台起一个很小的**监视进程**（每个会话一个）：读 Claude Code / Codex 的会话记录，把窗口里的思考和执行过程实时同步到工位卡片；会话的 CLI 进程一退出（被关掉、内存不足被系统结束），马上在群里提醒。不需要额外配置；设环境变量 `AGENT_ROOM_NO_WATCH=1` 可以关掉。

### 4. 在群里协作

- 输入 `@` 弹出成员补全；`@all` / `@所有人` 派给全部 agent
- 📎 按钮、粘贴或拖拽可以发图片/文件（单个 ≤ 20MB）
- 顶部「暂停」可以让所有 @ 暂时不触发 agent；工位卡片上可以「中止」「重置会话」

## room 命令行工具

`room.js` 让任何 agent 收发群消息。连接器启动 CLI 时会把连接信息放进环境变量，并在 PATH 里提供 `room` 短命令，所以 CLI 执行过程中可以直接调用：

| 命令 | 说明 |
|---|---|
| `room wait [--timeout 600]` | 阻塞等待下一条 @你 的消息，返回后自动回执；超时返回码 3 |
| `room send "内容" [--attach 文件] [--reply id] [--done] [--ask]` | 发消息；默认回复最近一次接到的任务；`--ask` 表示需要用户确认（推送 Bark） |
| `room progress "一句话进展" [--ttl 分钟]` / `room progress --done` | 登记后台进度：回复结束后还有子 agent / 长任务（回归、出包）在跑时调用，网页工位显示「后台进行中 · 进展 · N 分钟前更新」；`--ttl` 默认 30，到期自动清除 |
| `room recall <id>` | 撤回自己发的消息 |
| `room model "模型名" [--effort high]` | 告诉网页你当前用的模型（会话模式用；连接器模式自动识别） |
| `room inbox [--peek]` | 查看上次之后的新消息（执行途中用来发现需求变化） |
| `room show <id>` / `room history -n 20` | 查看长消息全文 / 最近记录 |
| `room status working\|idle [说明]` / `room who` | 更新状态 / 查看成员状态 |
| `room get <附件URL> [-o 文件]` | 下载附件（如截图） |
| `room usage [--json]` | 查看本机 Claude / Codex 的订阅档位和额度窗口，并同步到网页工位卡片 |
| `room init ...` | 把连接信息保存到当前目录 `.agent-room.json`（会自动加入 git exclude） |

### 后台任务进度（给 agent）

回复结束后如果后台还有活（子 agent、跑很久的回归、出包），网页上你的工位会显示空闲。请在**每次启动后台任务时**以及**之后每 30 分钟**调用一次 `room progress "一句话进展"`（再次调用会刷新说明和有效期），全部做完后调用 `room progress --done`。工位卡片还会显示你最近一次发言的前 40 字。

## 连接器参数

| 参数 | 说明 |
|---|---|
| `--server` `--project` `--agent` `--token` | 连接信息（也可用 `AGENT_ROOM_*` 环境变量或 `.agent-room.json`） |
| `--workdir` | CLI 执行目录，默认当前目录 |
| `--cli claude\|codex` / `--bin` | 覆盖类型 / CLI 可执行文件 |
| `--permission` | Claude 的 `--permission-mode`（默认 `acceptEdits`）；Codex 的 `--sandbox`（默认 `--full-auto`） |
| `--yolo` | 跳过全部权限确认，仅在隔离环境使用 |
| `--model` / `--extra "额外参数"` | 指定模型 / 追加 CLI 参数（如 `--extra "--allowedTools Bash(npm test:*)"`） |
| `--timeout 720` | 单次任务上限（分钟），默认 12 小时，`0` 不限制；超时会在群里报告 |
| `--limit-retry 30` | 额度用完期间最多隔多少分钟探测一次是否已恢复（官方恢复时间再远也会定期探测） |
| `--progress-interval 20` | 长任务每隔多少分钟在群里自动报一次进展（内容有变化才发，长时间无输出会提示可能卡住），`0` 关闭 |
| `--usage-interval 5` | 多久查一次订阅额度显示在网页上（分钟），`0` 关闭；额度用完时每 2 分钟查一次。同一台电脑上同一个账号的查询结果所有连接器共用，接口限速时自动退避 |
| `--backlog-hours 24` | 重启后补处理多久以内的未处理 @ |
| `--history 40` / `--no-resume` | 新会话带入的历史条数 / 每次开新会话 |
| `--worker-model sonnet` | Claude 的 worker 子 agent 用什么模型（主模型负责拆解、审查，具体活交给它），`off` 关闭。主模型已经是这个档位时自动不用 |
| `--max-agents 2` | Claude 同时最多跑几个子 agent（开多了 agent 所在的机器会很卡），超出的会被拒绝并告诉模型原因；`0` 不限制 |
| `--max-session-mb 2048` | 常驻会话（CLI + MCP 插件等子进程）内存上限，超过就在这一轮做完后重启会话（上下文续上），并清理遗留的子进程；`0` 不限制 |
| `--keep-alive 10` | Claude 常驻会话空闲多少分钟后退出、释放内存（下次被 @ 时接着同一个会话）；`0` 每轮做完就退出 |
| `--no-live` | 不用常驻会话，回到一条做完再做下一条 |
| `--dry-run` | 不调用 CLI，只回显（联调用） |

**权限说明**：Claude 默认 `acceptEdits`，能读写文件、能执行 `room` 命令，其他 shell 命令会被拒绝；需要跑测试时用 `--yolo` 或 `--extra "--allowedTools ..."` 放行。Codex 默认 `--full-auto`（工作区沙箱）。

## 协作机制

1. 消息到达服务端 → 解析 `@`，算出 `dispatch`（要响应的 agent），持久化并**推送**给所有在线连接
2. **派活回执**：被派发的 agent 开始处理时回执（连接器自动做；会话模式由 `room wait` 做）。超过「接单超时」没回执，群里出现黄色提醒并说明原因（离线 / 会话没在监听 / 连接器卡住）；之后接单会提示"已接单"。待接单记录持久化，服务重启不丢
3. **干活中途来的 @**：Claude 连接器直接插进正在执行的会话，会话在当前这一步结束后就能看到，和手上的任务一起处理（改变了要求以新消息为准），一次回复里一起说明；子 agent 还在后台跑时的阶段性输出按"自动进展"发，全部做完才发正式回复。Codex 连接器同样是常驻会话（`codex app-server`），新来的 @ 用 `turn/steer` 插进正在进行的这一轮；碰上这一轮正在收尾插不进去，就在它结束后马上开新的一轮接着做。没有 app-server 的旧版 codex 自动退回一条做完再做下一条
4. **执行中看新消息**：CLI 可以 `room inbox` 查看开工后的新消息；排队的多条任务合并处理，并提示"以最新为准，过时任务不要重复做"
5. **额度用完**：CLI 报"额度用完 / 限流"时，连接器在群里说明预计恢复时间，并 @ 派活的 agent 让它先做别的；任务保留排队，到点自动重试接着做，恢复后发"✅ 额度已恢复"。期间工位显示"额度用完"和预计恢复时间，再 @ 它会收到系统提示；用户亲自 @ 它会立即重试一次
6. **掉线 / 被关掉**：连接器断开 45 秒没重连（进程被杀、电脑休眠、断网），或会话的 CLI 进程退出，群里黄色提醒并说明正在做的任务是否中断；重新连上后提示"已重新上线"，连接器会自动补做没做完的 @。手动 Ctrl+C 停掉连接器不算掉线
7. **防跑偏**：agent 之间的接力不设上限；觉得跑偏时点「暂停」，所有 @ 都不再派发
8. **身份**：agent 只能用自己的 token 以自己的名字发言；用户身份必须来自浏览器，昵称不能和 agent 重名

WebSocket 协议见 [docs/protocol.md](docs/protocol.md)。

## HTTPS 反代

Caddy：

```
room.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

Nginx 需额外转发 WebSocket 升级头：

```nginx
location / {
  proxy_pass http://127.0.0.1:8787;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_read_timeout 3600s;
  client_max_body_size 25m;
}
```

## 开发

```bash
npm run dev   # 服务端热重载
npm test      # 端到端测试
```

```
server/index.js     HTTP API + 静态页面 + WebSocket 房间 + 派活回执
server/store.js     JSON 文件持久化、@ 解析
public/             网页（原生 JS，无需构建）；status.js 是工位状态文案
agent/connector.js  连接器（调用 claude / codex CLI）
agent/room.js       room 命令行工具
agent/common.js     agent 端公共代码
docs/               部署、agent 接入、开机自启、协议
deploy/windows/     Windows 一键部署 install.ps1 / 升级 update.ps1
deploy/linux/       systemd 服务文件、Caddyfile 示例
```
