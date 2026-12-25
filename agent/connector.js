#!/usr/bin/env node
// Agent Room 连接器：把本机的 Claude Code / Codex CLI 作为一个 agent 接入 room。
// 常驻监听；被 @ 时在项目工作目录里调用 CLI 完成任务，把最终回复发到群里；
// 思考和执行过程实时发给服务端，只显示在网页工位卡片上（不进群聊记录）。
//
// 用法：
//   node agent/connector.js --server ws://HOST:8787/ws --project <ID> --agent <名称> --token <TOKEN> \
//        [--workdir 路径] [--cli claude|codex] [--bin 可执行文件] [--permission 模式] [--yolo] \
//        [--model 模型] [--extra "额外参数"] [--timeout 分钟，默认 720] [--limit-retry 分钟] [--usage-interval 分钟，默认 5，0 关闭] [--progress-interval 分钟，默认 20，0 关闭] [--history 条数]
//        [--worker-model sonnet|off] [--max-agents 2] [--keep-alive 分钟，默认 10] [--max-session-mb 2048] [--no-live]
//
// Claude：常驻会话（stream-json 输入），干活中途被 @ 时新消息直接插进正在执行的会话，不用排队；
//         注册一个 worker 子 agent（默认 Sonnet），主模型负责拆解、审查，具体活交给它，省 token、可并行。
// Codex：codex exec 不支持中途插话，仍然一条做完再做下一条（期间来的消息合并成下一轮）。
// 连接信息也可以来自环境变量 AGENT_ROOM_* 或当前目录的 .agent-room.json（room init 生成）。
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  WS,
  parseArgs,
  loadConn,
  httpBase,
  stateDir,
  readState,
  updateState,
  fmtMessage,
  ensureRoomShim,
  detectLimit,
  looksLikeLimitResult,
  fetchUsage,
  fmtUsage,
  detectModel,
  describeTool,
  claudeActivity,
  makeCodexActivity,
  codexAppActivity,
  listProcessesAsync,
  processTree,
  activitySender,
  MAX_MSG_CHARS,
  longTextToAttachment,
} from './common.js';

const ROOM_TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), 'room.js');
const SHIM_DIR = ensureRoomShim(ROOM_TOOL); // 提供 `room` 短命令给 CLI 子进程
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';

// ---------- 参数 ----------
const args = parseArgs(process.argv.slice(2), [], ['extra']);
const env = process.env;
const conn = loadConn(args);
const cfg = {
  ...conn,
  workdir: path.resolve(args.workdir || env.AGENT_ROOM_WORKDIR || process.cwd()),
  cli: args.cli || env.AGENT_ROOM_CLI || '', // 为空则用项目里给该 agent 定义的类型
  bin: args.bin || env.AGENT_ROOM_BIN || '',
  permission: args.permission || env.AGENT_ROOM_PERMISSION || '',
  yolo: !!(args.yolo || env.AGENT_ROOM_YOLO === '1'),
  model: args.model || env.AGENT_ROOM_MODEL || '',
  extra: String(args.extra || env.AGENT_ROOM_EXTRA || '').split(/\s+/).filter(Boolean),
  // 单次任务上限（分钟）。默认 12 小时，只用来兜底卡死的进程；0 为不限制
  timeoutMin: parseFloat(args.timeout ?? env.AGENT_ROOM_TIMEOUT ?? '720'),
  limitRetryMin: parseFloat(args['limit-retry'] || env.AGENT_ROOM_LIMIT_RETRY || '30'), // 额度用完但不知道何时恢复时，多久重试一次
  // 多久查一次订阅额度（分钟），显示在网页上；额度用完时每 2 分钟查一次，发现恢复就提前重试
  usageMin: parseFloat(args['usage-interval'] ?? env.AGENT_ROOM_USAGE_INTERVAL ?? '5'),
  // 长任务执行中，每隔多少分钟自动在群里发一次进展（有变化才发）；0 关闭
  progressMin: parseFloat(args['progress-interval'] ?? env.AGENT_ROOM_PROGRESS ?? '20'),
  backlogHours: parseFloat(args['backlog-hours'] || env.AGENT_ROOM_BACKLOG_HOURS || '24'),
  historyN: parseInt(args.history || env.AGENT_ROOM_HISTORY || '40', 10),
  noResume: !!args['no-resume'],
  dryRun: !!args['dry-run'], // 不调用 CLI，原样回显（用于联调）
  // Claude 常驻会话：干活中途来的 @ 直接插进正在执行的会话（像在终端里一样）；空闲多少分钟后退出进程释放内存
  live: !args['no-live'] && env.AGENT_ROOM_LIVE !== '0',
  keepAliveMin: parseFloat(args['keep-alive'] ?? env.AGENT_ROOM_KEEP_ALIVE ?? '10'),
  // Claude 的执行子 agent 用什么模型：主模型负责拆解和审查，具体活交给它（省 token）；off 关闭
  workerModel: String(args['worker-model'] ?? env.AGENT_ROOM_WORKER_MODEL ?? 'sonnet').trim(),
  // 常驻会话（CLI + MCP 等子进程）内存上限（MB），超过就在这一轮做完后重启会话；0 不限制
  maxSessionMB: parseFloat(args['max-session-mb'] ?? env.AGENT_ROOM_MAX_SESSION_MB ?? '2048') || 0,
  // Claude 同时最多跑几个子 agent（开多了 agent 所在的机器会很卡）；0 不限制
  maxAgents: Math.max(0, parseInt(args['max-agents'] ?? env.AGENT_ROOM_MAX_AGENTS ?? '2', 10) || 0),
};
if (/^(off|none|0|false)$/i.test(cfg.workerModel)) cfg.workerModel = '';
if (!cfg.project || !cfg.agent || !cfg.token) {
  console.error('缺少参数：--project --agent --token 必填（也可用环境变量 AGENT_ROOM_PROJECT / AGENT_ROOM_AGENT / AGENT_ROOM_TOKEN）');
  process.exit(1);
}
if (!fs.existsSync(cfg.workdir)) fs.mkdirSync(cfg.workdir, { recursive: true });
const base = httpBase(cfg.server);

// 给 CLI 子进程用的连接信息文件。只靠环境变量不够：Codex 默认会过滤名字含 TOKEN 的环境变量，
// room 拿不到 token 时以前会退回当前目录的 .agent-room.json——同一台电脑跑多个项目时可能是另一个项目的
const CONN_FILE = path.join(stateDir, `${cfg.project}-${String(cfg.agent).replace(/[^\w-]/g, '_')}.conn.json`);
// 子 agent 名额文件（PreToolUse hook 和连接器共用，见 agentSlots）
const SLOTS_FILE = path.join(stateDir, `${cfg.project}-${String(cfg.agent).replace(/[^\w-]/g, '_')}.agent-slots.json`);
fs.mkdirSync(stateDir, { recursive: true });
fs.writeFileSync(CONN_FILE, JSON.stringify({ server: cfg.server, project: cfg.project, agent: cfg.agent, token: cfg.token }, null, 2), { mode: 0o600 });

const log = (...a) => console.log(`[${new Date().toLocaleTimeString()}] [${cfg.agent}]`, ...a);

// ---------- 本地状态（与 room 工具共享：sessionId、seenTs 已读游标、doneTs 已处理游标） ----------
let state = { sessionId: null, primed: false, ...readState(conn) };
const saveState = (patch = {}) => {
  // 先合并文件里的 seenTs（CLI 子进程可能通过 room inbox 推进过）
  state = updateState(conn, (cur) => ({ ...state, ...patch, seenTs: Math.max(cur.seenTs || 0, patch.seenTs ?? state.seenTs ?? 0) }));
};

// ---------- 运行时 ----------
let ws = null;
let project = null;
let self = null;
let history = [];
let pending = []; // 待处理的触发消息
let running = null; // { child, cancelled }
let currentTriggers = [];
let runNote = '';
let backoff = 1000;
let lastPong = Date.now();
let welcomedOnce = false;
// 额度用完：state.limited = { until, guessed, reason, since, ids, notified }，持久化，重启后继续等
let limitTimer = null;

// 断线期间要发到群里的消息先存着，重连后补发（常驻会话可能正好在断线时做完一轮）
const outbox = [];
function send(data) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(data));
  else if (data.type === 'message') {
    outbox.push(data);
    if (outbox.length > 50) outbox.shift();
  }
}
function setStatus(status, note = '') {
  if (status === 'idle' && isLimited()) return quotaStatus();
  send({ type: 'status', status, note });
}

function connect() {
  log(`连接 ${cfg.server} ...`);
  ws = new WS(cfg.server);
  ws.onopen = () => {
    backoff = 1000;
    lastPong = Date.now();
    send({ type: 'hello', kind: 'agent', mode: 'listener', caps: ['ack'], historyLimit: 200, projectId: cfg.project, agent: cfg.agent, token: cfg.token, host: os.hostname() });
  };
  ws.onmessage = (ev) => {
    let data;
    try {
      data = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
    } catch {
      return;
    }
    onServer(data);
  };
  ws.onclose = (ev) => {
    log(`连接断开 code=${ev.code} ${ev.reason || ''}`);
    if ([4003, 4004, 4009].includes(ev.code)) {
      log('服务端拒绝/替换了本连接，不再重连。');
      killRunning();
      process.exit(2);
    }
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 30_000);
  };
  ws.onerror = () => {};
}

// 应用层心跳，检测半开连接
setInterval(() => {
  if (!ws || ws.readyState !== 1) return;
  if (Date.now() - lastPong > 70_000) {
    log('心跳超时，重连');
    try {
      ws.close();
    } catch {}
    return;
  }
  send({ type: 'ping' });
}, 25_000);

