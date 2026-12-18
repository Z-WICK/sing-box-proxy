import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DistStore, mcStatus, validateTarget } from '../server/dist.mjs';
import { guessFormat, parseClash, parseNodeText, parseSurge, rewriteClash, rewriteSurge } from '../server/proxyconf.mjs';
import { extractClientNode, matchEntry, mergeFromServer } from '../server/servernodes.mjs';

const CLASH = `mixed-port: 7890
proxies:
  - name: "A"
    type: anytls
    server: 1.1.1.1
    port: 443
    password: "secret-a"

proxy-groups:
  - name: PROXY
    type: select
    proxies:
      - "A"
      - DIRECT

rules:
  - MATCH,PROXY
`;

const SURGE = `[General]
loglevel = notify

[Proxy]
# 自建
A = snell, 1.1.1.1, 100, psk=aaa, version=5

[Proxy Group]
Final = smart, A, policy-regex-filter=x, hidden=0, include-all-proxies=0

[Rule]
FINAL,Final
`;

const nodeB = parseNodeText('clash', '- name: B\n  type: anytls\n  server: 2.2.2.2\n  port: 443\n  password: b')[0];

test('parseClash 读取节点和组，并标出组里引用的缺失节点', () => {
  const r = parseClash(CLASH.replace('- DIRECT', '- Ghost'));
  assert.deepEqual(r.nodes.map((n) => n.name), ['A']);
  assert.equal(r.nodes[0].server, '1.1.1.1');
  assert.match(r.issues[0], /Ghost/);
});

test('rewriteClash 新增节点进入已有组并排在 DIRECT 之前，保留其它内容', () => {
  const a = parseClash(CLASH).nodes[0];
  const out = rewriteClash(CLASH, [a, nodeB]);
  const r = parseClash(out);
  assert.deepEqual(r.nodes.map((n) => n.name), ['A', 'B']);
  assert.deepEqual(r.groups[0].members, ['A', 'B', 'DIRECT']);
  assert.match(out, /password: "secret-a"/);
  assert.match(out, /rules:\n {2}- MATCH,PROXY/);
});

test('rewriteClash 移除节点时同步删组引用，组变空时报错', () => {
  const a = parseClash(CLASH).nodes[0];
  const withB = rewriteClash(CLASH, [a, nodeB]);
  const onlyB = parseClash(rewriteClash(withB, [nodeB]));
  assert.deepEqual(onlyB.groups[0].members, ['B', 'DIRECT']);
  const noDirect = CLASH.replace('      - DIRECT\n', '');
  assert.throws(() => rewriteClash(noDirect, []), /空组/);
});

test('rewriteClash 改名会更新组引用且保留未改字段的引号', () => {
  const a = parseClash(CLASH).nodes[0];
  const renamed = parseNodeText('clash', 'name: A2\ntype: anytls\nserver: 1.1.1.1\nport: 8443\npassword: secret-a')[0];
  const out = rewriteClash(CLASH, [renamed], { A: 'A2' });
  assert.match(out, /- name: "A2"/);
  assert.match(out, /port: 8443/);
  assert.match(out, /password: "secret-a"/);
  assert.deepEqual(parseClash(out).groups[0].members, ['A2', 'DIRECT']);
  assert.ok(a);
});

