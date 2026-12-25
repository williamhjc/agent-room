// 简单的文件持久化：projects.json + 每个项目一个 messages/<id>.jsonl
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const AGENT_TYPES = ['claude', 'codex'];
const NAME_RE = /^[\p{L}\p{N}_-]{1,32}$/u;

export function newId(len = 10) {
  return crypto.randomBytes(16).toString('base64url').slice(0, len);
}

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.msgDir = path.join(dataDir, 'messages');
    fs.mkdirSync(this.msgDir, { recursive: true });
    this.projectsFile = path.join(dataDir, 'projects.json');
    this.projects = new Map();
    this.messages = new Map(); // projectId -> array（内存缓存）
    if (fs.existsSync(this.projectsFile)) {
      const list = JSON.parse(fs.readFileSync(this.projectsFile, 'utf8'));
      for (const p of list) this.projects.set(p.id, p);
    }
  }

  saveProjects() {
    const tmp = this.projectsFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify([...this.projects.values()], null, 2));
    fs.renameSync(tmp, this.projectsFile);
  }

  listProjects() {
    return [...this.projects.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  getProject(id) {
    return this.projects.get(id) || null;
  }

  validateAgents(agents) {
    if (!Array.isArray(agents) || agents.length === 0) throw new Error('至少需要定义一个 agent');
    const seen = new Set();
    return agents.map((a) => {
      const name = String(a.name || '').trim();
      if (!NAME_RE.test(name)) throw new Error(`agent 名称不合法：「${name}」（1-32 位字母/数字/中文/_/-，不能有空格）`);
      const key = name.toLowerCase();
      if (key === 'all' || key === 'user' || key === 'system') throw new Error(`agent 名称「${name}」是保留字`);
      if (seen.has(key)) throw new Error(`agent 名称重复：${name}`);
      seen.add(key);
      const type = AGENT_TYPES.includes(a.type) ? a.type : 'claude';
      return {
        name,
        type,
        role: String(a.role || '').trim().slice(0, 4000),
        token: a.token || newId(24),
      };
    });
  }

  createProject({ name, description, workdir, agents, ackTimeoutSec, barkUrl, barkSound }) {
    name = String(name || '').trim();
    if (!name) throw new Error('项目名称不能为空');
    const project = {
      id: newId(8),
      name: name.slice(0, 80),
      description: String(description || '').trim().slice(0, 4000),
      workdir: String(workdir || '').trim(),
      ackTimeoutSec: clampInt(ackTimeoutSec, 5, 3600, 60),
      paused: false,
      barkUrl: normBarkUrl(barkUrl),
      barkSound: normSound(barkSound),
      agents: this.validateAgents(agents),
      createdAt: Date.now(),
    };
    this.projects.set(project.id, project);
    this.saveProjects();
    return project;
  }

  updateProject(id, patch) {
    const p = this.getProject(id);
    if (!p) throw new Error('项目不存在');
    if (patch.name !== undefined) p.name = String(patch.name).trim().slice(0, 80) || p.name;
    if (patch.description !== undefined) p.description = String(patch.description).slice(0, 4000);
    if (patch.workdir !== undefined) p.workdir = String(patch.workdir).trim();
    if (patch.ackTimeoutSec !== undefined) p.ackTimeoutSec = clampInt(patch.ackTimeoutSec, 5, 3600, p.ackTimeoutSec ?? 60);
    if (patch.paused !== undefined) p.paused = !!patch.paused;
    if (patch.barkUrl !== undefined) p.barkUrl = normBarkUrl(patch.barkUrl);
    if (patch.barkSound !== undefined) p.barkSound = normSound(patch.barkSound);
    if (patch.agents !== undefined) {
      // 保留已有 agent 的 token
      const old = new Map(p.agents.map((a) => [a.name.toLowerCase(), a.token]));
      p.agents = this.validateAgents(
        patch.agents.map((a) => ({ ...a, token: old.get(String(a.name || '').trim().toLowerCase()) }))
      );
    }
    this.saveProjects();
    return p;
  }

  // ---------- 删除项目：先放进回收站（DATA_DIR/trash/<项目id>-<时间>/），30 天内可以恢复 ----------
  trashDir() {
    return path.join(this.dataDir, 'trash');
  }

  deleteProject(id) {
    const p = this.projects.get(id);
    if (!p) return;
    const dir = path.join(this.trashDir(), `${id}-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ ...p, deletedAt: Date.now(), messageCount: this.getMessages(id).length }, null, 2));
    moveSync(this.msgFile(id), path.join(dir, 'messages.jsonl'));
    moveSync(this.uploadDir(id), path.join(dir, 'uploads'));
    this.projects.delete(id);
    this.messages.delete(id);
    this.saveProjects();
    this.purgeTrash();
  }

  /** 回收站里的项目（新的在前） */
  listTrash() {
    let dirs = [];
    try {
      dirs = fs.readdirSync(this.trashDir());
    } catch {
      return [];
    }
    const out = [];
    for (const d of dirs) {
      try {
        const p = JSON.parse(fs.readFileSync(path.join(this.trashDir(), d, 'project.json'), 'utf8'));
        out.push({ trashId: d, id: p.id, name: p.name, agents: p.agents.map((a) => a.name), deletedAt: p.deletedAt, messageCount: p.messageCount || 0 });
      } catch {}
    }
    return out.sort((a, b) => b.deletedAt - a.deletedAt);
  }

  restoreProject(trashId) {
    if (!/^[\w-]+$/.test(String(trashId))) throw new Error('回收站里没有这个项目');
    const dir = path.join(this.trashDir(), trashId);
    let p;
    try {
      p = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
    } catch {
      throw new Error('回收站里没有这个项目');
    }
    if (this.projects.has(p.id)) throw new Error(`项目「${p.name}」已经存在，不能重复恢复`);
    delete p.deletedAt;
    delete p.messageCount;
    moveSync(path.join(dir, 'messages.jsonl'), this.msgFile(p.id));
    moveSync(path.join(dir, 'uploads'), this.uploadDir(p.id));
    this.projects.set(p.id, p);
    this.messages.delete(p.id);
    this.saveProjects();
    fs.rmSync(dir, { recursive: true, force: true });
    return p;
  }

  /**
   * 清理历史：附件（截图、补丁、安装包……）只留 uploadKeepMs 内的，聊天记录只留 messageKeepMs 内的（每个项目至少留最近 minKeep 条）。
   * agent 的上下文在各自 CLI 的会话记录里，群聊历史和附件主要是给人回看的，留太久只会占满磁盘。
   * 过期附件在消息里标成 expired（网页显示"已过期清理"），不留打不开的链接。0 表示不清理。返回 { files, bytes, messages }
   */
  pruneHistory({ uploadKeepMs = 0, messageKeepMs = 0, minKeep = 50 } = {}) {
    const now = Date.now();
    const stat = { files: 0, bytes: 0, messages: 0 };
    for (const id of this.projects.keys()) {
      const gone = new Set();
      if (uploadKeepMs > 0) {
        let names = [];
        try {
          names = fs.readdirSync(this.uploadDir(id));
        } catch {}
        for (const n of names) {
          const f = path.join(this.uploadDir(id), n);
          try {
            const st = fs.statSync(f);
            if (!st.isFile() || now - st.mtimeMs < uploadKeepMs) continue;
            fs.rmSync(f, { force: true });
            gone.add(`/files/${id}/${n}`);
            stat.files++;
            stat.bytes += st.size;
          } catch {}
        }
      }
      const arr = this.getMessages(id);
      const cut = messageKeepMs > 0 ? arr.findIndex((m, i) => now - m.ts < messageKeepMs || arr.length - i <= minKeep) : 0;
      const keep = cut > 0 ? arr.slice(cut) : arr;
      let changed = keep.length !== arr.length;
      stat.messages += arr.length - keep.length;
      for (const m of keep) {
        if (!m.attachments?.length) continue;
        for (const a of m.attachments) {
          if (!a.expired && (gone.has(a.url) || (uploadKeepMs > 0 && !fs.existsSync(path.join(this.uploadDir(id), path.basename(a.url)))))) {
            a.expired = true;
            changed = true;
          }
        }
      }
      if (!changed) continue;
      this.messages.set(id, keep);
      const f = this.msgFile(id);
      fs.writeFileSync(f + '.tmp', keep.map((m) => JSON.stringify(m)).join('\n') + (keep.length ? '\n' : ''));
      fs.renameSync(f + '.tmp', f);
    }
    this.purgeTrash();
    return stat;
  }

  /** 回收站只留 30 天 */
  purgeTrash(keepMs = 30 * 86400_000) {
    for (const t of this.listTrash()) {
      if (Date.now() - t.deletedAt > keepMs) fs.rmSync(path.join(this.trashDir(), t.trashId), { recursive: true, force: true });
    }
  }

  uploadDir(id) {
    return path.join(this.dataDir, 'uploads', id);
  }

  msgFile(id) {
    return path.join(this.msgDir, `${id}.jsonl`);
  }

  getMessages(id) {
    if (!this.messages.has(id)) {
      const f = this.msgFile(id);
      const arr = fs.existsSync(f)
        ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
        : [];
      this.messages.set(id, arr);
    }
    return this.messages.get(id);
  }

  /** 修改一条已有消息（撤回用）：内存里改，再整体重写该项目的消息文件 */
  updateMessage(projectId, id, patch) {
    const arr = this.getMessages(projectId);
    const i = arr.findIndex((m) => m.id === id);
    if (i < 0) return null;
    arr[i] = { ...arr[i], ...patch };
    const f = this.msgFile(projectId);
    fs.writeFileSync(f + '.tmp', arr.map((m) => JSON.stringify(m)).join('\n') + '\n');
    fs.renameSync(f + '.tmp', f);
    return arr[i];
  }

  addMessage(projectId, msg) {
    this.getMessages(projectId).push(msg);
    fs.appendFileSync(this.msgFile(projectId), JSON.stringify(msg) + '\n');
    return msg;
  }
}

/** Bark 推送地址：https://api.day.app/<key>（粘贴了带示例内容的完整链接也只取 key 部分） */
export function normBarkUrl(v) {
  v = String(v || '').trim();
  if (!v) return '';
  let u;
  try {
    u = new URL(v);
  } catch {
    throw new Error('Bark 推送地址格式不对，应类似 https://api.day.app/你的key');
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Bark 推送地址必须是 http(s) 链接');
  const segs = u.pathname.split('/').filter(Boolean);
  if (u.hostname === 'api.day.app') {
    if (!segs.length) throw new Error('Bark 推送地址缺少 key');
    return `${u.origin}/${segs[0]}`;
  }
  return `${u.origin}/${segs.join('/')}`.replace(/\/$/, '');
}
function normSound(v) {
  return String(v || 'birdsong').trim().replace(/[^\w.-]/g, '').slice(0, 40) || 'birdsong';
}

/** 移动文件 / 目录（不存在就跳过）；跨盘或被占用时退回到复制再删除 */
function moveSync(from, to) {
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch {
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

function clampInt(v, min, max, def) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/** 从文本中解析 @提及，返回命中的 agent 名称（规范大小写），@all 展开为全部 */
export function parseMentions(text, agents) {
  const out = new Set();
  const lower = String(text || '').toLowerCase();
  // 名称按长度降序，优先匹配最长的名字；中文名后面可以直接接文字
  const cands = [
    ...agents.map((a) => ({ key: a.name.toLowerCase(), names: [a.name] })),
    { key: 'all', names: agents.map((a) => a.name) },
    { key: '所有人', names: agents.map((a) => a.name) },
  ].sort((a, b) => b.key.length - a.key.length);
  for (let i = lower.indexOf('@'); i !== -1; i = lower.indexOf('@', i + 1)) {
    const rest = lower.slice(i + 1);
    for (const c of cands) {
      if (!rest.startsWith(c.key)) continue;
      const next = rest[c.key.length];
      const lastIsAscii = /[a-z0-9_-]/.test(c.key[c.key.length - 1]);
      if (lastIsAscii && next && /[a-z0-9_-]/.test(next)) continue; // @bob 不应匹配 @bobby
      c.names.forEach((n) => out.add(n));
      break;
    }
  }
  return [...out];
}