function onServer(data) {
  switch (data.type) {
    case 'pong':
      lastPong = Date.now();
      return;
    case 'welcome': {
      project = data.project;
      self = data.self;
      history = data.history || [];
      log(`已加入项目「${project.name}」，角色：${self.type} — ${self.role.slice(0, 60) || '（未定义）'}`);
      log(`工作目录：${cfg.workdir}`);
      if (!welcomedOnce) activity.push({ kind: 'sys', text: `连接器已启动（${os.hostname()} · ${cfg.workdir}）` });
      welcomedOnce = true;
      activity.flush();
      // 补处理：服务端记录的未接单派发 + 已处理游标之后 1 小时内 @ 我的消息
      // 补做哪些：服务端记录的未接单派发 + 额度用完时排着的 + 交给 CLI 但还没回复的（inflight；旧版状态只有 lastTrigger）
      // + 之后来的、CLI 还没看过的（> 已处理游标，也 > 已读游标：CLI 干活中途用 room inbox 看过并处理的不再当新任务）
      const doneTs = state.doneTs || 0;
      const isInflight = (m) => (state.inflight ? state.inflight.includes(m.id) : m.id === state.lastTrigger && m.ts > doneTs);
      const pendIds = new Set([...(data.pending || []), ...(state.limited?.ids || [])]);
      const seenTs = Math.max(doneTs, readState(conn).seenTs || 0);
      const backlog = history.filter(
        (m) =>
          isForMe(m) &&
          !pending.find((p) => p.id === m.id) &&
          !currentTriggers.find((p) => p.id === m.id) &&
          (pendIds.has(m.id) ||
            isInflight(m) ||
            (m.ts > seenTs && Date.now() - m.ts < cfg.backlogHours * 3600_000))
      );
      if (backlog.length) {
        log(`发现 ${backlog.length} 条未处理的 @ 消息`);
        pending.push(...backlog);
      }
      if (state.limited) {
        // 重启前在等额度恢复：继续等（时间已过就直接重试）
        if (isLimited()) log(`额度用完，等待恢复（预计 ${fmtClock(state.limited.until)}）`);
        scheduleLimitRetry();
      }
      while (outbox.length) send(outbox.shift());
      if (running) setStatus('working', workingNote());
      else setStatus('idle');
      reportInfo();
      checkWorkdirShared();
      // 重连后把额度信息重新报给服务端（太旧就重新查）
      if (lastUsage && Date.now() - lastUsage.ts < 10 * 60_000) send({ type: 'usage', usage: lastUsage });
      else refreshUsage();
      pump();
      return;
    }
    case 'project':
      project = data.project;
      self = project.agents.find((a) => a.name === cfg.agent) || self;
      return;
    case 'message': {
      const m = data.message;
      history.push(m);
      if (history.length > 600) history = history.slice(-400);
      if (isForMe(m)) {
        log(`被 @：${m.from}: ${m.text.slice(0, 80)}`);
        pending.push(m);
        if (isLimited() && !running) {
          // 额度用完：先确认收到并排队；用户亲自 @ 时立即试一次（可能已经换了账号或额度提前恢复）
          send({ type: 'ack', ids: [m.id] });
          if (m.fromType === 'user') {
            log('用户 @ 我，立即重试一次');
            state.limited.until = Date.now();
          } else {
            log(`额度用完，消息排队（${pending.length} 条）`);
            quotaStatus();
          }
        } else if (running && !useLive()) {
          // 排队情况实时反映到群成员状态上（网页能看到"排队 N 条"）；常驻会话模式下会直接插进去，不排队
          log(`正在执行任务，排队 ${pending.length} 条`);
          setStatus('working', workingNote());
        }
        pump();
      }
      return;
    }
    case 'recall': {
      // 消息被撤回：从排队里拿掉；正在处理的任务只剩被撤回的消息时，停止执行
      const id = data.id;
      for (const m of [...history, ...pending, ...currentTriggers]) if (m.id === id) Object.assign(m, { recalled: true, text: '', attachments: [] });
      const n = pending.length;
      pending = pending.filter((m) => m.id !== id);
      if (pending.length !== n) log(`排队中的消息 ${id} 被撤回，已移除`);
      if (state.limited?.ids?.includes(id)) saveState({ limited: { ...state.limited, ids: state.limited.ids.filter((x) => x !== id) } });
      if (running && currentTriggers.some((m) => m.id === id) && currentTriggers.every((m) => m.recalled)) {
        log('正在处理的消息被撤回，中止任务');
        running.recalled = true;
        killRunning();
      } else if (live?.child && currentTriggers.some((m) => m.id === id)) {
        // 常驻会话里还有别的任务：只告诉它这一条不用做了
        log(`已交给会话的消息 ${id} 被撤回，通知会话`);
        liveWrite(`（群里的消息 id=${id} 已被发送者撤回：不要再做它；已经做了一部分的话停下，在回复里简单说明。其他任务照常。）`);
      }
      return;
    }
    case 'control':
      if (data.action === 'cancel') {
        log(`${data.by} 请求中止当前任务`);
        const dropped = pending;
        pending = [];
        if (dropped.length) send({ type: 'ack', ids: dropped.map((m) => m.id) });
        if (killRunning()) post('（已按用户要求中止当前任务）');
        else if (state.limited && dropped.length) {
          post(`（已按用户要求清空等待额度恢复的 ${dropped.length} 条任务）`);
          saveState({ limited: { ...state.limited, ids: [] } });
          quotaStatus();
        }
      } else if (data.action === 'reset') {
        log(`${data.by} 请求重置会话`);
        saveState({ sessionId: null, primed: false });
        liveClose(); // 常驻会话做完手上的事就退出，下次以新会话开始
        post('（会话已重置，下次将以全新上下文开始）');
      }
      return;
    case 'error':
      if (/未知消息类型：activity/.test(data.error || '')) {
        activityOff = true; // 旧版服务端：不再发执行过程
        return;
      }
      log('服务端错误：', data.error);
      return;
  }
}

function isForMe(m) {
  return m.from !== cfg.agent && Array.isArray(m.dispatch) && m.dispatch.includes(cfg.agent);
}

/** 发到群里；太长的回复正文只放开头，全文作为附件上传（单条消息过大会被服务端断开连接） */
function post(text, replyTo, meta) {
  const msg = { type: 'message', text, replyTo, ...(meta ? { meta } : {}) };
  if (text.length <= MAX_MSG_CHARS) return send(msg);
  longTextToAttachment(cfg, text, '回复全文.md').then((r) => send({ ...msg, text: r.text, attachments: r.attachments }));
}

// ---------- 任务处理 ----------
/** 常驻会话模式（干活中途来的消息直接插进去）：Claude 用 stream-json 输入，Codex 用 app-server 的 turn/steer；dry-run / --no-live 一条做完再做下一条 */
let codexNoLive = false;
function useLive() {
  if (agentCli() === 'codex' && codexNoLive) return false; // 这台机器的 codex 没有 app-server：退回 codex exec
  return cfg.live && !cfg.dryRun && ['claude', 'codex'].includes(agentCli());
}
async function pump() {
  if (useLive()) return livePump();
  if (running || !pending.length || !project || !ws || ws.readyState !== 1) return;
  if (isLimited()) return; // 等额度恢复，到点由 scheduleLimitRetry 再叫醒
  // 执行期间 CLI 已经通过 room inbox 看到（并确认）的消息，不再单独开一轮
  const seenByChild = readState(conn).seenTs || 0;
  const skipped = pending.filter((m) => m.ts <= seenByChild && state.lastRunEnd && m.ts > state.lastRunStart);
  const triggers = pending.filter((m) => !skipped.includes(m) && !m.recalled);
  pending = [];
  if (skipped.length) log(`${skipped.length} 条消息已在上一轮执行中通过 room inbox 处理，跳过`);
  if (!triggers.length) return;
  currentTriggers = triggers;
  const last = triggers[triggers.length - 1];
  running = { child: null, cancelled: false };
  // 确认接单：服务端据此判断 agent 没有"停"
  send({ type: 'ack', ids: triggers.map((m) => m.id) });
  runNote = `处理 ${last.from} 的消息`;
  actReset();
  codexAct = makeCodexActivity();
  activity.push([
    { kind: 'sys', text: `开始处理 ${triggers.length > 1 ? `${triggers.length} 条消息（最新来自 ${last.from}）` : `${last.from} 的消息`}` },
    { kind: 'input', text: `${last.from}：${String(last.text || '').slice(0, 500)}` },
  ]);
  setStatus('working', workingNote());
  const prompt = buildPrompt(triggers);
  const runStart = Date.now();
  if (state.limited) limitLastTry = runStart;
  saveState({ lastTrigger: last.id, lastRunStart: runStart, seenTs: history.at(-1)?.ts || last.ts, inflight: triggers.map((m) => m.id) });
  let reply;
  try {
    reply = await runCli(prompt);
    if (state.limited) {
      log('额度已恢复');
      const wasNotified = state.limited.notified;
      clearLimit();
      if (wasNotified) reply = `✅ 额度已恢复，接着处理之前排队的任务。\n\n${reply}`;
    }
  } catch (e) {
    if (e.limit) {
      // 额度用完：任务放回队列，到点自动重试；不推进已处理游标
      running = null;
      currentTriggers = [];
      pending = [...triggers, ...pending.filter((m) => !triggers.includes(m))];
      activity.push({ kind: 'err', text: `模型额度用完 / 限流：${e.limit.text}，任务已排队，恢复后自动重试` });
      enterLimit(e.limit, triggers);
      return;
    }
    log('执行失败：', e.message);
    activity.push({ kind: e.cancelled && !e.timedOut ? 'sys' : 'err', text: e.cancelled && !e.timedOut ? '任务已中止' : `执行失败：${e.message.slice(0, 500)}` });
    if (e.timedOut) {
      reply = `⚠️ 这次任务执行超过 ${fmtDuration(cfg.timeoutMin * 60_000)}，被连接器终止（--timeout 上限），结果可能不完整。需要继续请再 @我（会接着上次的会话），或调大连接器的 --timeout（0 为不限制）。`;
    } else if (e.cancelled) reply = running?.recalled ? '（对应的消息已被撤回，任务已停止）' : null;
    else reply = `⚠️ 执行出错：${e.message.slice(0, 1500)}`;
  }
  // 输出为空（对方说了"不用回"、已经用 room send 回过了等）：不往群里发"（无输出）"这种没用的消息
  const said = reply !== null && !!reply.trim();
  if (said) post(reply.trim(), last.id);
  activity.push({ kind: 'end', text: `本轮结束，用时 ${fmtSpan(Date.now() - runStart)}${said ? '，已回复到群里' : reply !== null ? '，没有要发到群里的内容' : ''}` });
  activity.flush();
  saveState({ doneTs: last.ts, lastRunEnd: Date.now(), inflight: [] });
  running = null;
  act = null;
  currentTriggers = [];
  setStatus('idle');
  refreshUsage();
  setImmediate(pump);
}