test('parseSurge / rewriteSurge 增删节点并维护策略组', () => {
  const a = parseSurge(SURGE).nodes[0];
  assert.equal(a.type, 'snell');
  const b = parseNodeText('surge', 'B = snell, 2.2.2.2, 200, psk=bbb, version=5')[0];
  const out = rewriteSurge(SURGE, [a, b]);
  assert.match(out, /^A = snell.*\nB = snell, 2\.2\.2\.2/m);
  assert.match(out, /^Final = smart, A, B, policy-regex-filter=x/m);
  assert.match(out, /# 自建/);
  const onlyB = rewriteSurge(out, [b]);
  assert.doesNotMatch(onlyB, /^A = /m);
  assert.match(onlyB, /^Final = smart, B, policy-regex-filter/m);
  assert.throws(() => rewriteSurge(SURGE, []), /空组/);
});

test('guessFormat 区分 Surge 行和 YAML', () => {
  assert.equal(guessFormat('A = snell, 1.1.1.1, 1, psk=x'), 'surge');
  assert.equal(guessFormat('- name: A\n  type: ss'), 'clash');
  assert.equal(guessFormat('name: A\ntype: ss'), 'clash');
});

test('validateTarget 拒绝不安全的别名、桶名和前缀', () => {
  assert.equal(validateTarget({ name: 'x', alias: 'r2', bucket: 'config', prefix: '/sub/' }).value.prefix, 'sub');
  assert.equal(validateTarget({ name: 'x', alias: '-r2', bucket: 'config' }).ok, false);
  assert.equal(validateTarget({ name: 'x', alias: 'r2', bucket: 'Config' }).ok, false);
  assert.equal(validateTarget({ name: 'x', alias: 'r2', bucket: 'config', prefix: 'a/../b' }).ok, false);
  assert.equal(validateTarget({ name: 'x', alias: 'r2', bucket: 'config', files: ['../x.yaml'] }).ok, false);
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'sbp-dist-'));
  const cfg = join(root, 'cfg');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(cfg);
  await writeFile(join(cfg, 'one.yaml'), CLASH);
  await writeFile(join(cfg, 'two.yaml'), CLASH.replace('secret-a', 'other'));
  await writeFile(join(cfg, 'main.conf'), SURGE);
  // 假 mc：记录参数，ls 返回 one.yaml（同内容）和 extra.yaml。
  const log = join(root, 'mc.log');
  const md5 = createHash('md5').update(CLASH).digest('hex');
  const mc = join(root, 'mc');
  await writeFile(
    mc,
    `#!/bin/sh
echo "$@" >> "${log}"
case "$2" in
  ls) echo '{"status":"success","type":"file","key":"one.yaml","size":${Buffer.byteLength(CLASH)},"etag":"${md5}","lastModified":"2026-01-01T00:00:00Z"}'
      echo '{"status":"success","type":"file","key":"extra.yaml","size":3,"etag":"x","lastModified":"2026-01-01T00:00:00Z"}' ;;
  cp) echo '{"status":"success"}' ;;
esac
`,
  );
  await chmod(mc, 0o755);
  process.env.SBP_MC_BIN = mc;
  const store = await new DistStore({ configDir: join(root, 'home'), repoRoot: root }).load();
  await store.setConfigDir(cfg);
  return { root, cfg, store, log };
}

const SERVERS = [{ id: 's1', name: 'alpha', region: 'US' }];
const NODES = {
  s1: {
    fetchedAt: '2026-01-01T00:00:00Z',
    errors: [],
    nodes: [
      { unit: 'a.service', protocol: 'anytls', active: 'active', clash: { type: 'anytls', server: '1.1.1.1', port: 443, password: 'secret-a', sni: 'x.com' }, surge: 'anytls, 1.1.1.1, 443, password=secret-a, sni=x.com' },
      { unit: 'snell.service', protocol: 'snell', active: 'active', clash: { type: 'snell', server: '9.9.9.9', port: 100, psk: 'aaa', version: 6 }, surge: 'snell, 9.9.9.9, 100, psk=aaa, version=6, reuse=true' },
      { unit: 'b.service', protocol: 'anytls', active: 'active', clash: { type: 'anytls', server: '2.2.2.2', port: 443, password: 'b' }, surge: 'anytls, 2.2.2.2, 443, password=b' },
    ],
  },
};

async function setupWithServers() {
  const ctx = await setup();
  ctx.store.servers = { list: () => SERVERS };
  ctx.store.data.serverNodes = structuredClone(NODES);
  return ctx;
}

test('extractClientNode 从参数输出取出 YAML 节点和 Surge 行，SOCKS5 自动补 Surge 行', () => {
  const anytls = `AnyTLS 导入参数：\n  服务器      : 1.1.1.1\n\nSurge:\n  代理参数    : X = anytls, 1.1.1.1, 443, password=p\n\nStash:\n  节点配置    :\n  \`\`\`yaml\n  - name: "X"\n    type: anytls\n    server: "1.1.1.1"\n    port: 443\n    password: "p"\n  \`\`\`\n`;
  const a = extractClientNode('anytls', anytls);
  // AnyTLS 一律跳过证书验证
  assert.deepEqual(a.clash, { type: 'anytls', server: '1.1.1.1', port: 443, password: 'p', 'skip-cert-verify': true });
  assert.equal(a.surge, 'anytls, 1.1.1.1, 443, password=p, skip-cert-verify=true');
  const off = extractClientNode('anytls', anytls.replace('password=p', 'password=p, skip-cert-verify=false').replace('password: "p"', 'password: "p"\n    skip-cert-verify: false'));
  assert.equal(off.clash['skip-cert-verify'], true);
  assert.equal(off.surge, 'anytls, 1.1.1.1, 443, password=p, skip-cert-verify=true');
  const socks = `SOCKS5 参数：\n  服务器      : 3.3.3.3\n\nStash:\n  节点配置    :\n  \`\`\`yaml\n  - name: "S"\n    type: socks5\n    server: "3.3.3.3"\n    port: 1080\n    username: "u"\n    password: "pw"\n    udp: true\n  \`\`\`\n`;
  assert.equal(extractClientNode('socks5', socks).surge, 'socks5, 3.3.3.3, 1080, u, pw, udp-relay=true');
});

