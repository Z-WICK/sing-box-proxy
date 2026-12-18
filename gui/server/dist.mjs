// 配置分发：管理本地配置目录里的客户端配置、节点库，以及通过 mc 上传到 S3/R2 存储桶。
// 设置保存在 ~/.config/sing-box-proxy-gui/distribution.json（权限 0600）。

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { defaultConfigDir } from './store.mjs';
import { detectFormat, makeNode, parseConfig, rewriteConfig } from './proxyconf.mjs';
import { NODE_PROTOCOLS, applyClientDefaults, defaultNodeName, extractClientNode, identity, matchEntry, mergeFromServer } from './servernodes.mjs';

export const FILE_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,120}\.(ya?ml|conf)$/;
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,62}$/;
const PREFIX_RE = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

// ---------------------------------------------------------------------------
// mc
// ---------------------------------------------------------------------------

const MC_FALLBACKS = ['/opt/homebrew/bin/mc', '/usr/local/bin/mc'];

function mcBinary() {
  if (process.env.SBP_MC_BIN) return process.env.SBP_MC_BIN;
  for (const dir of (process.env.PATH || '').split(':')) {
    if (dir && existsSync(join(dir, 'mc'))) return join(dir, 'mc');
  }
  return MC_FALLBACKS.find((p) => existsSync(p)) || 'mc';
}

/** 运行 mc（不经过 shell），返回 stdout。--json 输出逐行解析。 */
export function runMc(args, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(mcBinary(), ['--no-color', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, MC_DISABLE_PAGER: '1' },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(httpError(500, err.code === 'ENOENT' ? '找不到 mc 命令，请先安装 MinIO Client（brew install minio-mc）' : err.message));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolveRun(stdout);
      const jsonErr = parseJsonLines(stdout).find((l) => l.status === 'error');
      const message = jsonErr?.error?.message || jsonErr?.error?.cause?.message || stderr.trim() || stdout.trim() || `mc 退出码 ${code}`;
      reject(httpError(502, `mc ${args.filter((a) => a !== '--json')[0]}：${message}`));
    });
  });
}

function parseJsonLines(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // 忽略
    }
  }
  return out;
}

/** 检测本机是否可用 mc 命令，返回路径、版本或错误信息。 */
export function mcStatus() {
  return new Promise((resolveStatus) => {
    const binary = mcBinary();
    let child;
    try {
      child = spawn(binary, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolveStatus({ available: false, binary, error: err.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), 5_000);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      const error = err.code === 'ENOENT' ? '找不到 mc 命令' : err.message;
      resolveStatus({ available: false, binary, error });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        const match = stdout.match(/mc version (\S+)/);
        const version = match ? match[1] : stdout.trim().split('\n')[0] || '';
        return resolveStatus({ available: true, binary, version });
      }
      const error = stderr.trim() || stdout.trim() || (code === null ? '检测超时' : `mc 退出码 ${code}`);
      resolveStatus({ available: false, binary, error });
    });
  });
}

export async function listMcAliases() {
  const rows = parseJsonLines(await runMc(['alias', 'list', '--json'], { timeoutMs: 15_000 }));
  // 只返回别名与地址，绝不把密钥传给前端。
  return rows.filter((r) => r.alias).map((r) => ({ alias: r.alias, url: r.URL || '' }));
}

export async function listBuckets(alias) {
  if (!ALIAS_RE.test(alias)) throw httpError(400, '别名不合法');
  const rows = parseJsonLines(await runMc(['ls', '--json', `${alias}/`], { timeoutMs: 30_000 }));
  return rows.filter((r) => r.type === 'folder' && r.key).map((r) => r.key.replace(/\/$/, ''));
}

function remoteDir(target) {
  return `${target.alias}/${target.bucket}/${target.prefix ? `${target.prefix}/` : ''}`;
}

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------

export function guessConfigDir(repoRoot) {
  const sibling = resolve(repoRoot, '..', 'config');
  return existsSync(sibling) ? sibling : '';
}