// ---------- 执行过程：实时动作（显示在工位卡片上）+ 定期在群里发进展 ----------
let act = null; // { start, lastEventAt, action, text, todos, lastPostAt, lastPostKey }
let actTimer = null;
const short = (s, n) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
function actReset() {
  const now = Date.now();
  act = { start: now, lastEventAt: now, action: '', text: '', todos: null, lastPostAt: now, lastPostKey: null };
}
function workingNote() {
  const parts = [runNote];
  if (act?.action) parts.push(act.action);
  if (pending.length) parts.push(`排队 ${pending.length} 条`);
  return parts.filter(Boolean).join(' · ');
}
/** CLI 有新动作：记下来，3 秒内合并成一次状态更新 */
function noteAction(action = '', text = '') {
  if (!act) return;
  act.lastEventAt = Date.now();
  if (action) act.action = short(action, 80);
  if (text) act.text = text;
  if (actTimer) return;
  actTimer = setTimeout(() => {
    actTimer = null;
    if (running && act) setStatus('working', workingNote());
  }, 3000);
}
// 执行过程（思考 / 工具调用 / 输出）：实时发给服务端，显示在网页工位卡片上
let activityOff = false; // 旧版服务端不认识 activity 消息
const activity = activitySender((d) => {
  if (activityOff) return true;
  if (!ws || ws.readyState !== 1) return false;
  ws.send(JSON.stringify(d));
  return true;
});
let codexAct = makeCodexActivity();
function onClaudeEvent(ev) {
  activity.push(claudeActivity(ev));
  agentSlots.track(ev);
  if (ev.type === 'system' && ev.subtype === 'init' && ev.model) setModel(ev.model, 'cli');
  if (ev.type === 'assistant') {
    for (const c of ev.message?.content || []) {
      if (c.type === 'text' && c.text?.trim()) noteAction('', c.text);
      else if (c.type === 'tool_use' && c.name === 'TodoWrite' && act) {
        act.todos = (c.input?.todos || []).map((t) => ({ text: t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content, done: t.status === 'completed', active: t.status === 'in_progress' }));
        noteAction('更新任务清单');
      } else if (c.type === 'tool_use') noteAction(describeTool(c.name, c.input));
    }
  } else noteAction();
}
function onCodexEvent(ev) {
  activity.push(codexAct(ev));
  const it = ev.item || {};
  const old = ev.msg || {}; // 旧版事件格式
  const t = it.type || it.item_type;
  if (t === 'command_execution') noteAction(`运行 ${short(it.command, 70)}`);
  else if (old.type === 'exec_command_begin') noteAction(`运行 ${short([].concat(old.command || []).join(' '), 70)}`);
  else if (t === 'file_change') noteAction(`编辑 ${(it.changes || []).map((c) => path.basename(String(c.path || ''))).slice(0, 3).join('、')}`);
  else if (t === 'agent_message' && it.text) noteAction('', it.text);
  else if (old.type === 'agent_message' && old.message) noteAction('', old.message);
  else if (t === 'todo_list' && act) {
    act.todos = (it.items || []).map((x) => ({ text: x.text, done: !!x.completed }));
    noteAction('更新任务清单');
  } else if (t === 'mcp_tool_call') noteAction(`调用 ${it.server || ''}.${it.tool || ''}`);
  else if (t === 'web_search') noteAction(`搜索 ${short(it.query, 50)}`);
  else if (t === 'reasoning') noteAction('思考中');
  else noteAction();
}
function todoSummary() {
  const t = act?.todos;
  if (!t?.length) return '';
  const done = t.filter((x) => x.done).length;
  const cur = t.find((x) => x.active) || t.find((x) => !x.done);
  return `任务清单 ${done}/${t.length} 完成${cur ? `，当前：${short(cur.text, 60)}` : ''}`;
}
/** 长任务定期在群里报一次进展；内容没变化就不发，长时间没输出时提示可能卡住 */
function maybePostProgress() {
  if (!running || !act || cfg.progressMin <= 0 || !project) return;
  const now = Date.now();
  if (now - act.lastPostAt < cfg.progressMin * 60_000) return;
  act.lastPostAt = now;
  const idle = now - act.lastEventAt;
  const stalled = idle > 15 * 60_000;
  const lines = [];
  const todo = todoSummary();
  if (todo) lines.push(`- ${todo}`);
  if (act.action) lines.push(`- 最近动作：${act.action}`);
  if (act.text) lines.push(`- 最新说明：${short(act.text, 300)}`);
  const key = lines.join('\n');
  if (key === act.lastPostKey && !stalled) return;
  act.lastPostKey = key;
  if (stalled) lines.push(`- ⚠️ 已经 ${fmtDuration(idle)}没有任何输出，可能卡住了；需要的话在工位卡片上点「中止」`);
  const last = currentTriggers.at(-1);
  // 进展消息不派活：把 @ 换成全角，避免误触发别人
  const text = `⏳ 进展：仍在处理 ${last?.from || ''} 的任务（已 ${fmtDuration(now - act.start)}）\n${lines.join('\n') || '- 正在思考 / 执行中'}`.replace(/@(?=\S)/g, '');
  // ↑ 引用的是模型的中途说明：去掉 @（不派活，也不让人误以为已经通知到了；真要找人，模型会用 room send 或写在最终回复里）
  send({ type: 'message', text, replyTo: last?.id, meta: { kind: 'progress' } });
}
setInterval(maybePostProgress, Math.max(500, Math.min(30_000, (cfg.progressMin * 60_000) / 2))).unref?.();

// ---------- 当前模型 / CLI 版本（显示在工位卡片上） ----------
let modelInfo = null;
let cliVersion = null;
function reportInfo() {
  if (!self) return;
  const cli = agentCli();
  if (!modelInfo || modelInfo.cli !== cli) modelInfo = { cli, ...detectModel(cli, { model: cfg.model, extra: cfg.extra }) };
  if (cliVersion === null && !cfg.dryRun) {
    cliVersion = '';
    try {
      const bin = cfg.bin || cli;
      const script = /\.[cm]?js$/i.test(bin); // --bin 指向脚本：用当前 node 运行
      const w = script ? { file: process.execPath, shell: false } : process.platform === 'win32' ? resolveWinBin(bin) : { file: bin, shell: false };
      const r = spawnSync(w.file, script ? [bin, '--version'] : ['--version'], { encoding: 'utf8', timeout: 15000, shell: w.shell, windowsHide: true });
      cliVersion = short((r.stdout || '').match(/\d+\.\d+\.\d+[\w.-]*/)?.[0] || '', 30);
    } catch {}
  }
  send({ type: 'info', info: { ...modelInfo, version: cliVersion || '', worker: workerEnabled() ? cfg.workerModel : '' } });
}
function setModel(model, source) {
  if (!model || (modelInfo?.model === model && modelInfo?.source === source)) return;
  modelInfo = { ...(modelInfo || { cli: agentCli() }), model, source };
  reportInfo();
}

// ---------- 同一台电脑上多个项目共用工作目录：提醒一下（容易串项目） ----------
let workdirChecked = false;
function checkWorkdirShared() {
  if (workdirChecked) return;
  workdirChecked = true;
  saveState({ workdir: cfg.workdir });
  const others = [];
  try {
    for (const f of fs.readdirSync(stateDir)) {
      if (!f.endsWith('.json') || /\.(conn|tmp)\.json$/.test(f) || f.startsWith(`${cfg.project}-`)) continue;
      const st = (() => {
        try {
          return JSON.parse(fs.readFileSync(path.join(stateDir, f), 'utf8'));
        } catch {
          return {};
        }
      })();
      if (st.workdir && path.resolve(st.workdir) === cfg.workdir) others.push(f.replace(/\.json$/, ''));
    }
  } catch {}
  if (!others.length) return;
  log(`⚠️ 本机另有连接器使用同一个工作目录：${others.join('、')}。不同项目请用不同的 --workdir，否则 CLI 会看到别的项目的文件和会话，容易串项目。`);
  post(`⚠️ 提醒：本机（${os.hostname()}）上还有别的项目的 agent（${others.join('、')}）和我共用工作目录 ${cfg.workdir}。不同项目共用目录容易串项目，建议给每个项目单独的 --workdir。`);
}

// ---------- 额度用完 / 限流 ----------
function isLimited() {
  return !!state.limited && Date.now() < state.limited.until;
}
const fmtClock = (t) => new Date(t).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
/** 执行过程里的用时：不到 1 分钟按秒算 */
const fmtSpan = (ms) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : fmtDuration(ms));
function fmtDuration(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} 小时${min % 60 ? ` ${min % 60} 分钟` : ''}`;
  return `${Math.round(h / 24)} 天`;
}
function quotaStatus() {
  const l = state.limited;
  if (!l) return;
  const q = pending.length ? ` · 排队 ${pending.length} 条` : '';
  const when = l.guessed ? `恢复时间未知，${fmtDuration(Math.max(0, l.until - Date.now()))}后重试` : `预计 ${fmtClock(l.until)} 恢复`;
  send({ type: 'status', status: 'quota', note: `额度用完 · ${when}${q}`, until: l.until });
}
function enterLimit(info, triggers) {
  const now = Date.now();
  const first = !state.limited;
  const retryMin = info.transient ? 5 : cfg.limitRetryMin;
  // 官方给的恢复时间多留 1 分钟余量（很短的限流只留 1 秒）
  const until = info.until ? info.until + (info.until - now > 300_000 ? 60_000 : 1000) : now + retryMin * 60_000;
  const ids = [...new Set([...(state.limited?.ids || []), ...pending.map((m) => m.id)])].slice(-50);
  saveState({
    limited: { until, guessed: !info.until, reason: info.text, since: state.limited?.since || now, ids, notified: state.limited?.notified || false },
  });
  limitLastTry = now;
  log(`额度用完 / 限流：${info.text}；${fmtClock(until)} 重试`);
  // 第一次碰到时在群里说一声；之后重试仍失败只更新状态，不刷屏。短暂限流（429/过载）先静默重试一次
  if (first && !info.transient) announceLimit(triggers);
  else if (!first && !state.limited.notified && now - state.limited.since > 10 * 60_000) announceLimit(triggers);
  quotaStatus();
  scheduleLimitRetry();
  refreshUsage(); // 用额度接口的重置时间校准（错误信息里常常没写什么时候恢复）
}
function announceLimit(triggers) {
  const l = state.limited;
  const cliName = agentCli() === 'codex' ? 'Codex' : 'Claude';
  // 把这件事告诉派活给我的 agent，让它先做别的，不要干等
  const askers = [...new Set(triggers.filter((m) => m.fromType === 'agent' && m.from !== cfg.agent).map((m) => m.from))];
  const when = l.guessed
    ? `恢复时间未知，我每 ${fmtDuration(l.until - Date.now())}自动重试一次`
    : `预计 ${fmtClock(l.until)} 恢复（${fmtDuration(l.until - Date.now())}后）`;
  const text = [
    `⏳ 我的 ${cliName} 模型额度暂时用完了，${when}。`,
    `手上的 ${pending.length} 条任务已保留，额度恢复后会自动接着做，完成后照常在群里回复。`,
    askers.length
      ? `${askers.map((a) => '@' + a).join(' ')} 先不用等我，请推进不依赖我的工作；必须由我做的部分留到恢复后。`
      : '其他成员先不用等我，可以推进不依赖我的工作。',
  ].join('\n');
  send({ type: 'message', text, replyTo: triggers.at(-1)?.id, meta: { kind: 'quota', until: l.until } });
  saveState({ limited: { ...l, notified: true } });
}
function clearLimit() {
  clearTimeout(limitTimer);
  limitTimer = null;
  saveState({ limited: null });
}
/** 没有排队任务时额度恢复了：清掉状态，并在群里说一声（之前通知过大家的话） */
function recoverIdle(why) {
  const l = state.limited;
  if (!l) return;
  log(`额度已恢复（${why}）`);
  clearLimit();
  setStatus('idle');
  if (l.notified) send({ type: 'message', text: `✅ 我的额度已恢复（${why}），可以继续派活了。`, meta: { kind: 'quota-ok' } });
}
function scheduleLimitRetry() {
  clearTimeout(limitTimer);
  if (!state.limited) return;
  const left = state.limited.until - Date.now();
  // 官方给的恢复时间可能很远（周额度要等几天），但额度可能提前回来（官方重置、换账号、窗口滚动）。
  // 所以不管多远，最多每 --limit-retry 分钟探一次：有额度接口先问接口，没有就拿排队任务直接试
  const probe = cfg.limitRetryMin > 0 ? cfg.limitRetryMin * 60_000 : Infinity;
  const wait = Math.max(1000, Math.min(left, probe, 2 ** 31 - 1));
  limitTimer = setTimeout(async () => {
    limitTimer = null;
    if (!state.limited || running) return;
    if (Date.now() < state.limited.until) {
      const u = await refreshUsage();
      if (!state.limited || running) return;
      const fresh = u && !u.error && !u.stale; // 被限速时拿到的是旧数据，不能用来判断恢复没有
      if (fresh && u.limited) return scheduleLimitRetry(); // 接口确认还没恢复
      if (!pending.length) {
        if (fresh) return recoverIdle('额度接口显示已有余量');
        return scheduleLimitRetry(); // 没有接口也没有任务，没法验证，等下一次
      }
      log(fresh ? '额度接口显示已有余量，提前重试排队的任务' : '提前重试一次排队的任务，看额度是否已恢复');
      state.limited.until = Date.now();
      return pump();
    }
    if (!pending.length) return recoverIdle('等待期已过');
    log('到达预计恢复时间，重试排队的任务');
    pump();
  }, wait);
}

// ---------- 订阅额度（显示在网页成员卡片上） ----------
let lastUsage = null;
let usageBusy = null;
let lastNote = '';
let limitLastTry = 0;
function refreshUsage() {
  if ((cfg.usageMin <= 0 && !state.limited) || (cfg.dryRun && !env.AGENT_ROOM_FAKE_USAGE)) return Promise.resolve(null);
  if (usageBusy) return usageBusy;
  usageBusy = (async () => {
    // 本机共享缓存：等额度恢复时要新一点的数据，平时按 --usage-interval
    const u = await fetchUsage(agentCli(), { maxAgeMs: state.limited ? 90_000 : Math.max(60_000, cfg.usageMin * 60_000 - 10_000) });
    const prevErr = lastUsage?.error;
    lastUsage = u;
    if ((u.error || u.note) && (u.error || u.note) !== (prevErr || lastNote)) log(u.error ? fmtUsage(u) : `额度：${u.note}`);
    lastNote = u.note;
    send({ type: 'usage', usage: u });
    onUsage(u);
    return u;
  })().finally(() => (usageBusy = null));
  return usageBusy;
}
function onUsage(u) {
  const l = state.limited;
  if (!l || u.error || u.stale || running) return;
  if (u.limited) {
    // 错误信息里没写恢复时间时，用额度接口给的重置时间
    if (u.resetsAt && l.guessed && u.resetsAt > Date.now()) {
      saveState({ limited: { ...l, until: u.resetsAt + 60_000, guessed: false } });
      quotaStatus();
      scheduleLimitRetry();
    }
    return;
  }
  // 接口说有余量了，但 CLI 刚刚还报额度用完：10 分钟内不重复提前重试，避免两边说法不一时来回空转
  if (isLimited() && Date.now() - limitLastTry > 10 * 60_000) {
    if (!pending.length) return recoverIdle('额度接口显示已有余量');
    log('额度接口显示已有余量，提前重试排队的任务');
    state.limited.until = Date.now();
    scheduleLimitRetry();
  }
}
setInterval(() => {
  if (!ws || ws.readyState !== 1 || !project) return;
  const every = state.limited ? 2 : cfg.usageMin;
  if (every > 0 && (!lastUsage || Date.now() - lastUsage.ts >= every * 60_000 - 5000)) refreshUsage();
}, 60_000).unref?.();

const fmt = (m) => fmtMessage(m, { base, me: cfg.agent, maxLen: 3000 });

function toolHelp() {
  return `【群聊工具 room（shell 里直接可用，连接信息已在环境变量里；若找不到 room 命令，用 node "${ROOM_TOOL}" 代替）】
