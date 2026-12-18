// 从服务器「查看参数」输出中提取客户端节点，并与配置文件里的条目做匹配、比对。
// 一个服务器节点 = 一台服务器上的一个服务（AnyTLS / SOCKS5 / Snell / VLESS Reality），
// 同时带有 Clash(Stash) YAML 定义和 Surge 代理行（协议支持时）。

import { parse } from 'yaml';
import { parseParams } from '../src/params.js';
import { splitSurgeList } from './proxyconf.mjs';

export const NODE_PROTOCOLS = ['anytls', 'socks5', 'snell', 'vless_reality'];

const PROTOCOL_SHORT = { anytls: 'AnyTLS', socks5: 'SOCKS5', snell: 'Snell', vless_reality: 'VLESS' };

export function regionFlag(code) {
  const c = String(code || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) return '';
  return String.fromCodePoint(...[...c].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
}

const SURGE_LINE_RE = /^\s*([^=#;\s/][^=]*?)\s*=\s*(\S.*?)\s*$/;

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

/** 从参数输出提取 { clash, surge }。clash 为不含 name 的 YAML 对象，surge 为代理行等号右侧。 */
export function extractClientNode(protocol, output) {
  const parsed = parseParams(output);
  let clash = null;
  let surge = null;
  for (const section of parsed.sections) {
    for (const item of section.items) {
      if (!clash && item.multiline && item.key === '节点配置') {
        try {
          const value = parse(item.value);
          const first = Array.isArray(value) ? value[0] : value;
          if (first && typeof first === 'object') {
            const { name: _name, ...rest } = first;
            clash = rest;
          }
        } catch {
          // 忽略无法解析的块
        }
      }
      if (!surge && /^Surge/i.test(section.title) && !item.multiline && (item.key === '代理参数' || item.key === null)) {
        const m = item.value.match(SURGE_LINE_RE);
        if (m && splitSurgeList(m[2]).length >= 3) surge = splitSurgeList(m[2]).join(', ');
      }
    }
  }
  // SOCKS5 的参数里没有 Surge 行，按 Surge 语法补出来。
  if (!surge && clash?.type === 'socks5') {
    const auth = clash.username ? `, ${clash.username}, ${clash.password ?? ''}` : '';
    surge = `socks5, ${clash.server}, ${clash.port}${auth}${clash.udp ? ', udp-relay=true' : ''}`;
  }
  return applyClientDefaults(protocol, { clash, surge });
}

/** 客户端固定选项：AnyTLS 服务端多为自签证书，客户端一律跳过证书验证，不管参数里写的是什么。 */
export function applyClientDefaults(protocol, { clash, surge }) {
  if (protocol === 'anytls' || clash?.type === 'anytls') {
    if (clash) clash = { ...clash, 'skip-cert-verify': true };
    if (surge) {
      const parts = splitSurgeList(surge).filter((p) => !/^skip-cert-verify\s*=/.test(p));
      surge = [...parts, 'skip-cert-verify=true'].join(', ');
    }
  }
  return { clash, surge };
}

/** 默认节点名：国旗 + 服务器名 + _ + 协议，例如 🇯🇵tokyo_AnyTLS。 */
export function defaultNodeName(serverName, protocol, region) {
  return `${regionFlag(region)}${serverName}_${PROTOCOL_SHORT[protocol] || protocol}`;
}

// ---------------------------------------------------------------------------
// 身份与匹配
// ---------------------------------------------------------------------------

function surgeParts(def) {
  const parts = splitSurgeList(def);
  const positional = [];
  const kv = [];
  parts.forEach((p, i) => {
    const m = p.match(/^([\w-]+)\s*=\s*(.*)$/);
    if (i >= 3 && m) kv.push([m[1], m[2]]);
    else positional.push(p);
  });
  return { positional, kv };
}

/** 条目身份：类型、地址、端口、凭据（password / psk / uuid）。 */
export function identity(format, def) {
  if (format === 'clash') {
    return {
      type: String(def.type ?? '').toLowerCase(),
      server: String(def.server ?? ''),
      port: String(def.port ?? ''),
      secret: String(def.password ?? def.psk ?? def.uuid ?? ''),
    };
  }
  const { positional, kv } = surgeParts(def);
  const get = (k) => kv.find(([key]) => key === k)?.[1];
  return {
    type: String(positional[0] ?? '').toLowerCase(),
    server: String(positional[1] ?? ''),
    port: String(positional[2] ?? ''),
    secret: String(get('password') ?? get('psk') ?? positional[4] ?? ''),
  };
}

function nodeIdentity(node) {
  if (node.clash) return identity('clash', node.clash);
  if (node.surge) return identity('surge', node.surge);
  return null;
}

/**
 * 找出与配置条目对应的服务器节点，依次尝试：
 * 1. 协议 + 端口 + 凭据一致（多个候选时优先地址也一致的）；
 * 2. 协议 + 凭据一致且唯一（服务端改过端口）；
 * 3. 协议 + 地址一致且唯一（服务端换过密码）。
 * 后两种说明条目已过期，差异里会列出端口或凭据的变化。
 */
export function matchEntry(format, def, nodes) {
  const id = identity(format, def);
  const typed = nodes.filter((n) => nodeIdentity(n)?.type === id.type);
  const exact = typed.filter((n) => {
    const nid = nodeIdentity(n);
    if (nid.port !== id.port) return false;
    return nid.secret ? nid.secret === id.secret : nid.server === id.server;
  });
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return exact.find((n) => nodeIdentity(n).server === id.server) || exact[0];
  if (id.secret) {
    const bySecret = typed.filter((n) => nodeIdentity(n).secret === id.secret);
    if (bySecret.length === 1) return bySecret[0];
  }
  if (id.server) {
    const byServer = typed.filter((n) => nodeIdentity(n).server === id.server);
    if (byServer.length === 1) return byServer[0];
  }
  return null;
}

/**
 * 客户端偏好：服务器参数不覆盖这些已有设置。
 * - skip-cert-verify 不从 true 改成 false（服务器常用自签证书，改了会连不上）；
 * - 条目里已写明的 sni 保留（VLESS Reality 除外，它的 servername 必须和服务端一致）。
 */
function keepClientValue(key, current, incoming, type) {
  if (key === 'skip-cert-verify') return isTrue(current) && !isTrue(incoming);
  if (key === 'sni') return type !== 'vless' && current !== undefined && current !== null && current !== '';
  return false;
}

function isTrue(v) {
  return v === true || v === 'true' || v === 1 || v === '1';
}

/** 以服务器参数为准合并：服务器提供的字段覆盖，配置里额外的选项保留。返回 { def, diff }。 */
export function mergeFromServer(format, entryDef, node) {
  if (format === 'clash') {
    if (!node.clash) return { def: entryDef, diff: [] };
    const merged = { ...entryDef };
    const diff = [];
    for (const [k, v] of Object.entries(node.clash)) {
      if (keepClientValue(k, entryDef[k], v, String(node.clash.type))) continue;
      if (stableStringify(entryDef[k]) !== stableStringify(v)) {
        diff.push({ field: k, from: entryDef[k] === undefined ? null : entryDef[k], to: v });
        merged[k] = v;
      }
    }
    return { def: merged, diff };
  }
  if (!node.surge) return { def: entryDef, diff: [] };
  const cur = surgeParts(entryDef);
  const srv = surgeParts(node.surge);
  const diff = [];
  const labels = ['类型', 'server', 'port', 'username', 'password'];
  const positional = srv.positional.map((v, i) => {
    if (cur.positional[i] !== v) diff.push({ field: labels[i] || `#${i}`, from: cur.positional[i] ?? null, to: v });
    return v;
  });
  const type = String(srv.positional[0] || '').toLowerCase();
  const kv = cur.kv.map(([k, v]) => {
    const s = srv.kv.find(([key]) => key === k);
    if (s && keepClientValue(k, v, s[1], type)) return [k, v];
    if (s && s[1] !== v) {
      diff.push({ field: k, from: v, to: s[1] });
      return [k, s[1]];
    }
    return [k, v];
  });
  for (const [k, v] of srv.kv) {
    if (!cur.kv.some(([key]) => key === k)) {
      diff.push({ field: k, from: null, to: v });
      kv.push([k, v]);
    }
  }
  return { def: [...positional, ...kv.map(([k, v]) => `${k}=${v}`)].join(', '), diff };
}
