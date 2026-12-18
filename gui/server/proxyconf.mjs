// 解析与改写客户端配置文件：Clash/Mihomo YAML（proxies + proxy-groups）与 Surge conf（[Proxy] + [Proxy Group]）。
// 改写时尽量保持原文件的格式和注释：YAML 用 yaml 库的 Document API，Surge 按行处理。

import { createHash } from 'node:crypto';
import { YAMLSeq, isMap, isScalar, isSeq, parse, parseDocument, stringify } from 'yaml';

export const FORMATS = ['clash', 'surge'];

export function detectFormat(fileName) {
  if (/\.ya?ml$/i.test(fileName)) return 'clash';
  if (/\.conf$/i.test(fileName)) return 'surge';
  return null;
}

function hash(text) {
  return createHash('sha1').update(text).digest('hex').slice(0, 10);
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Surge 代理行右侧：统一逗号两侧空白，便于比较。 */
function normalizeSurgeDef(def) {
  return splitSurgeList(def).join(', ');
}

/** 按逗号拆分 Surge 列表，忽略双引号内的逗号。 */
export function splitSurgeList(text) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (const ch of String(text)) {
    if (ch === '"') quoted = !quoted;
    if (ch === ',' && !quoted) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim() || out.length) out.push(cur.trim());
  return out.filter((s) => s !== '');
}

/** 节点的唯一键：格式 + 名称 + 定义内容摘要。同名但内容不同的节点是两个键。 */
export function nodeKey(format, name, def) {
  const body = format === 'clash' ? stableStringify(def) : normalizeSurgeDef(def);
  return `${format}:${hash(`${name}\n${body}`)}`;
}

export function makeNode(format, name, def) {
  const node = { key: nodeKey(format, name, def), format, name, def };
  if (format === 'clash') {
    node.type = String(def.type ?? '');
    node.server = String(def.server ?? '');
    node.port = def.port ?? '';
  } else {
    const parts = splitSurgeList(def);
    node.type = parts[0] || '';
    node.server = parts[1] || '';
    node.port = parts[2] || '';
  }
  return node;
}

/** 节点定义的文本形式，供界面编辑：Clash 为 YAML 映射，Surge 为整行。 */
export function nodeText(node) {
  if (node.format === 'clash') return stringify({ name: node.name, ...omitName(node.def) }).trimEnd();
  return `${node.name} = ${node.def}`;
}

function omitName(def) {
  const { name: _name, ...rest } = def;
  return rest;
}

const SURGE_LINE_RE = /^\s*([^=#;\s/][^=]*?)\s*=\s*(\S.*?)\s*$/;
const SPECIAL_POLICIES = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'REJECT-TINYGIF', 'REJECT-NO-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL']);

/** 解析用户粘贴的节点文本，可一次粘贴多个。 */
export function parseNodeText(format, text) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new Error('节点内容为空');
  if (format === 'surge') {
    const nodes = [];
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.startsWith('//') || t.startsWith(';') || /^\[.*\]$/.test(t)) continue;
      const m = t.match(SURGE_LINE_RE);
      if (!m || splitSurgeList(m[2]).length < 3) throw new Error(`无法识别的 Surge 代理行：${t.slice(0, 80)}`);
      nodes.push(makeNode('surge', m[1], normalizeSurgeDef(m[2])));
    }
    if (!nodes.length) throw new Error('没有找到代理行');
    return nodes;
  }
  if (format === 'clash') {
    let value;
    try {
      value = parse(raw);
    } catch (err) {
      throw new Error(`YAML 解析失败：${err.message.split('\n')[0]}`);
    }
    if (value && !Array.isArray(value) && Array.isArray(value.proxies)) value = value.proxies;
    const items = Array.isArray(value) ? value : [value];
    const nodes = items.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('每个节点必须是 YAML 映射');
      const name = String(item.name ?? '').trim();
      if (!name) throw new Error('节点缺少 name');
      if (!item.type || !item.server) throw new Error(`节点「${name}」缺少 type 或 server`);
      return makeNode('clash', name, { ...item, name });
    });
    if (!nodes.length) throw new Error('没有找到节点');
    return nodes;
  }
  throw new Error('未知格式');
}

/** 自动判断粘贴内容是 Surge 行还是 YAML。 */
export function guessFormat(text) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !/^\[.*\]$/.test(l));
  if (lines.length && lines.every((l) => SURGE_LINE_RE.test(l) && !/^-\s/.test(l) && !/^\w[\w-]*:\s/.test(l))) return 'surge';
  return 'clash';
}

// ---------------------------------------------------------------------------
// Clash YAML
// ---------------------------------------------------------------------------