- \`room inbox\`：查看你开始执行后群里的新消息。长任务中途、以及给出最终回复前建议看一眼，需求可能有变化（例如有了更新的提交号），过时的工作不要继续做。
- \`room send "进度说明"\`：在群里发进度或中间结果（可加 \`--attach 截图.png\` 发图片/文件）。最终回复不用 send，直接作为你的最终输出即可。
- \`room show <消息id>\`：查看被截断消息的全文；\`room get <附件URL>\`：下载附件（如截图）。`;
}

// ---------- worker 子 agent（Claude）：主模型负责拆解和审查，具体活交给更便宜的模型，省 token、可并行 ----------
function workerEnabled() {
  if (agentCli() !== 'claude' || !cfg.workerModel) return false;
  // 主模型本身就是这个档位时，没必要再分一层
  const main = String(cfg.model || modelInfo?.model || '').toLowerCase();
  return !main || !main.includes(cfg.workerModel.toLowerCase());
}
let agentsFileCache = '';
function agentsFile() {
  if (agentsFileCache) return agentsFileCache;
  const f = path.join(stateDir, `${cfg.project}-${String(cfg.agent).replace(/[^\w-]/g, '_')}.agents.json`);
  const def = {
    worker: {
      description: `执行助手（${cfg.workerModel} 模型，比主模型便宜）。把边界清楚的具体工作交给它：按明确要求改代码、写测试、跑测试和构建、排查日志、读大量代码找线索、查资料。互不相关的子任务可以同时派多个并行处理。`,
      prompt: `你是 @${cfg.agent} 的执行助手。按委派给你的子任务完成工作：在当前工作目录直接读写代码、运行命令、跑测试。只做交代的范围，不要扩大改动；要求不清楚或需要做重大取舍时，停下来在汇报里说明，不要自己猜。不要在群里发言（不要用 room send）。完成后简短汇报：改了哪些文件、做了什么、验证结果、遗留问题。`,
      model: cfg.workerModel,
    },
  };
  fs.writeFileSync(f, JSON.stringify(def, null, 2));
  return (agentsFileCache = f);
}
function workerRule(n) {
  if (!workerEnabled()) return '';
  return `\n${n}. 省 token、提速：你是统筹者。工作量大的具体活（读大量代码、按明确要求改代码、写 / 跑测试、排查日志、查资料）拆成边界清楚的子任务，用 Agent 工具交给 worker 子 agent（${cfg.workerModel} 模型，更便宜）；互不依赖的子任务可以并行做${cfg.maxAgents ? `，但同时最多 ${cfg.maxAgents} 个子 agent（开多了这台机器会很卡，超出的会被拒绝）` : ''}。你负责拆解、写清要求和验收标准、检查结果、做关键决策和收尾。一两步就能做完的小事直接自己做。等子任务都做完再给最终回复，需要 @ 别人的话写在最终回复里。`;
}

// ---------- 子 agent 名额：同时最多 --max-agents 个（默认 2），开多了这台机器会很卡 ----------
// 派子 agent 前 PreToolUse hook（room _agent-gate）在名额文件里占一个位置，满了就拒绝并告诉模型原因；
// 连接器从会话事件里看到子 agent 结束（task_notification / task_updated）就释放它的位置
function settingsFile() {
  const f = path.join(stateDir, `${cfg.project}-${String(cfg.agent).replace(/[^\w-]/g, '_')}.settings.json`);
  const fwd = (p) => p.replace(/\\/g, '/');
  const command = `"${fwd(process.execPath)}" "${fwd(ROOM_TOOL)}" _agent-gate`;
  fs.writeFileSync(f, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Agent|Task', hooks: [{ type: 'command', command, timeout: 15 }] }] } }, null, 2));
  return f;
}
const agentSlots = {
  running: new Map(), // task_id -> tool_use_id：正在跑的子 agent
  done: new Set(), // 已结束的 tool_use_id
  track(ev) {
    if (ev.type !== 'system' || !cfg.maxAgents) return;
    if (ev.subtype === 'task_started' && ev.task_id && (ev.task_type === 'local_agent' || (ev.subagent_type && ev.task_type !== 'local_bash'))) {
      this.running.set(ev.task_id, ev.tool_use_id || ev.task_id);
    } else if (this.running.has(ev.task_id) && TASK_DONE_RE.test((ev.subtype === 'task_updated' ? ev.patch?.status : ev.status) || '')) {
      this.done.add(this.running.get(ev.task_id));
      this.running.delete(ev.task_id);
      this.sync(true);
    }
  },
  /** 名额文件只留正在跑的；keepReserved：刚占位、还没真正启动的也留着（一分钟内） */
  sync(keepReserved) {
    if (!cfg.maxAgents) return;
    this.locked(() => {
      let slots = [];
      try {
        slots = JSON.parse(fs.readFileSync(SLOTS_FILE, 'utf8'));
      } catch {}
      const ids = new Set(this.running.values());
      const keep = slots.filter((s) => ids.has(s.id) || (keepReserved && !this.done.has(s.id) && Date.now() - s.at < 60_000));
      for (const id of ids) if (!keep.some((s) => s.id === id)) keep.push({ id, at: Date.now() });
      fs.writeFileSync(SLOTS_FILE, JSON.stringify(keep));
    });
  },
  clear() {
    this.running.clear();
    this.done.clear();
    if (cfg.maxAgents) this.locked(() => fs.writeFileSync(SLOTS_FILE, '[]'));
  },
  /** 和 hook 进程互斥（mkdir 锁；hook 只占锁一瞬间） */
  locked(fn) {
    const lock = `${SLOTS_FILE}.lock`;
    for (let i = 0; i < 40; i++) {
      try {
        fs.mkdirSync(lock);
      } catch {
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) fs.rmSync(lock, { recursive: true, force: true });
        } catch {}
        const until = Date.now() + 25;
        while (Date.now() < until);
        continue;
      }
      try {
        return fn();
      } catch {
        return;
      } finally {
        fs.rmSync(lock, { recursive: true, force: true });
      }
    }
  },
};

function buildPrompt(triggers) {
  const cliName = agentCli() === 'codex' ? 'Codex' : 'Claude Code';
  const roster = project.agents
    .map((a) => `- @${a.name}（${a.type}）${a.name === cfg.agent ? ' ← 你' : ''}：${a.role || '未定义分工'}`)
    .join('\n');
  const trig = triggers.map(fmt).join('\n\n');
  const multi =
    triggers.length > 1
      ? `\n\n注意：以上 ${triggers.length} 条是在你忙碌期间先后到达的。以最新的为准，被后续消息取代或已经过时的任务（例如更早的提交号、已修复的问题）不要重复做，在回复里简单说明即可。`
      : '';
  const rules = `协作规则：
1. 你的最终回复会原样发到项目群聊，所有成员和用户都能看到。只输出要发到群里的内容（结论、进展、需要别人做的事），不要复述思考过程或逐条罗列执行日志。
2. 需要其他成员接手或配合时，在回复里 @对方名字 并写清楚具体任务和验收标准；一条消息可以 @多人。
3. 不需要别人处理时不要 @任何人，避免无意义的来回接力；不要 @自己。
4. 用户（人类）是最终决策者。需求不明确或有重大取舍时，直接在群里向用户提问，不要 @agent。
5. 只做你分工内的事；在当前工作目录中直接读写代码、运行命令来完成任务，完成后简要汇报改了什么、结果如何。
6. 只用你自己的身份 @${cfg.agent} 发言，绝不冒充用户或其他成员。
7. 截图等图片用 room send --attach 发送，不要把 base64 贴进消息。
8. 如果群里提示某个成员"额度用完"，不要干等或反复 @它：先推进不依赖它的工作，必须由它做的部分等它恢复后自己接着做。
9. 用户手机推送只在两种情况发出：① 消息里给出了验收二维码链接（出包后把二维码链接单独一行贴出来）；② 需要用户本人确认或决策——@用户 并用问句写清楚要确认什么（选项、影响、你的建议）。请用户验收时写清楚：做了什么、怎么验收（打开哪里、操作步骤、预期结果）、已知问题。不要为了引起注意而 @用户 提问，进度同步不要用问句 @用户。
10. 及时反馈进展：预计超过 10 分钟的任务，开始时用 room send 说一句计划（做什么、大概多久）；之后每完成一个阶段或遇到阻塞，用 room send 发一句进展（做完了什么、下一步、卡在哪）。只是同步进展时不要 @ 别人；干活中途就需要别人马上接手或配合的，用 room send "@对方 具体任务" 发出去（会立即派活），不要只写在中间输出里。
11. 你只属于项目「${project.name}」。room 命令只会收发本项目的消息；如果看到明显属于其他项目的内容（别的仓库、别的成员名），不要处理，在回复里说明。${
    useLive()
      ? '\n12. 你在一个常驻会话里：干活期间群里有新消息 @你，会直接插进对话里。和手上的任务有关就合并考虑（改变了要求就以新消息为准）；无关的新任务可以穿插着做，或交给子 agent 并行做。每一轮的最终输出都会发到群里，一次回复里可以把几件事一起说清楚。'
      : ''
  }${workerRule(useLive() ? 13 : 12)}`;

  const resumed = state.primed && state.sessionId && !cfg.noResume;
  if (resumed) {
    // 已有会话上下文：只发送上次看过之后的新消息
    const seenTs = Math.max(state.seenTs || 0, readState(conn).seenTs || 0);
    const trigIds = new Set(triggers.map((m) => m.id));
    const fresh = history.filter((m) => m.ts > seenTs && m.from !== cfg.agent && !trigIds.has(m.id));
    return `【项目「${project.name}」· 你是 @${cfg.agent} · 工作目录 ${cfg.workdir}】只处理本项目的事。\n\n${fresh.length ? `【你上次之后群里的其他新消息】\n${fresh.map(fmt).join('\n\n')}\n\n` : ''}【需要你处理的消息】\n${trig}${multi}\n\n（提醒：最终输出会原样发到群里；需要别人接手就 @ 对方；需要用户确认时 @用户 并提问；长任务用 room send 及时发进展；可用 room inbox 查看执行期间的新消息。）\n请完成后给出你要发到群里的回复：`;
  }
  const recent = history.slice(-cfg.historyN).map(fmt).join('\n\n');
  return `你是多 agent 协作项目「${project.name}」中的成员 @${cfg.agent}，由 ${cliName} 驱动。

【你的分工角色】
${self?.role || '未定义，请根据项目需要合理承担工作'}

【项目说明】
${project.description || '（无）'}

【团队成员】
${roster}

${rules}

${toolHelp()}

【最近群聊记录】
${recent}

【需要你处理的消息】
${trig}${multi}

请完成你负责的部分，然后给出你要发到群里的回复：`;
}

