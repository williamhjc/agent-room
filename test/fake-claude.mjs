#!/usr/bin/env node
// 测试用的假 claude：按 claude -p --input-format stream-json --output-format stream-json --replay-user-messages 的协议说话。
// 消息里的标记：[慢:秒] 模拟耗时（期间新来的消息会插进同一轮）· [后台:秒] 起一个后台任务，先结束一轮、做完再出一轮
//              [崩溃] 进程直接退出 · [额度] 返回额度用完的错误 · [子agent:N] 同时派 N 个子 agent（会跑 --settings 里的 hook）
//              [找人:名字] 后台任务时的阶段性输出里 @ 这个人 · [不用回] 这一轮输出为空 · [静默] 后台任务那一轮输出为空
// 每次启动把命令行参数追加到 FAKE_CLAUDE_LOG（一行一个 JSON），退出时也记一行
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  console.log('9.9.9 (Claude Code fake)');
  process.exit(0);
}
const logFile = process.env.FAKE_CLAUDE_LOG;
const logLine = (o) => logFile && fs.appendFileSync(logFile, JSON.stringify(o) + '\n');
logLine({ argv });
const ri = argv.indexOf('--resume');
const sessionId = ri >= 0 ? argv[ri + 1] : crypto.randomUUID();
const out = (o) => process.stdout.write(JSON.stringify({ session_id: sessionId, ...o }) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const contentOf = (m) => (typeof m.message?.content === 'string' ? m.message.content : '');
const tasksIn = (texts) => [...new Set(texts.flatMap((t) => t.match(/任务[A-Z0-9]+/g) || []))];

out({ type: 'system', subtype: 'init', model: 'claude-fake-opus', agents: ['worker'] });
// FAKE_CLAUDE_MCP_MB：模拟一个越吃越多内存的 MCP 子进程（父进程退出后它不会自己退出）
if (process.env.FAKE_CLAUDE_MCP_MB) {
  const mb = +process.env.FAKE_CLAUDE_MCP_MB;
  const mcp = spawn(process.execPath, ['-e', `globalThis.b = Buffer.alloc(${mb} * 1048576, 1); setInterval(() => {}, 1000)`], { stdio: 'ignore', detached: process.platform !== 'win32' });
  mcp.unref();
  logLine({ mcpPid: mcp.pid });
}
// --settings 里配置的 PreToolUse hook（连接器用它限制同时跑的子 agent 数）
const si = argv.indexOf('--settings');
const settings = si >= 0 ? JSON.parse(fs.readFileSync(argv[si + 1], 'utf8')) : {};
function runHook(input) {
  const h = settings.hooks?.PreToolUse?.find((x) => new RegExp(`^(${x.matcher})$`).test(input.tool_name))?.hooks?.[0];
  if (!h) return { status: 0, stderr: '' };
  const r = spawnSync(h.command, { shell: true, input: JSON.stringify(input), encoding: 'utf8' });
  return { status: r.status, stderr: r.stderr || '' };
}
const running = [];
const queue = [];
let busy = false;
let bg = 0;
let ended = false;

function replay(m) {
  out({ type: 'user', isReplay: true, uuid: m.uuid, parent_tool_use_id: null, message: m.message });
}
async function turn() {
  if (busy || !queue.length) return;
  busy = true;
  const batch = queue.splice(0);
  batch.forEach(replay);
  const texts = batch.map(contentOf);
  out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: '开始干活' }] } });
  if (texts.some((t) => t.includes('[崩溃]'))) {
    logLine({ exit: 'crash' });
    process.exit(3);
  }
  if (texts.some((t) => t.includes('[额度]'))) {
    out({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your usage limit. Try again in 2 seconds." });
    busy = false;
    return setImmediate(turn);
  }
  const slow = Math.max(0, ...texts.map((t) => +(t.match(/\[慢:(\d+(?:\.\d+)?)\]/)?.[1] || 0)));
  out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm test' } }] } });
  await sleep(slow * 1000);
  out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } });
  // 执行期间新来的消息：在这一步结束后插进来，和手上的一起做
  const injected = queue.splice(0);
  injected.forEach(replay);
  texts.push(...injected.map(contentOf));
  // [子agent:N] 同时派 N 个子 agent：像真 CLI 一样先跑 --settings 里的 PreToolUse hook，exit 2 就是被拒绝
  const nAgents = Math.max(0, ...texts.map((t) => +(t.match(/\[子agent:(\d+)\]/)?.[1] || 0)));
  if (nAgents) {
    let ok = 0;
    const reasons = [];
    for (let i = 0; i < nAgents; i++) {
      const id = `toolu_${crypto.randomUUID().slice(0, 8)}`;
      const r = runHook({ tool_name: 'Agent', tool_use_id: id, tool_input: { subagent_type: 'worker' } });
      if (r.status === 2) reasons.push(r.stderr.trim());
      else {
        ok++;
        out({ type: 'system', subtype: 'task_started', task_id: `t_${id}`, tool_use_id: id, task_type: 'local_agent', subagent_type: 'worker' });
        running.push(id);
      }
    }
    await sleep(1000);
    for (const id of running.splice(0)) out({ type: 'system', subtype: 'task_notification', task_id: `t_${id}`, tool_use_id: id, status: 'completed' });
    out({ type: 'result', subtype: 'success', is_error: false, result: `子agent：成功 ${ok}，拒绝 ${reasons.length}${reasons[0] ? `（${reasons[0]}）` : ''}` });
    busy = false;
    if (queue.length) setImmediate(turn);
    else maybeExit();
    return;
  }
  const bgSec = Math.max(0, ...texts.map((t) => +(t.match(/\[后台:(\d+(?:\.\d+)?)\]/)?.[1] || 0)));
  const done = tasksIn(texts).join('、');
  // [找人:名字] 阶段性输出里 @ 某人
  const who = texts.map((t) => t.match(/\[找人:([^\]]+)\]/)?.[1]).find(Boolean);
  if (bgSec) {
    bg++;
    out({ type: 'system', subtype: 'task_started', task_id: 'bg1', is_backgrounded: true, subagent_type: 'worker' });
    out({ type: 'assistant', parent_tool_use_id: 'tu2', message: { role: 'assistant', content: [{ type: 'text', text: '子 agent 在跑' }] } });
    setTimeout(() => {
      out({ type: 'system', subtype: 'task_notification', task_id: 'bg1', status: 'completed' });
      bg--;
      out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: `后台完成：${done}` }] } });
      out({ type: 'result', subtype: 'success', is_error: false, result: `后台完成：${done}` });
      maybeExit();
    }, bgSec * 1000);
    // [静默] 后台跑着的这一轮什么都不说（等做完再回复）
    const quiet = texts.some((t) => t.includes('[静默]'));
    out({ type: 'result', subtype: 'success', is_error: false, result: quiet ? '' : `后台跑着：${done}${who ? `，@${who} 你先把测试环境准备好` : ''}` });
  } else out({ type: 'result', subtype: 'success', is_error: false, result: texts.some((t) => t.includes('[不用回]')) ? '' : `收到：${done}` });
  busy = false;
  if (queue.length) setImmediate(turn);
  else maybeExit();
}
function maybeExit() {
  if (ended && !busy && !queue.length && !bg) {
    logLine({ exit: 'normal' });
    process.exit(0);
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const l of lines) {
    if (!l.trim()) continue;
    queue.push(JSON.parse(l));
    setImmediate(turn);
  }
});
process.stdin.on('end', () => {
  ended = true;
  maybeExit();
});