function scalarValue(item) {
  return isScalar(item) ? String(item.value) : String(item);
}

function clashParts(doc) {
  const proxies = doc.get('proxies', true);
  const groups = doc.get('proxy-groups', true);
  return { proxies: isSeq(proxies) ? proxies : null, groups: isSeq(groups) ? groups : null };
}

function parseClashDoc(text) {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error(`YAML 解析失败：${doc.errors[0].message.split('\n')[0]}`);
  return doc;
}

export function parseClash(text) {
  const doc = parseClashDoc(text);
  const { proxies, groups } = clashParts(doc);
  const nodes = [];
  const issues = [];
  const names = new Set();
  for (const item of proxies?.items || []) {
    const def = item.toJSON();
    if (!def || typeof def !== 'object' || def.name == null) {
      issues.push('proxies 中有缺少 name 的条目');
      continue;
    }
    const name = String(def.name);
    if (names.has(name)) issues.push(`节点名重复：${name}`);
    names.add(name);
    nodes.push(makeNode('clash', name, { ...def, name }));
  }
  const groupList = [];
  const groupNames = new Set((groups?.items || []).map((g) => (isMap(g) ? String(g.get('name')) : '')));
  for (const g of groups?.items || []) {
    if (!isMap(g)) continue;
    const name = String(g.get('name'));
    const list = g.get('proxies', true);
    const members = isSeq(list) ? list.items.map(scalarValue) : [];
    for (const m of members) {
      if (!names.has(m) && !groupNames.has(m) && !SPECIAL_POLICIES.has(m)) issues.push(`组「${name}」引用了不存在的节点「${m}」`);
    }
    groupList.push({ name, type: String(g.get('type') ?? ''), members });
  }
  return { nodes, groups: groupList, issues };
}

function groupIsDynamic(g) {
  return Boolean(g.get('use') || g.get('include-all') || g.get('include-all-proxies') || g.get('filter'));
}

/**
 * 按目标节点列表改写 Clash 配置。
 * desired：最终应包含的节点（node 对象），按顺序；已有的保持原位置，新增的追加在末尾。
 * renames：{ 旧名: 新名 }，用于编辑节点时同步组内引用。
 */
export function rewriteClash(text, desired, renames = {}, { repair = false } = {}) {
  const doc = parseClashDoc(text);
  let { proxies, groups } = clashParts(doc);
  if (!proxies) {
    proxies = new YAMLSeq();
    doc.set('proxies', proxies);
  }
  const desiredByName = new Map(desired.map((n) => [n.name, n]));
  const existingNames = proxies.items.map((item) => String(isMap(item) ? item.get('name') : ''));

  // 1. 先处理组：新增节点加入「已含本文件节点」的组（没有则加入第一个组），被移除的节点从所有组删掉。
  const finalNames = desired.map((n) => n.name);
  let addedNames = finalNames.filter((n) => !existingNames.includes(n) && !Object.values(renames).includes(n));
  const removedNames = existingNames.filter((n) => !desiredByName.has(n) && !(n in renames));
  const oldSet = new Set(existingNames);

  if (groups) {
    const mapGroups = groups.items.filter(isMap);
    const finalSet = new Set(finalNames);
    const groupNameSet = new Set(mapGroups.map((g) => String(g.get('name'))));
    if (repair) {
      // 修复：不在任何组里的节点补进组（组里引用的不存在节点在下面删掉）。
      const referenced = new Set();
      for (const g of mapGroups) {
        const list = g.get('proxies', true);
        if (isSeq(list)) for (const it of list.items) referenced.add(renames[scalarValue(it)] ?? scalarValue(it));
      }
      addedNames = [...new Set([...addedNames, ...finalNames.filter((n) => !referenced.has(n))])];
    }
    const targets = mapGroups.filter((g) => {
      const list = g.get('proxies', true);
      return isSeq(list) && list.items.some((it) => oldSet.has(scalarValue(it)));
    });
    const addTo = targets.length ? targets : mapGroups.slice(0, 1);
    for (const g of mapGroups) {
      let list = g.get('proxies', true);
      if (isSeq(list)) {
        for (const it of list.items) {
          const v = scalarValue(it);
          if (v in renames) {
            if (isScalar(it)) it.value = renames[v];
          }
        }
        list.items = list.items.filter((it) => !removedNames.includes(scalarValue(it)));
        if (repair) {
          list.items = list.items.filter((it) => {
            const v = scalarValue(it);
            return finalSet.has(v) || groupNameSet.has(v) || SPECIAL_POLICIES.has(v);
          });
        }
      }
      if (addTo.includes(g) && addedNames.length) {
        if (!isSeq(list)) {
          list = new YAMLSeq();
          g.set('proxies', list);
        }
        // 插在最后一个节点名之后（DIRECT 等特殊策略保持在末尾）。
        let at = -1;
        list.items.forEach((it, i) => {
          if (desiredByName.has(scalarValue(it)) || oldSet.has(scalarValue(it))) at = i;
        });
        const insertAt = at === -1 ? list.items.length : at + 1;
        list.items.splice(insertAt, 0, ...addedNames.map((n) => doc.createNode(n)));
      }
      const after = g.get('proxies', true);
      if ((!isSeq(after) || after.items.length === 0) && !groupIsDynamic(g)) {
        throw new Error(`代理组「${g.get('name')}」会变成空组，Clash 将无法加载。至少保留一个节点。`);
      }
    }
  }

  // 2. 再改 proxies：更新原地条目、删除、追加。
  const kept = [];
  for (const item of proxies.items) {
    const name = String(isMap(item) ? item.get('name') : '');
    const target = desiredByName.get(renames[name] ?? name);
    if (!target) continue;
    const current = item.toJSON();
    if (stableStringify(current) !== stableStringify(target.def)) {
      // 逐个字段原地更新，未改动的字段保留原有引号和注释。
      for (const k of Object.keys(current)) if (!(k in target.def)) item.delete(k);
      for (const [k, v] of Object.entries(target.def)) {
        if (stableStringify(current[k]) === stableStringify(v)) continue;
        const old = item.get(k, true);
        if (isScalar(old) && (v === null || typeof v !== 'object')) old.value = v;
        else item.set(k, doc.createNode(v));
      }
    }
    kept.push(item);
    desiredByName.delete(target.name);
  }
  for (const node of desired) {
    if (desiredByName.has(node.name)) kept.push(doc.createNode(node.def));
  }
  proxies.items = kept;
  return doc.toString();
}