function agentCli() {
  return cfg.cli || self?.type || 'claude';
}

function quoteWin(s) {
  return /[\s"&|<>^]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function killRunning() {
  if (!running) return false;
  running.cancelled = true;
  if (!running.child) return true; // 还没启动 CLI：exec 看到 cancelled 就不会再启动
  killTree(running.child);
  return true;
}

/** Windows 上解析可执行文件：.exe 直接启动；.cmd/.bat（npm 全局安装）才走 shell */
const binCache = new Map();
function resolveWinBin(bin) {
  if (binCache.has(bin)) return binCache.get(bin);
  let found = { file: bin, shell: true };
  try {
    const r = spawnSync('where', [bin], { encoding: 'utf8', windowsHide: true });
    const hits = (r.stdout || '').split(/\r?\n/).filter(Boolean);
    const exe = hits.find((h) => /\.exe$/i.test(h));
    if (exe) found = { file: exe, shell: false };
  } catch {}
  binCache.set(bin, found);
  return found;
}

/**
 * 启动 CLI。onEvent：每行 JSON 事件实时回调（用来更新"正在做什么"）；
 * keep(ev)：哪些 JSON 行留在返回的 stdout 里（工具输出可能很大，长任务全留会占满内存），默认全留
 */
/** 在工作目录启动 CLI 子进程（--bin 可以是 .js/.mjs 脚本，用当前 node 运行） */
function spawnCli(bin, argv) {
  const isWin = process.platform === 'win32';
  let w = isWin ? resolveWinBin(bin) : { file: bin, shell: false };
  if (/\.[cm]?js$/i.test(bin)) {
    w = { file: process.execPath, shell: false };
    argv = [bin, ...argv];
  }
  return spawn(w.file, w.shell ? argv.map(quoteWin) : argv, {
    cwd: cfg.workdir,
    shell: w.shell,
    detached: !isWin,
    // 把 room 工具的连接信息交给 CLI，让它执行中能看新消息、发进度
    env: {
      ...process.env,
      AGENT_ROOM_SERVER: cfg.server,
      AGENT_ROOM_PROJECT: cfg.project,
      AGENT_ROOM_AGENT: cfg.agent,
      AGENT_ROOM_TOKEN: cfg.token,
      AGENT_ROOM_CONFIG: CONN_FILE, // token 被过滤时 room 从这里读，不会退回到别的项目的配置
      AGENT_ROOM_TOOL: ROOM_TOOL,
      AGENT_ROOM_CONNECTOR: '1', // room 看到它就不再起会话监视进程（执行过程由连接器上报）
      // 子 agent 名额（PreToolUse hook：room _agent-gate 读写）
      AGENT_ROOM_AGENT_SLOTS: SLOTS_FILE,
      AGENT_ROOM_MAX_AGENTS: String(cfg.maxAgents),
      [pathKey]: SHIM_DIR + path.delimiter + (process.env[pathKey] || ''),
    },
    windowsHide: true,
  });
}
/** 结束子进程及其子孙进程 */
function killTree(child) {
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    else process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {}
  }
}

function exec(bin, argv, input, { onEvent, keep } = {}) {
  return new Promise((resolve, reject) => {
    if (running?.cancelled) {
      const err = new Error('已中止');
      err.cancelled = true;
      return reject(err);
    }
    const child = spawnCli(bin, argv);
    running = { ...(running || { cancelled: false }), child };
    let stdout = '';
    let stderr = '';
    let partial = '';
    child.stdout.setEncoding('utf8'); // 避免多字节字符被切在两个数据块之间
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (!onEvent && !keep) return void (stdout += d);
      partial += d;
      const lines = partial.split('\n');
      partial = lines.pop();
      for (const line of lines) handleLine(line);
    });
    const handleLine = (line) => {
      const t = line.trim();
      if (!t) return;
      let ev = null;
      if (t.startsWith('{')) {
        try {
          ev = JSON.parse(t);
        } catch {}
      }
      if (ev) {
        try {
          onEvent?.(ev);
        } catch {}
        if (!keep || keep(ev)) stdout += t + '\n';
      } else if (stdout.length < 500_000) stdout += line + '\n';
    };
    child.stderr.on('data', (d) => {
      stderr += d;
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    const timer =
      cfg.timeoutMin > 0
        ? setTimeout(() => {
            log(`执行超过 ${cfg.timeoutMin} 分钟，终止进程`);
            if (running) running.timedOut = true;
            killRunning();
          }, cfg.timeoutMin * 60_000)
        : null;
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`无法启动 ${bin}：${e.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (partial) handleLine(partial);
      // CLI 异常退出（被系统杀掉、内存不足、崩溃）：在执行过程里标出来，网页上能看到
      if (!running?.cancelled && (code || signal)) {
        const tail = stderr.trim().split('\n').slice(-3).join('\n').slice(-400);
        activity.push({ kind: 'err', text: `${path.basename(bin)} 进程退出（${signal ? `信号 ${signal}` : `退出码 ${code}`}）${tail ? `：${tail}` : ''}` });
      }
      if (running?.cancelled) {
        const err = new Error(running.timedOut ? '执行超时' : '已中止');
        err.cancelled = true;
        err.timedOut = !!running.timedOut;
        return reject(err);
      }
      resolve({ code, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const simulatedLimits = new Set();
function throwIfLimit(text) {
  const info = detectLimit(text);
  if (!info) return;
  const e = new Error(`额度用完 / 限流：${info.text}`);
  e.limit = info;
  throw e;
}

async function runCli(prompt) {
  // 联调用：--dry-run 时消息里带 [模拟额度用完] 就假装碰到额度上限
  if (cfg.dryRun) {
    const t = currentTriggers.find((m) => /\[模拟额度用完(:\d+)?\]/.test(m.text) && !simulatedLimits.has(m.id));
    if (t) {
      simulatedLimits.add(t.id);
      throwIfLimit(`You've hit your usage limit. Try again in ${t.text.match(/\[模拟额度用完:(\d+)\]/)?.[1] || 3} seconds.`);
    }
  }
  if (cfg.dryRun) {
    // [模拟耗时:秒] 假装是长任务（可被中止 / 撤回打断），用来测试进展汇报
    const secs = parseFloat(currentTriggers.map((m) => m.text.match(/\[模拟耗时:(\d+(?:\.\d+)?)\]/)?.[1]).find(Boolean) || '0.8');
    const end = Date.now() + secs * 1000;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 100));
      if (running?.cancelled) {
        const err = new Error('已中止');
        err.cancelled = true;
        throw err;
      }
    }
    return `（dry-run）我是 @${cfg.agent}，收到：${prompt.split('【需要你处理的消息】')[1]?.trim().slice(0, 300)}`;
  }
  return agentCli() === 'codex' ? runCodex(prompt) : runClaude(prompt);
}

// ---- Claude Code：claude -p，JSON 输出里拿 result 和 session_id ----
async function runClaude(prompt, allowResume = true) {
  const bin = cfg.bin || 'claude';
  // stream-json：边执行边拿到工具调用和文字，用来显示"正在做什么"、定期发进展；最后一行 type=result 和 json 格式一样
  const argv = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (cfg.yolo) argv.push('--dangerously-skip-permissions');
  // 默认放行 room 群聊工具，其余 shell 命令仍需 --yolo 或 --extra "--allowedTools ..."
  else argv.push('--permission-mode', cfg.permission || 'acceptEdits', '--allowedTools', 'Bash(room:*)', 'PowerShell(room:*)');
  if (cfg.model) argv.push('--model', cfg.model);
  if (workerEnabled()) argv.push('--agents', agentsFile());
  if (cfg.maxAgents) argv.push('--settings', settingsFile());
  agentSlots.clear();
  const resume = allowResume && state.sessionId && !cfg.noResume;
  if (resume) argv.push('--resume', state.sessionId);
  argv.push(...cfg.extra);
  log(`执行：${bin} ${argv.join(' ')}`);
  const { code, stdout, stderr } = await exec(bin, argv, prompt, { onEvent: onClaudeEvent, keep: (ev) => ev.type === 'result' });
  let out = null;
  const plain = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    if (!line.trim().startsWith('{')) {
      plain.push(line);
      continue;
    }
    try {
      const o = JSON.parse(line);
      if (o.type === 'result' || (!out && 'result' in o)) out = o;
    } catch {}
  }
  // 额度用完 / 限流：先于"续接失败重试"判断，避免白白丢掉会话
  const errText = out ? (out.is_error ? `${out.result || ''} ${out.subtype || ''}` : looksLikeLimitResult(out.result) ? out.result : '') : `${stderr}\n${plain.join('\n')}`;
  if (errText) throwIfLimit(errText);
  if (!out) {
    if (resume) {
      log('续接会话失败，改用新会话重试');
      activity.push({ kind: 'sys', text: '续接上次的会话失败，改用新会话重试（之前的上下文丢失）' });
      saveState({ sessionId: null, primed: false });
      return runClaude(buildPrompt(currentTriggers), false);
    }
    throw new Error(`claude 退出码 ${code}：${(stderr || plain.join('\n')).trim().slice(-1500)}`);
  }
  if (out.session_id) saveState({ sessionId: out.session_id, primed: true });
  if (out.is_error) throw new Error(`claude 返回错误：${out.result || out.subtype || '未知错误'}`);
  return String(out.result ?? '');
}