test('matchEntry 按协议+端口+凭据匹配，地址不同也能对上；mergeFromServer 保留额外选项', () => {
  const nodes = NODES.s1.nodes;
  const surgeEntry = 'snell, 8.8.8.8, 100, psk=aaa, version=5, ip-version=prefer-v6';
  assert.equal(matchEntry('surge', surgeEntry, nodes).unit, 'snell.service');
  assert.equal(matchEntry('surge', 'snell, 7.7.7.7, 100, psk=zzz', nodes), null);
  assert.equal(matchEntry('surge', 'snell, 9.9.9.9, 100, psk=zzz', nodes).unit, 'snell.service'); // 同地址同协议：密码已轮换
  const { def, diff } = mergeFromServer('surge', surgeEntry, nodes[1]);
  assert.equal(def, 'snell, 9.9.9.9, 100, psk=aaa, version=6, ip-version=prefer-v6, reuse=true');
  assert.deepEqual(diff.map((d) => d.field), ['server', 'version', 'reuse']);
  // 客户端偏好：不把 skip-cert-verify 从 true 改成 false，保留已写明的 sni
  const pref = mergeFromServer('clash', { name: 'A', type: 'anytls', server: '1.1.1.1', port: 443, password: 'secret-a', sni: 'www.bing.com', 'skip-cert-verify': true }, { clash: { ...nodes[0].clash, 'skip-cert-verify': false } });
  assert.deepEqual(pref.diff, []);
  // 改过端口：按协议+凭据对上
  assert.equal(matchEntry('surge', 'snell, 9.9.9.9, 999, psk=aaa', nodes).unit, 'snell.service');
  const clash = mergeFromServer('clash', { name: 'A', type: 'anytls', server: '1.1.1.1', port: 443, password: 'secret-a', 'block-quic': false }, nodes[0]);
  assert.deepEqual(clash.def, { name: 'A', type: 'anytls', server: '1.1.1.1', port: 443, password: 'secret-a', 'block-quic': false, sni: 'x.com' });
  assert.deepEqual(clash.diff.map((d) => d.field), ['sni']);
});

test('DistStore 把配置条目对应到服务器节点，未匹配的列为仅在配置中', async () => {
  const { store } = await setupWithServers();
  const state = await store.state();
  const one = state.files.find((f) => f.name === 'one.yaml');
  assert.equal(one.entries[0].nodeId, 's1|a.service');
  assert.deepEqual(one.entries[0].diff.map((d) => d.field), ['name', 'sni', 'skip-cert-verify']); // AnyTLS 补上跳过证书验证
  // two.yaml：同地址同协议但密码不同 → 视为同一节点（密码已轮换），差异里列出 password
  const two = state.files.find((f) => f.name === 'two.yaml');
  assert.equal(two.entries[0].nodeId, 's1|a.service');
  assert.ok(two.entries[0].diff.some((d) => d.field === 'password'));
  assert.deepEqual(state.extras, []);
  // 规范名称：国旗 + 服务器名 + _ + 协议
  assert.equal(state.nodes.find((n) => n.id === 's1|a.service').name, '🇺🇸alpha_AnyTLS');
  assert.equal(state.nodes.find((n) => n.id === 's1|snell.service').name, '🇺🇸alpha_Snell');
  const main = state.files.find((f) => f.name === 'main.conf');
  // 地址不同（1.1.1.1 vs 9.9.9.9），但协议、端口、PSK 一致 → 对应到同一个服务器节点，并标出地址差异
  assert.equal(main.entries[0].nodeId, 's1|snell.service');
  assert.ok(main.entries[0].diff.some((d) => d.field === 'server'));
});

test('DistStore.assign 勾选服务器节点加入配置，并能移除未匹配条目', async () => {
  const { cfg, store } = await setupWithServers();
  const changed = await store.assign({
    'one.yaml': { nodes: ['s1|a.service', 's1|b.service'], extras: [] },
    'main.conf': { nodes: ['s1|b.service', 's1|snell.service'], extras: [] },
  });
  assert.deepEqual(changed.sort(), ['main.conf', 'one.yaml']);
  const one = await readFile(join(cfg, 'one.yaml'), 'utf8');
  assert.match(one, /- name: 🇺🇸alpha_AnyTLS\n {4}type: anytls\n {4}server: 2\.2\.2\.2/);
  assert.match(one, /- "A"\n {6}- 🇺🇸alpha_AnyTLS\n {6}- DIRECT/);
  const main = await readFile(join(cfg, 'main.conf'), 'utf8');
  assert.match(main, /^🇺🇸alpha_AnyTLS = anytls, 2\.2\.2\.2, 443, password=b, skip-cert-verify=true$/m);
  await assert.rejects(store.assign({ 'one.yaml': { nodes: ['nope'], extras: [] } }), /服务器节点不存在/);
});