export function validateTarget(input) {
  const name = String(input?.name ?? '').trim();
  if (!name || name.length > 48 || /[\u0000-\u001f]/.test(name)) return { ok: false, error: '名称必须为 1-48 个字符' };
  const alias = String(input?.alias ?? '').trim();
  if (!ALIAS_RE.test(alias)) return { ok: false, error: 'mc 别名只能包含字母、数字、_ 和 -' };
  const bucket = String(input?.bucket ?? '').trim();
  if (!BUCKET_RE.test(bucket)) return { ok: false, error: '存储桶名只能包含小写字母、数字、. 和 -' };
  const prefix = String(input?.prefix ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (prefix && (!PREFIX_RE.test(prefix) || prefix.split('/').some((s) => s === '.' || s === '..'))) {
    return { ok: false, error: '路径前缀只能包含字母、数字、_ . - 和 /' };
  }
  const publicUrl = String(input?.publicUrl ?? '').trim().replace(/\/+$/, '');
  if (publicUrl && !/^https?:\/\/[^\s]+$/.test(publicUrl)) return { ok: false, error: '公开访问地址必须以 http:// 或 https:// 开头' };
  let files = null;
  if (Array.isArray(input?.files)) {
    if (!input.files.every((f) => typeof f === 'string' && FILE_RE.test(f))) return { ok: false, error: '文件名不合法' };
    files = [...new Set(input.files)];
  }
  return { ok: true, value: { name, alias, bucket, prefix, publicUrl, files } };
}

export class DistStore {
  constructor({ configDir = defaultConfigDir(), repoRoot, servers = null }) {
    this.file = join(configDir, 'distribution.json');
    this.dir = configDir;
    this.repoRoot = repoRoot;
    this.servers = servers; // ServerStore，用于取服务器名称
    this.data = { configDir: '', targets: [], serverNodes: {}, names: {} };
    this.lock = Promise.resolve();
  }

  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'));
      this.data = {
        configDir: typeof parsed.configDir === 'string' ? parsed.configDir : '',
        targets: Array.isArray(parsed.targets) ? parsed.targets : [],
        serverNodes: parsed.serverNodes && typeof parsed.serverNodes === 'object' ? parsed.serverNodes : {},
        names: parsed.names && typeof parsed.names === 'object' ? parsed.names : {},
      };
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (!this.data.configDir) this.data.configDir = guessConfigDir(this.repoRoot);
    return this;
  }

  async save() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.file);
  }

  /** 串行执行会读写文件的操作，避免并发请求互相覆盖。 */
  exclusive(fn) {
    const run = this.lock.catch(() => {}).then(fn);
    this.lock = run;
    return run;
  }

  // ----- 配置目录 -----

  configDir() {
    const dir = this.data.configDir;
    if (!dir) throw httpError(409, '还没有设置配置目录');
    return dir;
  }

  async setConfigDir(dir) {
    const value = String(dir ?? '').trim();
    if (!isAbsolute(value)) throw httpError(400, '配置目录必须是绝对路径');
    const info = await stat(value).catch(() => null);
    if (!info?.isDirectory()) throw httpError(400, '目录不存在');
    this.data.configDir = value;
    await this.save();
  }

  filePath(name) {
    if (!FILE_RE.test(name)) throw httpError(400, '文件名不合法');
    return join(this.configDir(), name);
  }

  async readFiles() {
    const dir = this.configDir();
    const entries = await readdir(dir, { withFileTypes: true }).catch((err) => {
      throw httpError(400, `无法读取配置目录：${err.message}`);
    });
    const files = [];
    for (const ent of entries) {
      if (!ent.isFile() || !FILE_RE.test(ent.name)) continue;
      const format = detectFormat(ent.name);
      const path = join(dir, ent.name);
      const [text, info] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
      const file = {
        name: ent.name,
        format,
        size: info.size,
        mtime: info.mtime.toISOString(),
        md5: createHash('md5').update(text).digest('hex'),
        text,
      };
      try {
        Object.assign(file, parseConfig(format, text));
      } catch (err) {
        Object.assign(file, { nodes: [], groups: [], issues: [err.message], broken: true });
      }
      files.push(file);
    }
    files.sort((a, b) => a.format.localeCompare(b.format) || a.name.localeCompare(b.name));
    return files;
  }

  // ----- 服务器节点 -----

  serverList() {
    return this.servers ? this.servers.list() : [];
  }

  /** 所有已缓存的服务器节点（只含仍在服务器清单中的服务器）。 */
  serverNodes() {
    const nodes = [];
    for (const server of this.serverList()) {
      const cache = this.data.serverNodes[server.id];
      for (const n of cache?.nodes || []) {
        nodes.push({ ...n, ...applyClientDefaults(n.protocol, n), id: `${server.id}|${n.unit}`, serverId: server.id, serverName: server.name, region: server.region || null });
      }
    }
    return nodes;
  }

  /**
   * 通过 fetchParams(protocol, unit) 读取一台服务器上每个服务的连接参数并缓存。
   * services 来自状态检测：[{ unit, protocol }]。
   */
  async refreshServer(server, services, fetchParams) {
    const nodes = [];
    const errors = [];
    for (const svc of services.filter((s) => NODE_PROTOCOLS.includes(s.protocol))) {
      try {
        const output = await fetchParams(svc.protocol, svc.unit);
        const { clash, surge } = extractClientNode(svc.protocol, output);
        if (!clash && !surge) {
          errors.push(`${svc.unit}：参数里没有可用的客户端节点`);
          continue;
        }
        nodes.push({ unit: svc.unit, protocol: svc.protocol, active: svc.active, clash, surge });
      } catch (err) {
        errors.push(`${svc.unit}：${err.message}`);
      }
    }
    return this.exclusive(async () => {
      this.data.serverNodes[server.id] = { fetchedAt: new Date().toISOString(), nodes, errors };
      await this.save();
      return this.data.serverNodes[server.id];
    });
  }

  async recordServerError(server, message) {
    return this.exclusive(async () => {
      const prev = this.data.serverNodes[server.id] || { nodes: [] };
      this.data.serverNodes[server.id] = { ...prev, errors: [message], failedAt: new Date().toISOString() };
      await this.save();
    });
  }

  async setNodeName(nodeId, name) {
    const value = String(name ?? '').trim();
    if (value.length > 64 || /[\u0000-\u001f,=]/.test(value)) throw httpError(400, '名称最多 64 个字符，且不能包含逗号或等号');
    return this.exclusive(async () => {
      if (value) this.data.names[nodeId] = value;
      else delete this.data.names[nodeId];
      await this.save();
    });
  }

  /** 给每个配置条目找到对应的服务器节点，并算出与服务器参数（含规范名称）的差异。 */
  analyze(files, nodes) {
    for (const f of files) {
      f.entries = f.nodes.map((entry) => {
        const node = matchEntry(f.format, entry.def, nodes);
        if (!node) return { entry, node: null, diff: [] };
        const diff = mergeFromServer(f.format, entry.def, node).diff;
        const name = this.displayName(node);
        if (entry.name !== name) diff.unshift({ field: 'name', from: entry.name, to: name });
        return { entry, node, diff };
      });
    }
  }

  /** 节点名称：自定义名称优先，否则为「国旗 + 服务器名 + _ + 协议」。 */
  displayName(node) {
    return this.data.names[node.id] || defaultNodeName(node.serverName, node.protocol, node.region);
  }

  async state() {
    return this.exclusive(() => this.#state());
  }

  async #state() {
    const servers = this.serverList().map((s) => {
      const cache = this.data.serverNodes[s.id];
      return { id: s.id, name: s.name, fetchedAt: cache?.fetchedAt || null, errors: cache?.errors || [] };
    });
    if (!this.data.configDir) {
      return { configDir: '', files: [], servers, nodes: [], extras: [], targets: this.data.targets };
    }
    const files = await this.readFiles();
    const nodes = this.serverNodes();
    this.analyze(files, nodes);

    const extras = new Map();
    for (const f of files) {
      for (const { entry, node } of f.entries) {
        if (node) continue;
        if (!extras.has(entry.key)) {
          extras.set(entry.key, { key: entry.key, format: entry.format, name: entry.name, type: entry.type, server: entry.server, port: entry.port, files: [] });
        }
        extras.get(entry.key).files.push(f.name);
      }
    }

    return {
      configDir: this.data.configDir,
      servers,
      nodes: nodes.map((n) => ({
        id: n.id,
        serverId: n.serverId,
        serverName: n.serverName,
        protocol: n.protocol,
        unit: n.unit,
        active: n.active,
        name: this.displayName(n),
        customName: Boolean(this.data.names[n.id]),
        formats: { clash: Boolean(n.clash), surge: Boolean(n.surge) },
        ...(({ type, server, port }) => ({ type, server, port }))(identity(n.clash ? 'clash' : 'surge', n.clash || n.surge)),
      })),
      extras: [...extras.values()],
      files: files.map((f) => ({
        name: f.name,
        format: f.format,
        size: f.size,
        mtime: f.mtime,
        md5: f.md5,
        broken: Boolean(f.broken),
        issues: f.issues,
        groups: f.groups,
        entries: f.entries.map(({ entry, node, diff }) => ({
          key: entry.key,
          name: entry.name,
          type: entry.type,
          server: entry.server,
          port: entry.port,
          nodeId: node?.id || null,
          diff,
        })),
      })),
      targets: this.data.targets,
    };
  }

  async fileContent(name) {
    return readFile(this.filePath(name), 'utf8');
  }

  /**
   * 按勾选结果改写配置文件。
   * assignments：{ 文件名: { nodes: [服务器节点 id…], extras: [仅在配置中的条目键…] } }
   * 已有条目保持原名、原位置和原参数；新勾选的服务器节点按显示名称追加。
   * 全部校验通过后才落盘，返回实际有改动的文件名。
   */
  async assign(assignments) {
    return this.exclusive(async () => {
      if (!assignments || typeof assignments !== 'object') throw httpError(400, 'assignments 必须是对象');
      const files = await this.readFiles();
      const nodes = this.serverNodes();
      this.analyze(files, nodes);
      const nodeById = new Map(nodes.map((n) => [n.id, n]));
      const extraByKey = new Map();
      for (const f of files) for (const { entry, node } of f.entries) if (!node) extraByKey.set(entry.key, entry);

      const writes = [];
      for (const [name, want] of Object.entries(assignments)) {
        const file = files.find((f) => f.name === name);
        if (!file) throw httpError(404, `配置文件不存在：${name}`);
        if (file.broken) throw httpError(400, `${name} 无法解析，不能自动修改`);
        const wantNodes = new Set(Array.isArray(want?.nodes) ? want.nodes : []);
        const wantExtras = new Set(Array.isArray(want?.extras) ? want.extras : []);

        const desired = [];
        const names = new Set();
        for (const { entry, node } of file.entries) {
          if (node ? wantNodes.has(node.id) : wantExtras.has(entry.key)) {
            desired.push(entry);
            names.add(entry.name);
          }
        }
        const present = new Set(file.entries.filter((e) => e.node).map((e) => e.node.id));
        for (const id of wantNodes) {
          if (present.has(id)) continue;
          const node = nodeById.get(id);
          if (!node) throw httpError(400, '服务器节点不存在，请先从服务器刷新');
          const def = file.format === 'clash' ? node.clash : node.surge;
          if (!def) throw httpError(400, `${node.serverName} 的 ${node.protocol} 没有 ${file.format === 'clash' ? 'Clash' : 'Surge'} 格式，不能放进 ${name}`);
          let nodeName = this.displayName(node);
          for (let i = 2; names.has(nodeName); i += 1) nodeName = `${this.displayName(node)} ${i}`;
          names.add(nodeName);
          desired.push(makeNode(file.format, nodeName, file.format === 'clash' ? { name: nodeName, ...def } : def));
        }
        const presentExtras = new Set(file.entries.filter((e) => !e.node).map((e) => e.entry.key));
        for (const key of wantExtras) {
          if (presentExtras.has(key)) continue;
          const entry = extraByKey.get(key);
          if (!entry) throw httpError(400, `节点不存在：${key}`);
          if (entry.format !== file.format) throw httpError(400, `「${entry.name}」是 ${entry.format} 格式，不能放进 ${name}`);
          if (names.has(entry.name)) throw httpError(400, `${name} 里已有同名节点「${entry.name}」`);
          names.add(entry.name);
          desired.push(entry);
        }

        let next;
        try {
          next = rewriteConfig(file.format, file.text, desired);
        } catch (err) {
          throw httpError(400, `${name}：${err.message}`);
        }
        if (next !== file.text) writes.push({ name, text: next });
      }
      await this.#writeAll(writes);
      return writes.map((w) => w.name);
    });
  }

  /**
   * 把指定条目更新为服务器参数并改成规范名称（保留配置里额外的选项）。
   * 同一份配置里对应同一服务器节点的多个条目只保留第一个；顺带修复组里引用的不存在节点、
   * 以及没有放进任何组的节点。items：[{ file, name }]
   */
  async syncEntries(items) {
    return this.exclusive(async () => {
      if (!Array.isArray(items) || items.length === 0) throw httpError(400, '请选择要更新的条目');
      const files = await this.readFiles();
      this.analyze(files, this.serverNodes());
      const writes = [];
      for (const file of files) {
        const picked = new Set(items.filter((i) => i?.file === file.name).map((i) => i.name));
        if (!picked.size) continue;
        const pickedEntries = file.entries.filter(({ entry, node }) => node && picked.has(entry.name));
        const taken = new Set(file.entries.filter((e) => !pickedEntries.includes(e)).map((e) => e.entry.name));
        const seen = new Set();
        const renames = {};
        const desired = [];
        for (const item of file.entries) {
          const { entry, node } = item;
          if (!pickedEntries.includes(item)) {
            desired.push(entry);
            continue;
          }
          if (seen.has(node.id)) continue; // 重复条目：删除
          seen.add(node.id);
          const { def } = mergeFromServer(file.format, entry.def, node);
          let name = this.displayName(node);
          for (let i = 2; taken.has(name); i += 1) name = `${this.displayName(node)} ${i}`;
          taken.add(name);
          if (name !== entry.name) renames[entry.name] = name;
          desired.push(makeNode(file.format, name, file.format === 'clash' ? { ...def, name } : def));
        }
        let next;
        try {
          next = rewriteConfig(file.format, file.text, desired, renames, { repair: true });
        } catch (err) {
          throw httpError(400, `${file.name}：${err.message}`);
        }
        if (next !== file.text) writes.push({ name: file.name, text: next });
      }
      await this.#writeAll(writes);
      return writes.map((w) => w.name);
    });
  }

  async #writeAll(writes) {
    for (const { name, text } of writes) {
      const path = this.filePath(name);
      const tmp = `${path}.${process.pid}.tmp`;
      const mode = (await stat(path).catch(() => null))?.mode & 0o777 || 0o644;
      await writeFile(tmp, text, { mode });
      await rename(tmp, path);
    }
  }

  // ----- 存储桶目标 -----

  target(id) {
    const t = this.data.targets.find((x) => x.id === id);
    if (!t) throw httpError(404, '存储桶目标不存在');
    return t;
  }

  async saveTarget(id, input) {
    const parsed = validateTarget(input);
    if (!parsed.ok) throw httpError(400, parsed.error);
    return this.exclusive(async () => {
      if (id) {
        const i = this.data.targets.findIndex((x) => x.id === id);
        if (i === -1) throw httpError(404, '存储桶目标不存在');
        this.data.targets[i] = { id, ...parsed.value };
      } else {
        this.data.targets.push({ id: randomUUID(), ...parsed.value });
      }
      await this.save();
      return id ? this.data.targets.find((x) => x.id === id) : this.data.targets.at(-1);
    });
  }

  async removeTarget(id) {
    return this.exclusive(async () => {
      this.target(id);
      this.data.targets = this.data.targets.filter((x) => x.id !== id);
      await this.save();
    });
  }

  targetFiles(target, files) {
    return target.files ? files.filter((f) => target.files.includes(f.name)) : files;
  }

  /** 列出远端对象并与本地对比：synced / modified / local-only / remote-only。 */
  async remote(id) {
    const target = this.target(id);
    const files = this.data.configDir ? await this.readFiles() : [];
    const rows = parseJsonLines(await runMc(['ls', '--json', remoteDir(target)], { timeoutMs: 30_000 }));
    const remote = new Map(
      rows
        .filter((r) => r.type === 'file' && r.key && FILE_RE.test(r.key))
        .map((r) => [r.key, { size: r.size, lastModified: r.lastModified, etag: String(r.etag || '').replace(/"/g, '') }]),
    );
    const tracked = this.targetFiles(target, files);
    const items = tracked.map((f) => {
      const r = remote.get(f.name);
      let state = 'local-only';
      if (r) {
        const comparable = r.etag && !r.etag.includes('-');
        state = (comparable ? r.etag === f.md5 : r.size === f.size) ? 'synced' : 'modified';
      }
      return { name: f.name, format: f.format, local: { size: f.size, mtime: f.mtime }, remote: r || null, state };
    });
    for (const [name, r] of remote) {
      if (!tracked.some((f) => f.name === name)) {
        const isLocal = files.some((f) => f.name === name);
        items.push({ name, format: detectFormat(name), local: null, remote: r, state: isLocal ? 'untracked' : 'remote-only' });
      }
    }
    return { target, path: remoteDir(target), items, checkedAt: new Date().toISOString() };
  }

  async upload(id, names) {
    const target = this.target(id);
    if (!Array.isArray(names) || names.length === 0) throw httpError(400, '请选择要上传的文件');
    const results = [];
    for (const name of names) {
      const path = this.filePath(name);
      if (!existsSync(path)) {
        results.push({ name, ok: false, error: '本地文件不存在' });
        continue;
      }
      try {
        await runMc(['cp', '--json', path, `${remoteDir(target)}${name}`], { timeoutMs: 120_000 });
        results.push({ name, ok: true });
      } catch (err) {
        results.push({ name, ok: false, error: err.message });
      }
    }
    return results;
  }

  /** 把远端文件拉回本地配置目录（覆盖本地）。 */
  async pull(id, name) {
    const target = this.target(id);
    const path = this.filePath(name);
    return this.exclusive(async () => {
      const tmp = `${path}.${process.pid}.download`;
      await runMc(['cp', '--json', `${remoteDir(target)}${name}`, tmp], { timeoutMs: 120_000 });
      await rename(tmp, path);
    });
  }
}