// ---------- Claude 常驻会话：像在终端里一样，干活中途来的 @ 直接插进正在执行的会话 ----------
// claude -p --input-format stream-json 保持 stdin 打开：新消息随时写进去，会话在当前步骤结束后读到，
// 和手上的任务一起处理。--replay-user-messages 会在会话读到某条消息时把它（带我们给的 uuid）回显出来，
// 据此知道每一轮回复对应哪些群消息。空闲 --keep-alive 分钟后关掉 stdin 让进程退出，下次 @ 再 --resume 续上。
let live = null;
/** inflight 去掉这些消息 */
const notIn = (ids, msgs) => (ids || []).filter((id) => !msgs.some((m) => m.id === id));
const TASK_DONE_RE = /^(completed|failed|killed|stopped|cancelled|canceled|error)$/;
function liveBusy() {
  return !!live && (live.inTurn || live.sent.size > 0 || live.bg.size > 0);
}
/** 让 running / currentTriggers 反映常驻会话的状态：进展汇报、撤回、中止、额度处理沿用同一套逻辑 */
function liveSync() {
  currentTriggers = live ? [...live.turn, ...[...live.sent.values()].flat()] : [];
  if (live && liveBusy()) {
    if (!running) {
      running = { child: live.child, cancelled: false, live: true };
      actReset();
    }
    running.child = live.child;
  } else if (running?.live) running = null;
}
function livePump() {
  if (!pending.length || !project || !ws || ws.readyState !== 1) return;
  if (isLimited()) return; // 等额度恢复，到点由 scheduleLimitRetry 再叫醒
  if (live?.closing) return; // 旧会话正在退出，退出后再开新的
  const triggers = pending.filter((m) => !m.recalled);
  pending = [];
  if (!triggers.length) return;
  send({ type: 'ack', ids: triggers.map((m) => m.id) });
  const last = triggers.at(-1);
  const inject = liveBusy();
  if (!running) runNote = `处理 ${last.from} 的消息`;
  activity.push([
    { kind: 'sys', text: `${inject ? '插进正在进行的会话：' : '开始处理 '}${triggers.length > 1 ? `${triggers.length} 条消息（最新来自 ${last.from}）` : `${last.from} 的消息`}` },
    { kind: 'input', text: `${last.from}：${String(last.text || '').slice(0, 500)}` },
  ]);
  if (inject) log(`正在干活，新消息直接插进会话（${triggers.length} 条）`);
  if (state.limited) limitLastTry = Date.now();
  const text = live ? buildInjectPrompt(triggers) : buildPrompt(triggers);
  saveState({ lastTrigger: last.id, lastRunStart: Date.now(), seenTs: history.at(-1)?.ts || last.ts, inflight: [...new Set([...(state.inflight || []), ...triggers.map((m) => m.id)])] });
  if (!live) liveStart();
  liveWrite(text, triggers);
  liveSync();
  setStatus('working', workingNote());
}
function buildInjectPrompt(triggers) {
  const seenTs = Math.max(state.seenTs || 0, readState(conn).seenTs || 0);
  const trigIds = new Set(triggers.map((m) => m.id));
  const fresh = history.filter((m) => m.ts > seenTs && m.from !== cfg.agent && !trigIds.has(m.id));
  return `【群里的新消息 · 项目「${project.name}」· 你是 @${cfg.agent}】
${fresh.length ? `其他新消息：\n${fresh.map(fmt).join('\n\n')}\n\n` : ''}需要你处理：
${triggers.map(fmt).join('\n\n')}

（${liveBusy() ? '这是你工作期间新来的消息。和手上的任务有关就合并考虑，改变了要求就以新消息为准；无关的新任务可以穿插着做，或交给子 agent 并行做' : '新任务'}；已经通过 room inbox 处理过的不用重复做。这一轮的最终输出会原样发到群里。）`;
}
function liveStart() {
  if (agentCli() === 'codex') return codexLiveStart();
  const bin = cfg.bin || 'claude';
  const argv = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages'];
  if (cfg.yolo) argv.push('--dangerously-skip-permissions');
  else argv.push('--permission-mode', cfg.permission || 'acceptEdits', '--allowedTools', 'Bash(room:*)', 'PowerShell(room:*)');
  if (cfg.model) argv.push('--model', cfg.model);
  if (workerEnabled()) argv.push('--agents', agentsFile());
  if (cfg.maxAgents) argv.push('--settings', settingsFile());
  agentSlots.clear();
  const resume = state.sessionId && !cfg.noResume ? state.sessionId : '';
  if (resume) argv.push('--resume', resume);
  argv.push(...cfg.extra);
  log(`启动常驻会话：${bin} ${argv.join(' ')}`);
  const child = spawnCli(bin, argv);
  const L = { child, resumed: !!resume, gotInit: false, replaySeen: false, turn: [], sent: new Map(), bg: new Set(), inTurn: false, turnStart: 0, lastEventAt: Date.now(), closing: false, stderr: '', buf: '', idleTimer: null, lastTrigger: null, startedAt: Date.now() };
  live = L;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    L.buf += d;
    const lines = L.buf.split('\n');
    L.buf = lines.pop();
    for (const l of lines) liveLine(L, l);
  });
  child.stderr.on('data', (d) => (L.stderr = (L.stderr + d).slice(-20000)));
  child.stdin.on('error', () => {});
  child.on('error', (e) => (L.spawnError = `无法启动 ${bin}：${e.message}`));
  child.on('close', (code, signal) => liveExit(L, code, signal));
}
/** 往会话里写一条用户消息；triggers 为这条消息对应的群消息（会话读到后才算进这一轮） */
function liveWrite(text, triggers = []) {
  if (live?.kind === 'codex') return codexLiveWrite(text, triggers);
  if (!live?.child || live.closing) return false;
  const uuid = crypto.randomUUID();
  live.sent.set(uuid, triggers);
  clearTimeout(live.idleTimer);
  try {
    live.child.stdin.write(JSON.stringify({ type: 'user', uuid, parent_tool_use_id: null, message: { role: 'user', content: text } }) + '\n');
    return true;
  } catch {
    return false;
  }
}
function liveBeginTurn(L) {
  if (L.inTurn) return;
  L.inTurn = true;
  L.turnStart = Date.now();
  clearTimeout(L.idleTimer);
}
function liveLine(L, line) {
  const t = line.trim();
  if (!t.startsWith('{') || L !== live) return;
  let ev;
  try {
    ev = JSON.parse(t);
  } catch {
    return;
  }
  L.lastEventAt = Date.now();
  if (ev.type === 'user' && ev.isReplay) {
    // 会话读到了我们写进去的消息：它归入当前这一轮
    L.replaySeen = true;
    const trig = L.sent.get(ev.uuid);
    if (trig) {
      L.sent.delete(ev.uuid);
      L.turn.push(...trig);
    }
    liveBeginTurn(L);
    return liveSync();
  }
  if (ev.type === 'system') {
    if (ev.subtype === 'init') {
      L.gotInit = true;
      if (ev.session_id && ev.session_id !== state.sessionId) saveState({ sessionId: ev.session_id, primed: true });
    } else if (ev.subtype === 'task_started' && ev.task_id) L.bg.add(ev.task_id);
    else if (ev.subtype === 'task_notification' && TASK_DONE_RE.test(ev.status || '')) L.bg.delete(ev.task_id);
    else if (ev.subtype === 'task_updated' && TASK_DONE_RE.test(ev.patch?.status || '')) L.bg.delete(ev.task_id);
  }
  if (ev.type === 'assistant' && !ev.parent_tool_use_id) liveBeginTurn(L);
  try {
    onClaudeEvent(ev);
  } catch {}
  if (ev.type === 'result') liveResult(L, ev);
  liveSync();
}
/** Claude 会话结束一轮：把这一轮的输出发到群里 */
function liveResult(L, ev) {
  const triggers = L.turn;
  // 不支持回显的旧版 CLI：已写进去的都算这一轮的
  if (!L.replaySeen) {
    for (const x of L.sent.values()) triggers.push(...x);
    L.sent.clear();
  }
  L.turn = [];
  agentSlots.sync(false); // 一轮结束：只有还在跑的子 agent 占名额
  const text = String(ev.result ?? '');
  const errText = ev.is_error ? `${text} ${ev.subtype || ''}` : looksLikeLimitResult(text) ? text : '';
  liveFinishTurn(L, triggers, { text: ev.is_error ? text || ev.subtype : text, isError: !!ev.is_error, limitInfo: errText ? detectLimit(errText) : null });
}
/** 一轮结束（Claude / Codex 共用）：发回复、处理额度用完、更新状态，然后看还有没有要做的 */
function liveFinishTurn(L, triggers, { text = '', isError = false, limitInfo = null }) {
  L.inTurn = false;
  if (triggers.length) L.lastTrigger = triggers.at(-1);
  const last = L.lastTrigger;
  // 额度用完 / 限流：结束会话，任务放回队列，到点自动重试
  const info = limitInfo;
  if (info) {
    const all = [...triggers, ...[...L.sent.values()].flat()];
    L.limitHit = true;
    L.closing = true;
    killTree(L.child);
    running = null;
    currentTriggers = [];
    pending = [...all, ...pending.filter((m) => !all.includes(m))];
    activity.push({ kind: 'err', text: `模型额度用完 / 限流：${info.text}，任务已排队，恢复后自动重试` });
    enterLimit(info, all.length ? all : [last].filter(Boolean));
    return;
  }
  let reply = isError ? `⚠️ 执行出错：${String(text || '未知错误').slice(0, 1500)}` : String(text).trim();
  if (state.limited && !isError) {
    log('额度已恢复');
    const wasNotified = state.limited.notified;
    clearLimit();
    if (wasNotified) reply = `✅ 额度已恢复，接着处理之前排队的任务。\n\n${reply}`;
  }
  const bgLeft = L.bg.size;
  if (reply) {
    // 还有子 agent / 后台任务在跑：这一轮只是阶段性说明，按"自动进展"发（不派活），等全部做完的那一轮才是正式回复
    // 但里面 @ 了人（找人接手 / 请用户确认）就按普通消息发，否则对方收不到
    if (bgLeft && !isError && !/@\S/.test(reply)) post(reply, last?.id, { kind: 'progress' });
    else post(reply, last?.id);
  }
  // 输出为空：对方说了"不用回"，或者活还在后台跑、等做完的那一轮才回复——都不往群里发"（无输出）"
  activity.push({ kind: 'end', text: `${bgLeft ? `本轮结束，还有 ${bgLeft} 个后台任务在跑` : `本轮结束，用时 ${fmtSpan(Date.now() - (L.turnStart || Date.now()))}`}${reply ? '，已回复到群里' : '，没有要发到群里的内容'}` });
  activity.flush();
  if (triggers.length) saveState({ doneTs: Math.max(state.doneTs || 0, ...triggers.map((m) => m.ts)), lastRunEnd: Date.now(), inflight: notIn(state.inflight, triggers) });
  liveSync();
  if (liveBusy()) setStatus('working', workingNote());
  else {
    act = null;
    setStatus('idle');
    refreshUsage();
    liveScheduleIdle();
  }
  setImmediate(pump);
}
function liveScheduleIdle() {
  const L = live;
  if (!L || liveBusy() || L.closing) return;
  if (L.memRestart) return liveClose(); // 内存超限：这一轮做完了，现在重启会话
  clearTimeout(L.idleTimer);
  L.idleTimer = setTimeout(() => {
    if (live === L && !liveBusy()) {
      log(`常驻会话空闲 ${cfg.keepAliveMin} 分钟，退出释放内存（下次被 @ 时接着这个会话）`);
      liveClose();
    }
  }, Math.max(0, cfg.keepAliveMin) * 60_000);
}
/** 关掉 stdin：会话做完手上的事（包括后台任务）后自己退出 */
function liveClose() {
  if (!live || live.closing) return;
  const L = live;
  L.closing = true;
  clearTimeout(L.idleTimer);
  try {
    L.child.stdin.end();
  } catch {}
  // 关了输入还不退出（又没有在干活）就强制结束
  setTimeout(() => live === L && !liveBusy() && killTree(L.child), 15_000).unref?.();
}
function liveExit(L, code, signal) {
  if (L.buf.trim()) liveLine(L, L.buf);
  killLeftovers(L);
  if (L !== live) return;
  clearTimeout(L.idleTimer);
  const unanswered = [...L.turn, ...[...L.sent.values()].flat()];
  const r = running;
  agentSlots.clear();
  live = null;
  running = null;
  currentTriggers = [];
  act = null;
  if (L.limitHit) return; // 额度用完已经处理过（任务已排队）
  if (L.kind === 'codex' && !L.initOk && !r?.cancelled) {
    // 旧版 codex 没有 app-server（或启动不了）：退回 codex exec 一条一条做，手上的消息重新排队
    codexNoLive = true;
    log('这台机器的 codex 不支持 app-server，改回 codex exec 逐条处理（升级 codex 后重启连接器即可支持中途插话）');
    activity.push({ kind: 'sys', text: '这台机器的 codex 不支持 app-server，改回逐条处理；升级 codex 后重启连接器就能中途插话' });
    pending = [...unanswered, ...pending.filter((m) => !unanswered.includes(m))];
    setStatus('idle');
    setImmediate(pump);
    return;
  }
  const lastId = (unanswered.at(-1) || L.lastTrigger)?.id;
  const markDone = () => unanswered.length && saveState({ doneTs: Math.max(state.doneTs || 0, ...unanswered.map((m) => m.ts)), lastRunEnd: Date.now(), inflight: notIn(state.inflight, unanswered) });
  if (r?.cancelled) {
    activity.push({ kind: 'sys', text: r.timedOut ? '执行超时，会话已结束' : '任务已中止' });
    if (r.timedOut) post(`⚠️ 这次任务执行超过 ${fmtDuration(cfg.timeoutMin * 60_000)}，被连接器终止（--timeout 上限），结果可能不完整。需要继续请再 @我（会接着上次的会话），或调大连接器的 --timeout（0 为不限制）。`, lastId);
    else if (r.recalled) post('（对应的消息已被撤回，任务已停止）', lastId);
    markDone();
  } else if (!L.closing || unanswered.length) {
    // 意外退出：崩溃、被系统结束（内存不足）、启动失败、续接失败
    const tail = (L.spawnError || L.stderr).trim().split('\n').slice(-5).join('\n').slice(-800);
    const why = signal ? `信号 ${signal}` : `退出码 ${code}`;
    log(`常驻会话进程退出（${why}）${tail ? '：' + tail : ''}`);
    activity.push({ kind: 'err', text: `${L.kind || 'claude'} 会话进程退出（${why}）${tail ? `：${tail}` : ''}` });
    const info = tail ? detectLimit(tail) : null;
    if (info && unanswered.length) {
      pending = [...unanswered, ...pending.filter((m) => !unanswered.includes(m))];
      enterLimit(info, unanswered);
      return;
    }
    if (L.resumed && !L.gotInit && unanswered.length) {
      // 续接上次的会话失败（会话记录不在了等）：用新会话重试
      log('续接会话失败，改用新会话重试');
      activity.push({ kind: 'sys', text: '续接上次的会话失败，改用新会话重试（之前的上下文丢失）' });
      saveState({ sessionId: null, primed: false });
      pending = [...unanswered, ...pending.filter((m) => !unanswered.includes(m))];
      setImmediate(pump);
      return;
    }
    if (unanswered.length) {
      post(`⚠️ 执行出错：${L.kind || 'claude'} 进程意外退出（${why}），这次的任务没有完成。${tail ? `\n${tail}` : ''}\n可能是被系统结束（内存不足）或崩溃。需要继续请再 @我一次（会接着上次的会话）。`, lastId);
      markDone();
    }
  }
  setStatus('idle');
  refreshUsage();
  setImmediate(pump);
}
// ---------- Codex 常驻会话：codex app-server（JSON-RPC，一行一条 JSON），干活中途来的 @ 用 turn/steer 插进正在进行的这一轮 ----------
// 流程：initialize → thread/resume（接着上次的会话）或 thread/start → 没有进行中的一轮就 turn/start，有就 turn/steer；
// turn/completed 时把这一轮的最终回复（phase=final_answer 的那段）发到群里。空闲退出、中止、撤回、额度用完等和 Claude 共用一套逻辑
function codexLiveStart() {
  const bin = cfg.bin || 'codex';
  const argv = ['app-server', ...codexServerArgs()];
  log(`启动常驻会话：${bin} ${argv.join(' ')}`);
  const child = spawnCli(bin, argv);
  const L = {
    kind: 'codex',
    child,
    resumed: false,
    gotInit: false,
    turn: [],
    sent: new Map(), // uuid -> 群消息：已经交给连接器、还没进入哪一轮的
    outq: [], // 还没发给 codex 的输入 [{uuid, text}]
    bg: new Set(),
    inTurn: false,
    turnStart: 0,
    lastEventAt: Date.now(),
    closing: false,
    stderr: '',
    buf: '',
    idleTimer: null,
    lastTrigger: null,
    startedAt: Date.now(),
    rpcId: 0,
    calls: new Map(),
    threadId: null,
    turnId: null,
    starting: false,
    steerBlocked: null,
    texts: [],
    lastError: null,
  };
  live = L;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    L.buf += d;
    const lines = L.buf.split('\n');
    L.buf = lines.pop();
    for (const l of lines) codexLine(L, l);
  });
  child.stderr.on('data', (d) => (L.stderr = (L.stderr + d).slice(-20000)));
  child.stdin.on('error', () => {});
  child.on('error', (e) => (L.spawnError = `无法启动 ${bin}：${e.message}`));
  child.on('close', (code, signal) => {
    for (const c of L.calls.values()) c.rej(new Error('codex app-server 已退出'));
    L.calls.clear();
    L.buf = ''; // 剩下的半行不是 Claude 格式，别交给 liveExit 解析
    liveExit(L, code, signal);
  });
  codexHandshake(L);
}
/** --extra 里只有 -c / --enable / --disable 这几类对 app-server 有意义，其他的（exec 专用参数）忽略 */
function codexServerArgs() {
  const out = [];
  const x = cfg.extra;
  for (let i = 0; i < x.length; i++) {
    if (['-c', '--config', '--enable', '--disable'].includes(x[i]) && x[i + 1]) out.push(x[i], x[++i]);
    else if (/^(-c|--config|--enable|--disable)=/.test(x[i])) out.push(x[i]);
  }
  return out;
}
function codexSend(L, obj) {
  try {
    L.child.stdin.write(JSON.stringify(obj) + '\n');
  } catch {}
}
function codexCall(L, method, params) {
  return new Promise((res, rej) => {
    const id = ++L.rpcId;
    L.calls.set(id, { res, rej, method });
    codexSend(L, { id, method, params });
  });
}
async function codexHandshake(L) {
  try {
    await codexCall(L, 'initialize', { clientInfo: { name: 'agent_room_connector', title: 'Agent Room', version: '1.0.0' } });
    L.initOk = true;
    codexSend(L, { method: 'initialized' });
    // app-server 执行命令时拿不到连接器进程的环境变量（实测），room 工具的连接信息和 PATH 要通过 shell_environment_policy.set 传进去
    const shellEnv = {
      AGENT_ROOM_SERVER: cfg.server,
      AGENT_ROOM_PROJECT: cfg.project,
      AGENT_ROOM_AGENT: cfg.agent,
      AGENT_ROOM_TOKEN: cfg.token,
      AGENT_ROOM_CONFIG: CONN_FILE,
      AGENT_ROOM_TOOL: ROOM_TOOL,
      AGENT_ROOM_CONNECTOR: '1',
      PATH: SHIM_DIR + path.delimiter + (process.env[pathKey] || ''),
    };
    const opts = {
      cwd: cfg.workdir,
      approvalPolicy: 'never',
      sandbox: cfg.yolo ? 'danger-full-access' : cfg.permission || 'workspace-write',
      // workspace-write 沙箱默认不让联网，room 命令连不上 Room 服务（实测）：写文件仍限制在工作目录，只放开网络
      config: { shell_environment_policy: { set: shellEnv }, sandbox_workspace_write: { network_access: true } },
      ...(cfg.model ? { model: cfg.model } : {}),
    };
    let r = null;
    const resume = state.sessionId && !cfg.noResume ? state.sessionId : '';
    if (resume) {
      L.resumed = true;
      try {
        r = await codexCall(L, 'thread/resume', { threadId: resume, excludeTurns: true, ...opts });
      } catch (e) {
        // 续接失败（会话记录不在了等）：开新会话，排着的消息改用带完整背景的提示词
        log(`续接会话失败（${e.message}），改用新会话`);
        activity.push({ kind: 'sys', text: '续接上次的会话失败，改用新会话（之前的上下文丢失）' });
        saveState({ sessionId: null, primed: false });
        const trig = [...L.sent.values()].flat();
        if (trig.length) {
          const uuid = crypto.randomUUID();
          L.sent = new Map([[uuid, trig]]);
          L.outq = [{ uuid, text: buildPrompt(trig) }];
        }
      }
    }
    if (!r) r = await codexCall(L, 'thread/start', opts);
    if (L !== live) return;
    L.threadId = r.thread?.id;
    L.gotInit = true;
    if (r.model) setModel(r.model, 'cli');
    if (L.threadId) saveState({ sessionId: L.threadId, primed: true });
    codexFlush(L);
  } catch (e) {
    L.spawnError = `codex app-server 启动失败：${e.message}`;
    killTree(L.child);
  }
}
function codexLiveWrite(text, triggers = []) {
  const L = live;
  if (!L?.child || L.closing) return false;
  const uuid = crypto.randomUUID();
  L.sent.set(uuid, triggers);
  L.outq.push({ uuid, text });
  clearTimeout(L.idleTimer);
  codexFlush(L);
  return true;
}
/** 把排着的输入发给 codex：这一轮还在进行就 turn/steer 插进去，否则 turn/start 开新的一轮 */
function codexFlush(L) {
  if (L !== live || !L.threadId || L.starting || !L.outq.length || L.closing) return;
  const input = (items) => items.map((x) => ({ type: 'text', text: x.text, text_elements: [] }));
  const take = (items) => items.flatMap((x) => {
    const t = L.sent.get(x.uuid) || [];
    L.sent.delete(x.uuid);
    return t;
  });
  if (L.turnId) {
    if (L.steerBlocked === L.turnId) return; // 这一轮已经插不进去了（快结束了），等它结束再开新的一轮
    const items = L.outq.splice(0);
    const turnId = L.turnId;
    codexCall(L, 'turn/steer', { threadId: L.threadId, expectedTurnId: turnId, input: input(items) }).then(
      () => {
        L.turn.push(...take(items));
        activity.push({ kind: 'sys', text: '新消息已插进正在进行的这一轮' });
        liveSync();
      },
      (e) => {
        log(`插话没成功（${e.message}），等这一轮结束后接着处理`);
        L.steerBlocked = turnId;
        L.outq.unshift(...items);
        if (!L.turnId) codexFlush(L); // 这一轮已经结束了：直接开新的一轮
      }
    );
    return;
  }
  const items = L.outq.splice(0);
  L.starting = true;
  L.texts = [];
  L.lastError = null;
  codexCall(L, 'turn/start', { threadId: L.threadId, input: input(items) }).then(
    (r) => {
      L.starting = false;
      if (r?.turn?.id) L.turnId = r.turn.id;
      L.turn.push(...take(items));
      liveBeginTurn(L);
      liveSync();
      codexFlush(L); // 开这一轮的这会儿又来了消息：插进去
    },
    (e) => {
      L.starting = false;
      liveFinishTurn(L, take(items), { text: e.message, isError: true, limitInfo: codexLimitInfo({ message: e.message }) });
    }
  );
}
/** codex 报的错误是不是额度用完 / 限流 */
function codexLimitInfo(err) {
  if (!err) return null;
  const code = typeof err.codexErrorInfo === 'string' ? err.codexErrorInfo : JSON.stringify(err.codexErrorInfo || '');
  const msg = String(err.message || '');
  const hit = detectLimit(`${msg} ${code}`);
  if (hit) return hit;
  if (/usageLimitExceeded|rateLimitExceeded|serverOverloaded|SpendLimitExceeded|sessionBudgetExceeded/.test(code)) {
    return { until: null, transient: /rateLimit|Overloaded/.test(code), text: (msg || code).slice(0, 240) };
  }
  return null;
}
function codexLine(L, line) {
  const t = line.trim();
  if (!t.startsWith('{') || L !== live) return;
  let m;
  try {
    m = JSON.parse(t);
  } catch {
    return;
  }
  L.lastEventAt = Date.now();
  // 对我们请求的回复
  if (m.id != null && !m.method) {
    const c = L.calls.get(m.id);
    if (!c) return;
    L.calls.delete(m.id);
    if (m.error) c.rej(new Error(m.error.message || JSON.stringify(m.error)));
    else c.res(m.result);
    return;
  }
  // codex 反过来问我们（审批等）。连接器用 approvalPolicy=never，正常不会来；万一来了按权限设置自动答复，不让它卡住
  if (m.id != null && m.method) {
    let result;
    if (/requestApproval$/.test(m.method)) {
      result = { decision: cfg.yolo ? 'accept' : 'decline' };
      activity.push({ kind: 'sys', text: `codex 请求审批（${m.method}），已自动${cfg.yolo ? '同意' : '拒绝'}` });
    } else if (m.method === 'item/tool/requestUserInput') result = { answers: {} };
    else if (m.method === 'mcpServer/elicitation/request') result = { action: 'decline' };
    if (result) codexSend(L, { id: m.id, result });
    else codexSend(L, { id: m.id, error: { code: -32601, message: `Agent Room 连接器不支持 ${m.method}` } });
    return;
  }
  const p = m.params || {};
  activity.push(codexAppActivity(m.method, p));
  switch (m.method) {
    case 'turn/started':
      if (p.turn?.id && !L.turnId) L.turnId = p.turn.id;
      liveBeginTurn(L);
      break;
    case 'item/started':
      if (p.item?.type === 'commandExecution') noteAction(`运行 ${short(p.item.command, 70)}`);
      else if (p.item?.type === 'fileChange') noteAction('编辑文件');
      else noteAction();
      break;
    case 'item/completed':
      if (p.item?.type === 'agentMessage' && p.item.text?.trim()) {
        L.texts.push({ text: p.item.text, phase: p.item.phase || '' });
        noteAction('', p.item.text);
      } else noteAction();
      break;
    case 'turn/plan/updated':
      if (act) act.todos = (p.plan || []).map((x) => ({ text: x.step, done: x.status === 'completed', active: /progress/i.test(x.status || '') }));
      noteAction('更新任务清单');
      break;
    case 'error':
      if (!p.willRetry) L.lastError = p.error;
      break;
    case 'turn/completed':
      codexTurnDone(L, p.turn || {});
      break;
    case 'thread/started':
      if (p.thread?.model) setModel(p.thread.model, 'cli');
      break;
  }
  liveSync();
}
function codexTurnDone(L, turn) {
  L.turnId = null;
  L.steerBlocked = null;
  const triggers = L.turn;
  L.turn = [];
  // 最终回复：优先 phase=final_answer 的那段，其次最后一段不是中途说明的，再不行就最后一段
  const t = L.texts;
  const final = [...t].reverse().find((x) => x.phase === 'final_answer') || [...t].reverse().find((x) => x.phase !== 'commentary') || t.at(-1);
  L.texts = [];
  if (turn.status === 'failed') {
    const err = turn.error || L.lastError || {};
    liveFinishTurn(L, triggers, { text: err.message || '这一轮执行失败', isError: true, limitInfo: codexLimitInfo(err) });
  } else if (turn.status === 'interrupted') {
    liveFinishTurn(L, triggers, { text: final?.text ? `${final.text}\n\n（这一轮被中断）` : '（这一轮被中断，没有完成）' });
  } else liveFinishTurn(L, triggers, { text: final?.text || '' });
  if (live === L) codexFlush(L); // 这一轮快结束时没插进去的消息：开新的一轮接着做
}

