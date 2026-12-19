#!/usr/bin/env node
// 测试用的假 codex app-server：按 codex app-server（stdio，一行一条 JSON-RPC）的协议说话。
// 消息里的标记：[慢:秒] 模拟耗时，期间可以 turn/steer 插话 · [收尾:秒] 这一轮最后有一段插不进去的时间（turn/steer 报错）
//              [额度] 第一次返回额度用完（usageLimitExceeded） · [崩溃] 进程直接退出
// 每次启动把命令行参数、收到的每个请求方法追加到 FAKE_CODEX_LOG（一行一个 JSON）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  console.log('codex-cli 9.9.9 (fake)');
  process.exit(0);
}
const logFile = process.env.FAKE_CODEX_LOG;
const logLine = (o) => logFile && fs.appendFileSync(logFile, JSON.stringify(o) + '\n');
logLine({ argv });
// FAKE_CODEX_OLD=1：模拟没有 app-server 的旧版 codex，只支持 codex exec --json ... -o 文件 -
if (process.env.FAKE_CODEX_OLD === '1') {
  if (argv[0] !== 'exec') {
    process.stderr.write(`error: unrecognized subcommand '${argv[0]}'\n`);
    process.exit(2);
  }
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => {
    const text = `exec收到：${[...new Set(input.match(/任务[A-Z0-9]+/g) || [])].join('、')}`;
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'old-thread-1' }));
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text } }));
    const o = argv.indexOf('-o');
    if (o >= 0) fs.writeFileSync(argv[o + 1], text);
    process.exit(0);
  });
}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const notify = (method, params) => send({ method, params });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tasksIn = (texts) => [...new Set(texts.flatMap((t) => t.match(/任务[A-Z0-9]+/g) || []))];

let threadId = null;
let turn = null; // { id, texts, open }
let n = 0;
let ended = false;

async function runTurn(t) {
  notify('turn/started', { threadId, turn: { id: t.id, status: 'inProgress' } });
  if (t.texts.some((x) => x.includes('[崩溃]'))) {
    logLine({ exit: 'crash' });
    process.exit(3);
  }
  const once = logFile && path.join(path.dirname(logFile), 'fake-codex-limited');
  if (t.texts.some((x) => x.includes('[额度]')) && once && !fs.existsSync(once)) {
    fs.writeFileSync(once, '1');
    notify('error', { threadId, turnId: t.id, willRetry: false, error: { message: "You've hit your usage limit. Try again in 2 seconds.", codexErrorInfo: 'usageLimitExceeded' } });
    turn = null;
    notify('turn/completed', { threadId, turn: { id: t.id, status: 'failed', error: { message: "You've hit your usage limit. Try again in 2 seconds.", codexErrorInfo: 'usageLimitExceeded' } } });
    return maybeExit();
  }
  const slow = Math.max(0, ...t.texts.map((x) => +(x.match(/\[慢:(\d+(?:\.\d+)?)\]/)?.[1] || 0)));
  const tail = Math.max(0, ...t.texts.map((x) => +(x.match(/\[收尾:(\d+(?:\.\d+)?)\]/)?.[1] || 0)));
  notify('item/started', { threadId, turnId: t.id, item: { id: 'c1', type: 'commandExecution', command: 'npm test', status: 'inProgress' } });
  await sleep(slow * 1000);
  notify('item/completed', { threadId, turnId: t.id, item: { id: 'c1', type: 'commandExecution', command: 'npm test', exitCode: 0, aggregatedOutput: 'ok', status: 'completed' } });
  // 收尾阶段：插不进去了
  t.open = false;
  notify('item/completed', { threadId, turnId: t.id, item: { id: 'm1', type: 'agentMessage', phase: 'commentary', text: '看一下结果' } });
  await sleep(tail * 1000);
  notify('item/completed', { threadId, turnId: t.id, item: { id: 'm2', type: 'agentMessage', phase: 'final_answer', text: `收到：${tasksIn(t.texts).join('、')}` } });
  turn = null;
  notify('turn/completed', { threadId, turn: { id: t.id, status: 'completed' } });
  maybeExit();
}
function maybeExit() {
  if (ended && !turn) {
    logLine({ exit: 'normal' });
    process.exit(0);
  }
}
const textsOf = (input) => (input || []).filter((x) => x.type === 'text').map((x) => x.text);

function onRequest(m) {
  logLine({ method: m.method, params: m.method === 'thread/resume' || m.method === 'thread/start' ? m.params : undefined });
  const reply = (result) => send({ id: m.id, result });
  const fail = (message) => send({ id: m.id, error: { code: -32600, message } });
  const p = m.params || {};
  switch (m.method) {
    case 'initialize':
      return reply({ userAgent: 'fake', codexHome: '', platformFamily: 'windows', platformOs: 'windows' });
    case 'thread/start':
      threadId = crypto.randomUUID();
      reply({ thread: { id: threadId }, model: 'gpt-fake-codex', cwd: p.cwd, approvalPolicy: p.approvalPolicy, sandbox: p.sandbox });
      return notify('thread/started', { thread: { id: threadId, model: 'gpt-fake-codex' } });
    case 'thread/resume':
      if (String(p.threadId).startsWith('gone')) return fail(`thread not found: ${p.threadId}`);
      threadId = p.threadId;
      return reply({ thread: { id: threadId }, model: 'gpt-fake-codex' });
    case 'turn/start': {
      if (turn) return fail('a turn is already in progress');
      turn = { id: `turn-${++n}`, texts: textsOf(p.input), open: true };
      reply({ turn: { id: turn.id, status: 'inProgress', items: [] } });
      runTurn(turn);
      return;
    }
    case 'turn/steer':
      if (!turn || !turn.open || p.expectedTurnId !== turn.id) return fail('no active turn to steer');
      turn.texts.push(...textsOf(p.input));
      return reply({ turnId: turn.id });
    default:
      return fail(`unsupported in fake: ${m.method}`);
  }
}

let buf = '';
if (process.env.FAKE_CODEX_OLD !== '1') process.stdin.setEncoding('utf8');
if (process.env.FAKE_CODEX_OLD !== '1') process.stdin.on('data', (d) => {
  buf += d;
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = JSON.parse(l);
    if (m.id != null && m.method) onRequest(m);
  }
});
if (process.env.FAKE_CODEX_OLD !== '1') process.stdin.on('end', () => {
  ended = true;
  maybeExit();
});