// ---------------------------------------------------------------------------
// Surge conf
// ---------------------------------------------------------------------------

function surgeSections(lines) {
  const sections = {};
  let current = null;
  lines.forEach((line, i) => {
    const m = line.trim().match(/^\[(.+)\]$/);
    if (m) {
      if (current) current.end = i;
      current = { name: m[1], start: i, end: lines.length };
      sections[m[1]] = current;
    }
  });
  return sections;
}

function isCommentLine(line) {
  const t = line.trim();
  return !t || t.startsWith('#') || t.startsWith('//') || t.startsWith(';');
}

function parseSurgeGroupLine(line) {
  const m = line.match(SURGE_LINE_RE);
  if (!m) return null;
  const parts = splitSurgeList(m[2]);
  const type = parts[0];
  const policies = [];
  const options = [];
  for (const p of parts.slice(1)) {
    if (/^[\w-]+\s*=/.test(p)) options.push(p);
    else policies.push(p);
  }
  return { name: m[1], type, policies, options };
}

function formatSurgeGroup(g) {
  return `${g.name} = ${[g.type, ...g.policies, ...g.options].join(', ')}`;
}

function surgeGroupIsDynamic(g) {
  return g.options.some((o) => /^(policy-path|include-other-group|external-policy)\s*=/.test(o) || /^include-all-proxies\s*=\s*(1|true)$/.test(o));
}

export function parseSurge(text) {
  const lines = text.split(/\r?\n/);
  const sec = surgeSections(lines);
  const nodes = [];
  const issues = [];
  const names = new Set();
  if (!sec.Proxy) issues.push('没有 [Proxy] 段');
  if (sec.Proxy) {
    for (let i = sec.Proxy.start + 1; i < sec.Proxy.end; i += 1) {
      if (isCommentLine(lines[i])) continue;
      const m = lines[i].match(SURGE_LINE_RE);
      if (!m) continue;
      if (names.has(m[1])) issues.push(`节点名重复：${m[1]}`);
      names.add(m[1]);
      nodes.push(makeNode('surge', m[1], normalizeSurgeDef(m[2])));
    }
  }
  const groups = [];
  if (sec['Proxy Group']) {
    for (let i = sec['Proxy Group'].start + 1; i < sec['Proxy Group'].end; i += 1) {
      if (isCommentLine(lines[i])) continue;
      const g = parseSurgeGroupLine(lines[i]);
      if (g) groups.push({ name: g.name, type: g.type, members: g.policies });
    }
  }
  const groupNames = new Set(groups.map((g) => g.name));
  for (const g of groups) {
    for (const m of g.members) {
      if (!names.has(m) && !groupNames.has(m) && !SPECIAL_POLICIES.has(m)) issues.push(`组「${g.name}」引用了不存在的节点「${m}」`);
    }
  }
  return { nodes, groups, issues };
}