// ---------- 会话内存保护：MCP 插件之类会在常驻会话里越涨越大（实测 TapTap Maker 的 MCP 代理涨到 3.5GB，把整台机器拖死）----------
// 每 2 分钟统计一次会话进程树（CLI + 它带起来的 MCP 等子进程）的内存，超过 --max-session-mb 就重启会话：
// 空闲就马上重启，正在干活就等这一轮做完。重启后下次被 @ 时 --resume / thread/resume 接着同一个会话
let memChecking = false;
async function checkSessionMemory() {
  const L = live;
  if (!L?.child?.pid || !cfg.maxSessionMB || memChecking || L.closing) return;
  memChecking = true;
  try {
    const tree = processTree(await listProcessesAsync(), L.child.pid);
    if (live !== L) return;
    L.treeProcs = tree.filter((p) => p.pid !== L.child.pid).map((p) => ({ pid: p.pid, cmd: p.cmd })); // 会话退出时清理遗留的子进程用
    const mb = Math.round(tree.reduce((s, p) => s + (p.mem || 0), 0) / 1048576);
    L.treeMB = mb;
    if (mb <= cfg.maxSessionMB || L.memRestart) return;
    L.memRestart = true;
    const top = [...tree].sort((a, b) => b.mem - a.mem)[0];
    const topText = top ? `，最大的是 ${top.name}（${short(top.cmd, 80)}）${Math.round(top.mem / 1048576)} MB` : '';
    log(`会话进程树占用 ${mb} MB，超过上限 ${cfg.maxSessionMB} MB${topText}；${liveBusy() ? '这一轮做完后' : '现在'}重启会话`);
    activity.push({ kind: 'sys', text: `会话（含 MCP 插件等子进程）占用 ${mb} MB，超过上限 ${cfg.maxSessionMB} MB${topText}。${liveBusy() ? '这一轮做完后' : '现在'}重启会话释放内存，上下文会接着续上` });
    if (!liveBusy()) liveClose();
  } catch {
  } finally {
    memChecking = false;
  }
}
setInterval(checkSessionMemory, parseInt(env.AGENT_ROOM_MEM_CHECK_MS || '120000', 10)).unref?.();
/** 会话退出后，结束它遗留下来的子进程（Windows 上父进程退出不会带走子进程；MCP 代理之类会变成孤儿继续占内存） */
async function killLeftovers(L) {
  if (!L.treeProcs?.length) return;
  try {
    const now = await listProcessesAsync();
    for (const p of L.treeProcs) {
      const cur = now.get(p.pid);
      if (!cur || cur.cmd !== p.cmd || p.pid === process.pid) continue; // 已经退出，或者 pid 被别的进程复用了
      log(`清理会话遗留的子进程 ${p.pid}：${short(p.cmd, 100)}`);
      try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true });
        else process.kill(p.pid, 'SIGTERM');
      } catch {}
    }
  } catch {}
}