test('DistStore.syncEntries 以服务器参数更新条目，保留名称', async () => {
  const { cfg, store } = await setupWithServers();
  const changed = await store.syncEntries([{ file: 'one.yaml', name: 'A' }]);
  assert.deepEqual(changed, ['one.yaml']);
  const one = await readFile(join(cfg, 'one.yaml'), 'utf8');
  assert.match(one, /- name: "🇺🇸alpha_AnyTLS"\n(.*\n)*? {4}sni: x\.com/);
  assert.match(one, /proxies:\n {6}- "🇺🇸alpha_AnyTLS"\n {6}- DIRECT/);
  assert.equal((await store.state()).files.find((f) => f.name === 'one.yaml').entries[0].diff.length, 0);
});

test('DistStore.syncEntries 合并重复条目，并修复组里的悬空引用', async () => {
  const { cfg, store } = await setupWithServers();
  const dup = `proxies:
  - name: Tiny
    type: anytls
    server: 1.1.1.1
    port: 443
    password: old
  - name: EBB
    type: anytls
    server: 1.1.1.1
    port: 443
    password: old
  - name: Other
    type: ss
    server: 5.5.5.5
    port: 1
    password: x
proxy-groups:
  - name: P
    type: select
    proxies:
      - Ghost
      - EBB
`;
  await writeFile(join(cfg, 'dup.yaml'), dup);
  await store.syncEntries([{ file: 'dup.yaml', name: 'Tiny' }, { file: 'dup.yaml', name: 'EBB' }]);
  const out = parseClash(await readFile(join(cfg, 'dup.yaml'), 'utf8'));
  assert.deepEqual(out.nodes.map((n) => n.name), ['🇺🇸alpha_AnyTLS', 'Other']);
  assert.equal(out.nodes[0].def.password, 'secret-a');
  assert.deepEqual(out.groups[0].members, ['🇺🇸alpha_AnyTLS', 'Other']);
  assert.deepEqual(out.issues, []);
});

test('mcStatus 未安装 mc 时返回 available=false 和错误信息', async () => {
  const prev = process.env.SBP_MC_BIN;
  process.env.SBP_MC_BIN = join(tmpdir(), 'sbp-no-such-mc-binary');
  try {
    const status = await mcStatus();
    assert.equal(status.available, false);
    assert.match(status.error, /mc/);
    assert.equal(status.binary, process.env.SBP_MC_BIN);
  } finally {
    if (prev === undefined) delete process.env.SBP_MC_BIN;
    else process.env.SBP_MC_BIN = prev;
  }
});

test('mcStatus 检测到可用 mc 时返回版本', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sbp-mc-status-'));
  const mc = join(root, 'mc');
  await writeFile(mc, '#!/bin/sh\necho "mc version RELEASE.2025-01-01T00-00-00Z"\n');
  await chmod(mc, 0o755);
  const prev = process.env.SBP_MC_BIN;
  process.env.SBP_MC_BIN = mc;
  try {
    const status = await mcStatus();
    assert.equal(status.available, true);
    assert.equal(status.version, 'RELEASE.2025-01-01T00-00-00Z');
    assert.equal(status.binary, mc);
  } finally {
    if (prev === undefined) delete process.env.SBP_MC_BIN;
    else process.env.SBP_MC_BIN = prev;
  }
});

test('DistStore 用 mc 对比远端状态并上传', async () => {
  const { store, log } = await setup();
  const t = await store.saveTarget(null, { name: 'R2', alias: 'r2', bucket: 'config', prefix: '' });
  const remote = await store.remote(t.id);
  const byName = Object.fromEntries(remote.items.map((i) => [i.name, i.state]));
  assert.deepEqual(byName, { 'main.conf': 'local-only', 'one.yaml': 'synced', 'two.yaml': 'local-only', 'extra.yaml': 'remote-only' });
  const results = await store.upload(t.id, ['two.yaml']);
  assert.deepEqual(results, [{ name: 'two.yaml', ok: true }]);
  const calls = await readFile(log, 'utf8');
  assert.match(calls, /cp --json \S+\/two\.yaml r2\/config\/two\.yaml/);
  await assert.rejects(store.upload(t.id, ['../etc/passwd']), /文件名不合法/);
});