export function rewriteSurge(text, desired, renames = {}, { repair = false } = {}) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let sec = surgeSections(lines);
  if (!sec.Proxy) {
    const at = sec['Proxy Group'] ? sec['Proxy Group'].start : lines.length;
    lines.splice(at, 0, '[Proxy]', '');
    sec = surgeSections(lines);
  }
  const desiredByName = new Map(desired.map((n) => [n.name, n]));
  const existing = [];
  for (let i = sec.Proxy.start + 1; i < sec.Proxy.end; i += 1) {
    if (isCommentLine(lines[i])) continue;
    const m = lines[i].match(SURGE_LINE_RE);
    if (m) existing.push({ index: i, name: m[1], def: normalizeSurgeDef(m[2]) });
  }
  const oldSet = new Set(existing.map((e) => e.name));
  const renamedTo = new Set(Object.values(renames));
  const newProxyNames = desired.map((n) => n.name).filter((n) => !oldSet.has(n) && !renamedTo.has(n));
  let addedNames = [...newProxyNames];
  const removedNames = new Set(existing.map((e) => e.name).filter((n) => !desiredByName.has(n) && !(n in renames)));

  // 组
  if (sec['Proxy Group']) {
    const groupLines = [];
    for (let i = sec['Proxy Group'].start + 1; i < sec['Proxy Group'].end; i += 1) {
      if (isCommentLine(lines[i])) continue;
      const g = parseSurgeGroupLine(lines[i]);
      if (g) groupLines.push({ i, g });
    }
    const targets = groupLines.filter(({ g }) => g.policies.some((p) => oldSet.has(p)));
    const addTo = targets.length ? targets : groupLines.slice(0, 1);
    const finalSet = new Set(desired.map((n) => n.name));
    const groupNameSet = new Set(groupLines.map(({ g }) => g.name));
    if (repair) {
      const referenced = new Set(groupLines.flatMap(({ g }) => g.policies.map((p) => renames[p] ?? p)));
      addedNames = [...new Set([...addedNames, ...desired.map((n) => n.name).filter((n) => !referenced.has(n))])];
    }
    for (const entry of groupLines) {
      const { g } = entry;
      const before = formatSurgeGroup(g);
      g.policies = g.policies.map((p) => renames[p] ?? p).filter((p) => !removedNames.has(p));
      if (repair) g.policies = g.policies.filter((p) => finalSet.has(p) || groupNameSet.has(p) || SPECIAL_POLICIES.has(p));
      if (addTo.includes(entry) && addedNames.length) {
        let at = -1;
        g.policies.forEach((p, i) => {
          if (desiredByName.has(p) || oldSet.has(p)) at = i;
        });
        g.policies.splice(at === -1 ? g.policies.length : at + 1, 0, ...addedNames);
      }
      if (g.policies.length === 0 && !surgeGroupIsDynamic(g)) {
        throw new Error(`策略组「${g.name}」会变成空组，Surge 将无法加载。至少保留一个节点。`);
      }
      const after = formatSurgeGroup(g);
      if (after !== before) lines[entry.i] = after;
    }
  }

  // [Ponte] 等其它段里对改名节点的引用：只处理改名，不处理删除。
  if (Object.keys(renames).length && sec.Ponte) {
    for (let i = sec.Ponte.start + 1; i < sec.Ponte.end; i += 1) {
      for (const [from, to] of Object.entries(renames)) {
        lines[i] = lines[i].split(from).join(to);
      }
    }
  }

  // 代理行：原位更新、删除，新增的追加在最后一条代理行之后。
  const lastIndex = existing.length ? existing[existing.length - 1].index : sec.Proxy.start;
  const appended = desired.filter((n) => newProxyNames.includes(n.name)).map((n) => `${n.name} = ${n.def}`);
  const out = [];
  lines.forEach((line, i) => {
    const e = existing.find((x) => x.index === i);
    if (e) {
      const target = desiredByName.get(renames[e.name] ?? e.name);
      if (target) {
        out.push(target.def === e.def && target.name === e.name ? line : `${target.name} = ${target.def}`);
      }
    } else {
      out.push(line);
    }
    if (i === lastIndex) out.push(...appended);
  });
  return out.join(eol);
}

export function parseConfig(format, text) {
  return format === 'clash' ? parseClash(text) : parseSurge(text);
}

export function rewriteConfig(format, text, desired, renames, opts) {
  return format === 'clash' ? rewriteClash(text, desired, renames, opts) : rewriteSurge(text, desired, renames, opts);
}