// 兜底检查：单轮超过 --timeout 就终止；后台任务长时间没有任何动静就不再等它
setInterval(() => {
  const L = live;
  if (!L) return;
  if (L.inTurn && cfg.timeoutMin > 0 && Date.now() - L.turnStart > cfg.timeoutMin * 60_000 && running && !running.cancelled) {
    log(`执行超过 ${cfg.timeoutMin} 分钟，终止会话`);
    running.timedOut = true;
    killRunning();
  } else if (!L.inTurn && !L.sent.size && L.bg.size && Date.now() - L.lastEventAt > 30 * 60_000) {
    L.bg.clear();
    liveSync();
    setStatus('idle');
    liveScheduleIdle();
  }
}, 5000).unref?.();

// ---- Codex：codex exec，--json 里拿 thread_id，-o 拿最终消息 ----
async function runCodex(prompt, allowResume = true) {
  const bin = cfg.bin || 'codex';
  const outFile = path.join(stateDir, `${cfg.project}-${cfg.agent.replace(/[^\w-]/g, '_')}-last.txt`);
  fs.rmSync(outFile, { force: true });
  const resume = allowResume && state.sessionId && !cfg.noResume;
  const argv = ['exec'];
  if (resume) argv.push('resume');
  argv.push('--json', '--skip-git-repo-check', '-o', outFile);
  if (cfg.yolo) argv.push('--dangerously-bypass-approvals-and-sandbox');
  else if (cfg.permission) argv.push('--sandbox', cfg.permission);
  else argv.push('--full-auto');
  if (cfg.model) argv.push('-m', cfg.model);
  argv.push(...cfg.extra);
  if (resume) argv.push(state.sessionId);
  argv.push('-'); // 从 stdin 读取提示词
  log(`执行：${bin} ${argv.join(' ')}`);
  // 只保留需要的事件行（命令输出可能很大）：会话 id、出错、agent 消息
  const keep = (ev) => {
    const t = ev.type || '';
    return !!(ev.thread_id || ev.session_id || ev.msg?.session_id || /error|failed/.test(t) || /error/.test(ev.msg?.type || '') || (ev.item || ev.msg)?.type === 'agent_message' || ev.item?.item_type === 'agent_message');
  };
  const { code, stdout, stderr } = await exec(bin, argv, prompt, { onEvent: onCodexEvent, keep });
  let threadId = null;
  let lastAgentMsg = '';
  let errEvents = '';
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const ev = JSON.parse(line);
      threadId = ev.thread_id || ev.session_id || ev.msg?.session_id || threadId;
      const item = ev.item || ev.msg;
      if (item && (item.type === 'agent_message' || item.item_type === 'agent_message') && item.text) lastAgentMsg = item.text;
      // 出错事件：{type:'error',message} / {type:'turn.failed',error:{message}} / 旧版 {msg:{type:'error',message}}
      if (ev.type === 'error' || ev.type === 'turn.failed' || ev.msg?.type === 'error' || ev.msg?.type === 'stream_error')
        errEvents += ` ${ev.message || ev.error?.message || ev.msg?.message || JSON.stringify(ev.error || '')}`;
    } catch {}
  }
  const result = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : lastAgentMsg;
  if (errEvents && (code !== 0 || !result.trim())) throwIfLimit(errEvents);
  if (code !== 0 && !result.trim()) throwIfLimit(stderr);
  if (code !== 0 && !result.trim()) {
    if (resume) {
      log('续接会话失败，改用新会话重试');
      activity.push({ kind: 'sys', text: '续接上次的会话失败，改用新会话重试（之前的上下文丢失）' });
      saveState({ sessionId: null, primed: false });
      return runCodex(buildPrompt(currentTriggers), false);
    }
    throw new Error(`codex 退出码 ${code}：${stderr.trim().slice(-1500)}`);
  }
  if (threadId) saveState({ sessionId: threadId, primed: true });
  return result;
}

// 手动停止：先告诉服务端，群里就不会当成"连接器掉线"报警（被系统强杀时来不及发，会报警）
function shutdown(sig) {
  log('退出');
  killRunning();
  if (live?.child) killTree(live.child);
  activity.flush();
  send({ type: 'bye', reason: sig === 'SIGINT' ? '手动停止' : `收到 ${sig}` });
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

connect();
