import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PROTOCOL_LABELS, api } from '../api.js';
import { DistDirModal, DistSyncModal, DistTargetModal, McGuide } from './DistModals.jsx';
import Icon from './Icon.jsx';
import OutputModal from './OutputModal.jsx';

const FORMAT_SHORT = { clash: 'YAML', surge: 'Surge' };
const FORMAT_BADGE = { clash: 'YML', surge: 'SRG' };

const STATE_LABELS = {
  synced: '已同步',
  modified: '有差异',
  'local-only': '未上传',
  'remote-only': '仅远端',
  untracked: '未纳入',
};

function formatSize(n) {
  if (n == null) return '—';
  return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

function formatTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function timeAgo(iso) {
  if (!iso) return '尚未读取';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return '刚刚读取';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前读取`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前读取`;
  return `${formatTime(iso)} 读取`;
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function sameSel(a, b) {
  return sameSet(a.nodes, b.nodes) && sameSet(a.extras, b.extras);
}

const SECRET_FIELDS = /^(password|psk|uuid|username)$/;

export function describeDiff(diff) {
  return diff
    .map((d) => (SECRET_FIELDS.test(d.field) ? `${d.field} 已变更` : `${d.field}: ${d.from ?? '（无）'} → ${d.to}`))
    .join('\n');
}

// ---------------------------------------------------------------------------
// 节点分配：左边是配置列表，右边是当前配置可选的服务器节点（按服务器分组）
// ---------------------------------------------------------------------------

function selectedNames(file, sel, nodeById, extraByKey) {
  const names = [];
  for (const id of sel.nodes) names.push(nodeById.get(id)?.name || file.entries.find((e) => e.nodeId === id)?.name || id);
  for (const key of sel.extras) names.push(extraByKey.get(key)?.name || key);
  return names;
}

function FileList({ files, selection, original, fileSync, active, nodeById, extraByKey, onSelect }) {
  return (
    <div className="dist-file-col">
      <div className="dist-col-head">
        <span>配置通道</span>
        <span>{files.length} 份</span>
      </div>
      <nav className="dist-files" aria-label="配置文件">
        {files.map((f) => {
          const sel = selection[f.name];
          const dirty = !sameSel(sel, original[f.name]);
          const names = selectedNames(f, sel, nodeById, extraByKey);
          const sync = fileSync[f.name];
          return (
            <button
              key={f.name}
              type="button"
              className={`dist-file ${active === f.name ? 'active' : ''} ${dirty ? 'dirty' : ''}`}
              aria-current={active === f.name}
              onClick={() => onSelect(f.name)}
            >
              <span className={`dist-file-badge fmt-${f.format}`} title={FORMAT_SHORT[f.format]}>
                {FORMAT_BADGE[f.format]}
              </span>
              <span className="dist-file-body">
                <span className="dist-file-top">
                  <span className="dist-file-title" title={f.name}>
                    {f.name}
                  </span>
                  {f.issues.length > 0 && (
                    <span className="dist-issue" title={f.issues.join('\n')}>
                      <Icon name="alert" size={12} />
                    </span>
                  )}
                </span>
                <span className="dist-file-meta" title={names.join('、')}>
                  {names.length ? `${names.length} 个节点 · ${names.join(' · ')}` : '没有节点'}
                </span>
              </span>
              <span className="dist-file-side">
                {dirty ? (
                  <span className="dist-file-dirty">未保存</span>
                ) : (
                  sync && <span className={`sync-dot sync-${sync}`} title={`存储桶：${STATE_LABELS[sync] || sync}`} />
                )}
              </span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}

function PickRow({ on, was, name, sub, protocol, addr, note, warn, onToggle, onRename, disabled, disabledReason }) {
  const change = on !== was ? (on ? 'adding' : 'removing') : '';
  return (
    <div className={`dist-pick ${on ? 'on' : ''} ${change} ${disabled ? 'disabled' : ''}`}>
      <button
        type="button"
        role="checkbox"
        aria-checked={on}
        className={`dist-pick-main ${protocol ? '' : 'no-proto'}`}
        disabled={disabled}
        title={disabled ? disabledReason : undefined}
        onClick={onToggle}
      >
        <span className="dist-check" aria-hidden="true" />
        <span className="dist-pick-name">{name}</span>
        {protocol && <span className={`chip proto-${protocol}`}>{PROTOCOL_LABELS[protocol] || protocol}</span>}
        <span className="dist-pick-addr mono">{addr}</span>
        <span className="dist-pick-status">
          {sub && <span className="dist-pick-sub">{sub}</span>}
          {change === 'adding' && <span className="dist-tag add">将加入</span>}
          {change === 'removing' && <span className="dist-tag remove">将移除</span>}
          {!change && warn && (
            <span className="dist-tag warn" title={warn}>
              参数不一致
            </span>
          )}
          {!change && note && <span className="dist-tag">{note}</span>}
        </span>
      </button>
      {onRename && (
        <button type="button" className="icon-btn ghost dist-pick-edit" title="新加入配置时使用的名称" onClick={onRename}>
          <Icon name="edit" size={14} />
        </button>
      )}
    </div>
  );
}

function FileDetail({ file, state, selection, original, fileSync, refreshing, onToggle, onRefreshServer, onRename, onPreview }) {
  const sel = selection[file.name];
  const was = original[file.name];
  const count = sel.nodes.size + sel.extras.size;
  const sync = fileSync[file.name];

  const entriesByNode = useMemo(() => {
    const map = {};
    for (const e of file.entries) if (e.nodeId) (map[e.nodeId] ||= []).push(e);
    return map;
  }, [file]);

  const unsupported = state.nodes.filter((n) => !n.formats[file.format]);
  const extras = state.extras.filter((x) => x.format === file.format);

  return (
    <section className="dist-detail section-enter" key={file.name}>
      <header className="dist-detail-head">
        <div>
          <h2>
            {file.name}
            <span className={`dist-fmt fmt-${file.format}`}>{FORMAT_SHORT[file.format]}</span>
          </h2>
          <p className="muted small">
            已选 <strong>{count}</strong> 个节点
            {sync && ` · 存储桶：${STATE_LABELS[sync] || sync}`}
          </p>
        </div>
        <button type="button" className="btn small" onClick={() => onPreview(file.name)}>
          <Icon name="file" size={14} />
          查看文件
        </button>
      </header>

      {file.broken && <div className="banner error">这份配置解析失败，不能修改：{file.issues.join('；')}</div>}
      {!file.broken && file.issues.length > 0 && <div className="banner warn">{file.issues.join('；')}</div>}

      {state.servers.map((server) => {
        const rows = state.nodes.filter((n) => n.serverId === server.id && n.formats[file.format]);
        const busy = refreshing[server.id];
        const picked = rows.filter((n) => sel.nodes.has(n.id)).length;
        const protos = [...new Set(rows.map((n) => PROTOCOL_LABELS[n.protocol] || n.protocol))];
        const led = server.errors.length > 0 ? 'down' : !server.fetchedAt ? 'idle' : 'up';
        return (
          <div className="dist-server" key={server.id}>
            <div className="dist-server-head">
              <span className={`dist-srv-led ${led}`} aria-hidden="true" />
              <span className="dist-server-name">{server.name}</span>
              {protos.length > 0 && <span className="dist-server-proto">{protos.join(' · ')}</span>}
              {picked > 0 && <span className="dist-server-count">{picked}</span>}
              <span className="dist-server-meta">{busy ? '读取中…' : timeAgo(server.fetchedAt)}</span>
              <button
                type="button"
                className="icon-btn ghost"
                title="从服务器重新读取连接参数"
                disabled={busy}
                onClick={() => onRefreshServer(server)}
              >
                <Icon name="refresh" size={13} className={busy ? 'spin' : ''} />
              </button>
            </div>
            {server.errors.length > 0 && <div className="dist-server-error">{server.errors.join('；')}</div>}
            {rows.length === 0 && !busy && (
              <div className="dist-server-empty muted small">
                {server.fetchedAt ? `没有可以放进 ${FORMAT_SHORT[file.format]} 配置的服务。` : '还没有读取。'}
              </div>
            )}
            {rows.map((node) => {
              const matched = entriesByNode[node.id] || [];
              const diff = matched.flatMap((e) => e.diff);
              const otherNames = matched.map((e) => e.name).filter((n) => n !== node.name);
              return (
                <PickRow
                  key={node.id}
                  on={sel.nodes.has(node.id)}
                  was={was.nodes.has(node.id)}
                  name={node.name}
                  protocol={node.protocol}
                  addr={`${node.server}:${node.port}`}
                  sub={otherNames.length ? `配置中名为 ${otherNames.join('、')}` : node.active !== 'active' ? '未运行' : ''}
                  warn={diff.length ? `与服务器参数不一致：\n${describeDiff(diff)}` : ''}
                  disabled={file.broken}
                  onToggle={() => onToggle(file.name, 'nodes', node.id)}
                  onRename={() => onRename(node)}
                />
              );
            })}
          </div>
        );
      })}

      {extras.length > 0 && (
        <div className="dist-server">
          <div className="dist-server-head">
            <span className="dist-srv-led warn" aria-hidden="true" />
            <span className="dist-server-name">仅在配置中</span>
            <span className="dist-server-meta">端口或凭据和任何服务器都对不上，可能已过期或来自其它来源</span>
          </div>
          {extras.map((x) => {
            const on = sel.extras.has(x.key);
            const nameTaken =
              !on && file.entries.some((e) => e.name === x.name && e.key !== x.key && sel[e.nodeId ? 'nodes' : 'extras'].has(e.nodeId || e.key));
            return (
              <PickRow
                key={x.key}
                on={on}
                was={was.extras.has(x.key)}
                name={x.name}
                addr={`${x.type} · ${x.server}:${x.port}`}
                note={on ? '' : x.files.length ? `在 ${x.files.join('、')}` : ''}
                disabled={file.broken || nameTaken}
                disabledReason={nameTaken ? '这份配置里已有同名节点' : ''}
                onToggle={() => onToggle(file.name, 'extras', x.key)}
              />
            );
          })}
        </div>
      )}

      {unsupported.length > 0 && (
        <p className="muted small dist-detail-foot">
          另有 {unsupported.length} 个节点没有 {FORMAT_SHORT[file.format]} 格式，未列出（
          {[...new Set(unsupported.map((n) => PROTOCOL_LABELS[n.protocol] || n.protocol))].join('、')}）。
        </p>
      )}
    </section>
  );
}

function Assign({ state, selection, original, fileSync, refreshing, active, onSelect, ...rest }) {
  const nodeById = useMemo(() => new Map(state.nodes.map((n) => [n.id, n])), [state]);
  const extraByKey = useMemo(() => new Map(state.extras.map((x) => [x.key, x])), [state]);
  const file = state.files.find((f) => f.name === active) || state.files[0];
  if (!file) {
    return (
      <div className="empty">
        <Icon name="file" size={28} />
        <h2>配置目录里没有配置</h2>
        <p>支持 Clash/Mihomo YAML 和 Surge conf。</p>
      </div>
    );
  }
  return (
    <div className="dist-assign">
      <FileList
        files={state.files}
        selection={selection}
        original={original}
        fileSync={fileSync}
        active={file.name}
        nodeById={nodeById}
        extraByKey={extraByKey}
        onSelect={onSelect}
      />
      <FileDetail
        file={file}
        state={state}
        selection={selection}
        original={original}
        fileSync={fileSync}
        refreshing={refreshing}
        {...rest}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 存储桶
// ---------------------------------------------------------------------------

function TargetCard({ target, remote, busy, onRefresh, onUpload, onPull, onEdit, onRemove, onCopyLink }) {
  const data = remote?.data;
  const pending = (data?.items || []).filter((i) => i.state === 'modified' || i.state === 'local-only');
  return (
    <section className="target-card section-enter">
      <header className="target-head">
        <div className="target-title">
          <span className="target-icon">
            <Icon name="cloud" size={18} />
          </span>
          <div>
            <h3>{target.name}</h3>
            <div className="target-path mono">
              {target.alias}/{target.bucket}/{target.prefix ? `${target.prefix}/` : ''}
              {target.files ? <span className="muted"> · {target.files.length} 份配置</span> : <span className="muted"> · 全部配置</span>}
            </div>
          </div>
        </div>
        <div className="actions">
          <button type="button" className="btn small" onClick={onRefresh} disabled={remote?.loading}>
            <Icon name="refresh" size={14} className={remote?.loading ? 'spin' : ''} />
            刷新
          </button>
          <button
            type="button"
            className="btn small primary"
            disabled={!pending.length || busy}
            onClick={() => onUpload(pending.map((i) => i.name))}
          >
            <Icon name="upload" size={14} />
            上传差异{pending.length ? ` (${pending.length})` : ''}
          </button>
          <button type="button" className="icon-btn ghost" title="编辑" onClick={onEdit}>
            <Icon name="edit" size={15} />
          </button>
          <button type="button" className="icon-btn ghost danger" title="删除目标（不会删除存储桶里的文件）" onClick={onRemove}>
            <Icon name="trash" size={15} />
          </button>
        </div>
      </header>

      {remote?.error && <div className="banner error">{remote.error}</div>}
      {!data && remote?.loading && (
        <div className="skeleton-list">
          <span />
          <span />
          <span />
        </div>
      )}
      {data && (
        <table className="target-table">
          <thead>
            <tr>
              <th>文件</th>
              <th>本地</th>
              <th>存储桶</th>
              <th>状态</th>
              <th aria-label="操作" />
            </tr>
          </thead>
          <tbody>
            {data.items.map((item) => (
              <tr key={item.name} className={`state-row-${item.state}`}>
                <td>
                  <span className="target-file">
                    <Icon name="file" size={14} />
                    {item.name}
                  </span>
                </td>
                <td className="mono muted">
                  {item.local ? `${formatSize(item.local.size)} · ${formatTime(item.local.mtime)}` : '—'}
                </td>
                <td className="mono muted">
                  {item.remote ? `${formatSize(item.remote.size)} · ${formatTime(item.remote.lastModified)}` : '—'}
                </td>
                <td>
                  <span className={`sync-badge sync-${item.state}`}>{STATE_LABELS[item.state] || item.state}</span>
                </td>
                <td className="target-row-actions">
                  {(item.state === 'modified' || item.state === 'local-only' || item.state === 'synced') && item.local && (
                    <button
                      type="button"
                      className="icon-btn ghost"
                      title="上传到存储桶"
                      disabled={busy}
                      onClick={() => onUpload([item.name])}
                    >
                      <Icon name="upload" size={14} />
                    </button>
                  )}
                  {item.remote && item.state !== 'synced' && (
                    <button
                      type="button"
                      className="icon-btn ghost"
                      title="拉取到本地（覆盖本地文件）"
                      disabled={busy}
                      onClick={() => onPull(item)}
                    >
                      <Icon name="download" size={14} />
                    </button>
                  )}
                  {target.publicUrl && item.remote && (
                    <button type="button" className="icon-btn ghost" title="复制订阅链接" onClick={() => onCopyLink(item.name)}>
                      <Icon name="link" size={14} />
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {data.items.length === 0 && (
              <tr>
                <td colSpan={5} className="muted">
                  没有文件。
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </section>
  );
}


// ---------------------------------------------------------------------------

export default function DistPage({ notify }) {
  const [state, setState] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState('nodes');
  const [draft, setDraft] = useState({}); // { 文件名: { nodes: Set, extras: Set } }，只记录被改过的文件
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState({}); // { serverId: true }
  const [remote, setRemote] = useState({}); // { targetId: { loading, data, error } }
  const [uploading, setUploading] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [targetModal, setTargetModal] = useState(null); // null | 'new' | target
  const [mc, setMc] = useState(null); // null 检测中 | { available, binary, version, error }
  const [checkingMc, setCheckingMc] = useState(true);
  const [dirModal, setDirModal] = useState(false);
  const [preview, setPreview] = useState(null);
  const [activeFile, setActiveFile] = useState(null);
  const tabRefs = useRef({});
  const autoRefreshed = useRef(false);
  const [indicator, setIndicator] = useState({ left: 0, width: 0, ready: false });

  const checkMc = useCallback(async () => {
    setCheckingMc(true);
    try {
      setMc(await api.mcStatus());
    } catch (err) {
      setMc({ available: false, error: err.message });
    } finally {
      setCheckingMc(false);
    }
  }, []);

  useEffect(() => {
    checkMc();
  }, [checkMc]);

  const loadRemote = useCallback(async (target) => {
    setRemote((prev) => ({ ...prev, [target.id]: { ...prev[target.id], loading: true, error: '' } }));
    try {
      const data = await api.targetRemote(target.id);
      setRemote((prev) => ({ ...prev, [target.id]: { loading: false, data, error: '' } }));
    } catch (err) {
      setRemote((prev) => ({ ...prev, [target.id]: { ...prev[target.id], loading: false, error: err.message } }));
    }
  }, []);

  const applyState = useCallback(
    (next, { refreshRemote = true } = {}) => {
      setState(next);
      if (refreshRemote) next.targets.forEach(loadRemote);
    },
    [loadRemote],
  );

  const refreshServers = useCallback(
    async (list) => {
      // 限制并发，避免 1Password 等 SSH Agent 同时弹出大量授权窗口。
      const queue = [...list];
      setRefreshing((prev) => ({ ...prev, ...Object.fromEntries(list.map((s) => [s.id, true])) }));
      const failed = [];
      const worker = async () => {
        while (queue.length) {
          const server = queue.shift();
          try {
            await api.distRefreshServer(server.id);
          } catch (err) {
            failed.push(`${server.name}：${err.message}`);
          }
          setRefreshing((prev) => ({ ...prev, [server.id]: false }));
        }
      };
      await Promise.all(Array.from({ length: Math.min(2, queue.length) }, worker));
      if (failed.length) notify(`读取失败：${failed.join('；')}`, 'error');
      try {
        applyState(await api.dist(), { refreshRemote: false });
      } catch (err) {
        notify(err.message, 'error');
      }
    },
    [applyState, notify],
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await api.dist();
      applyState(next);
      setLoadError('');
      // 第一次打开时，自动读取还没有缓存的服务器。
      if (!autoRefreshed.current) {
        autoRefreshed.current = true;
        const missing = next.servers.filter((s) => !s.fetchedAt);
        if (missing.length) refreshServers(missing);
      }
    } catch (err) {
      setLoadError(err.message);
    } finally {
      setLoading(false);
    }
  }, [applyState, refreshServers]);

  useEffect(() => {
    load();
  }, [load]);

  useLayoutEffect(() => {
    const btn = tabRefs.current[tab];
    if (btn) setIndicator({ left: btn.offsetLeft, width: btn.offsetWidth, ready: true });
  }, [tab, state]);

  const original = useMemo(() => {
    const map = {};
    for (const f of state?.files || []) {
      map[f.name] = {
        nodes: new Set(f.entries.filter((e) => e.nodeId).map((e) => e.nodeId)),
        extras: new Set(f.entries.filter((e) => !e.nodeId).map((e) => e.key)),
      };
    }
    return map;
  }, [state]);

  const selection = useMemo(() => ({ ...original, ...draft }), [original, draft]);
  const dirtyFiles = Object.keys(draft).filter((name) => original[name] && !sameSel(draft[name], original[name]));

  const outdated = useMemo(() => {
    const items = [];
    const nodeById = new Map((state?.nodes || []).map((n) => [n.id, n]));
    for (const f of state?.files || []) {
      for (const e of f.entries) {
        if (e.nodeId && e.diff.length) items.push({ file: f.name, name: e.name, diff: e.diff, node: nodeById.get(e.nodeId) });
      }
    }
    return items;
  }, [state]);

  // 每份配置在所有存储桶目标上的综合状态：任一目标有差异即显示「有差异」。
  const fileSync = useMemo(() => {
    const rank = { 'local-only': 3, modified: 2, synced: 1 };
    const out = {};
    for (const t of state?.targets || []) {
      for (const item of remote[t.id]?.data?.items || []) {
        if (!rank[item.state]) continue;
        if (!out[item.name] || rank[item.state] > rank[out[item.name]]) out[item.name] = item.state;
      }
    }
    return out;
  }, [state, remote]);

  function toggle(file, kind, id) {
    setDraft((prev) => {
      const base = prev[file] || original[file];
      const next = { nodes: new Set(base.nodes), extras: new Set(base.extras) };
      if (next[kind].has(id)) next[kind].delete(id);
      else next[kind].add(id);
      const out = { ...prev, [file]: next };
      if (sameSel(next, original[file])) delete out[file];
      return out;
    });
  }

  async function uploadFiles(target, names, { quiet = false } = {}) {
    setUploading(true);
    try {
      const { results } = await api.targetUpload(target.id, names);
      const failed = results.filter((r) => !r.ok);
      if (failed.length) notify(`${target.name}：${failed.map((r) => `${r.name} ${r.error}`).join('；')}`, 'error');
      else if (!quiet) notify(`已上传 ${results.length} 个文件到 ${target.name}`, 'success');
      return results;
    } catch (err) {
      notify(`${target.name}：${err.message}`, 'error');
      return [];
    } finally {
      setUploading(false);
      loadRemote(target);
    }
  }

  async function uploadChanged(changed, targets) {
    let uploaded = 0;
    for (const t of targets) {
      const names = changed.filter((n) => !t.files || t.files.includes(n));
      if (names.length) uploaded += (await uploadFiles(t, names, { quiet: true })).filter((r) => r.ok).length;
      else loadRemote(t);
    }
    return uploaded;
  }

  async function save(andUpload) {
    setSaving(true);
    try {
      const assignments = {};
      for (const name of dirtyFiles) assignments[name] = { nodes: [...draft[name].nodes], extras: [...draft[name].extras] };
      const { changed, state: next } = await api.distAssign(assignments);
      setDraft({});
      applyState(next, { refreshRemote: !andUpload });
      if (!andUpload) {
        notify(changed.length ? `已保存 ${changed.length} 份配置` : '配置没有变化', 'success');
        return;
      }
      if (!next.targets.length) {
        notify(`已保存 ${changed.length} 份配置。还没有存储桶目标，去「存储桶」里添加。`);
        return;
      }
      const uploaded = await uploadChanged(changed, next.targets);
      notify(`已保存 ${changed.length} 份配置，上传 ${uploaded} 个文件`, 'success');
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setSaving(false);
    }
  }

  async function syncEntries(items, andUpload) {
    const { changed, state: next } = await api.distSync(items);
    setDraft({});
    applyState(next, { refreshRemote: !andUpload });
    setSyncOpen(false);
    if (andUpload && next.targets.length) {
      const uploaded = await uploadChanged(changed, next.targets);
      notify(`已更新 ${changed.length} 份配置，上传 ${uploaded} 个文件`, 'success');
    } else {
      notify(`已更新 ${changed.length} 份配置`, 'success');
    }
  }

  async function rename(node) {
    const name = window.prompt(
      `「${node.serverName} · ${PROTOCOL_LABELS[node.protocol]}」新加入配置时使用的名称（留空恢复默认）：\n已在配置里的条目保持原名。`,
      node.name,
    );
    if (name === null) return;
    try {
      applyState((await api.distNodeName(node.id, name)).state, { refreshRemote: false });
    } catch (err) {
      notify(err.message, 'error');
    }
  }

  async function openPreview(name) {
    setPreview({ title: name, text: '', loading: true, error: '' });
    try {
      const { content } = await api.distFile(name);
      setPreview({ title: name, text: content, loading: false, error: '' });
    } catch (err) {
      setPreview({ title: name, text: '', loading: false, error: err.message });
    }
  }

  async function pull(target, item) {
    const msg = item.local
      ? `用存储桶里的 ${item.name} 覆盖本地文件？\n本地修改时间 ${formatTime(item.local.mtime)}，远端 ${formatTime(item.remote.lastModified)}。`
      : `把 ${item.name} 下载到配置目录？`;
    if (!window.confirm(msg)) return;
    try {
      await api.targetPull(target.id, item.name);
      notify(`已拉取 ${item.name}`, 'success');
      setDraft((prev) => {
        const next = { ...prev };
        delete next[item.name];
        return next;
      });
      applyState(await api.dist());
    } catch (err) {
      notify(err.message, 'error');
    }
  }

  async function removeTarget(target) {
    if (!window.confirm(`删除存储桶目标「${target.name}」？存储桶里的文件不会被删除。`)) return;
    try {
      await api.removeTarget(target.id);
      setState((prev) => ({ ...prev, targets: prev.targets.filter((t) => t.id !== target.id) }));
    } catch (err) {
      notify(err.message, 'error');
    }
  }

  async function copyLink(target, name) {
    const url = `${target.publicUrl}/${name}`;
    try {
      await navigator.clipboard.writeText(url);
      notify(`已复制 ${url}`, 'success');
    } catch {
      notify(url);
    }
  }

  function guardDraft(action) {
    if (dirtyFiles.length && !window.confirm('有未保存的勾选改动，继续会丢弃它们。')) return;
    setDraft({});
    action();
  }

  const targets = state?.targets || [];
  const pendingUploads = Object.values(fileSync).filter((s) => s !== 'synced').length;
  const anyRefreshing = Object.values(refreshing).some(Boolean);

  return (
    <div className="page page-enter dist-page">
      <header className="page-header">
        <div>
          <h1>配置分发</h1>
          <button type="button" className="dist-dir mono" onClick={() => setDirModal(true)} title="更换配置目录">
            <Icon name="folder" size={13} />
            {state?.configDir || '未设置配置目录'}
          </button>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={() => guardDraft(load)} disabled={loading}>
            <Icon name="file" />
            重新读取配置
          </button>
          {tab === 'nodes' ? (
            <button
              type="button"
              className="btn primary"
              onClick={() => guardDraft(() => refreshServers(state.servers))}
              disabled={!state?.servers.length || anyRefreshing}
            >
              <Icon name="refresh" className={anyRefreshing ? 'spin' : ''} />
              {anyRefreshing ? '读取中' : '从服务器读取'}
            </button>
          ) : (
            <button type="button" className="btn primary" onClick={() => setTargetModal('new')}>
              <Icon name="plus" />
              添加存储桶
            </button>
          )}
        </div>
      </header>

      {loadError && <div className="banner error">{loadError}</div>}

      <div className="tabs" role="tablist">
        <span
          className={`tabs-indicator ${indicator.ready ? 'ready' : ''}`}
          style={{ transform: `translateX(${indicator.left}px)`, width: indicator.width }}
        />
        <button
          type="button"
          role="tab"
          ref={(el) => (tabRefs.current.nodes = el)}
          className={tab === 'nodes' ? 'active' : ''}
          aria-selected={tab === 'nodes'}
          onClick={() => setTab('nodes')}
        >
          节点分配
          {dirtyFiles.length > 0 && <span className="tab-count">{dirtyFiles.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          ref={(el) => (tabRefs.current.targets = el)}
          className={tab === 'targets' ? 'active' : ''}
          aria-selected={tab === 'targets'}
          onClick={() => setTab('targets')}
        >
          存储桶
          {pendingUploads > 0 && <span className="tab-count">{pendingUploads}</span>}
        </button>
      </div>

      {state && !state.configDir && (
        <div className="empty">
          <Icon name="folder" size={28} />
          <h2>还没有设置配置目录</h2>
          <p>选一个存放 Clash YAML 和 Surge conf 的目录。</p>
          <button type="button" className="btn primary" onClick={() => setDirModal(true)}>
            设置配置目录
          </button>
        </div>
      )}

      {tab === 'nodes' && state?.configDir && (
        <div className="tab-panel is-active">
          {outdated.length > 0 && (
            <div className="banner warn dist-outdated">
              <Icon name="alert" />
              <span className="grow">
                有 <strong>{outdated.length}</strong> 个配置条目和服务器上的参数不一致（标着「参数不一致」）。
              </span>
              <button type="button" className="btn small" onClick={() => guardDraft(() => setSyncOpen(true))}>
                查看并更新
              </button>
            </div>
          )}
          <p className="muted small dist-hint">
            左边选一份配置，右边勾选要放进去的节点。节点来自每台服务器的连接参数；新加入的节点会进到这份配置里已有节点所在的代理组。
          </p>
          {state.servers.length === 0 ? (
            <div className="empty">
              <Icon name="server" size={28} />
              <h2>还没有服务器</h2>
              <p>先在左侧添加服务器，这里会读取每台服务器上的节点。</p>
            </div>
          ) : (
            <Assign
              state={state}
              selection={selection}
              original={original}
              fileSync={fileSync}
              refreshing={refreshing}
              active={activeFile}
              onSelect={setActiveFile}
              onToggle={toggle}
              onRefreshServer={(server) => refreshServers([server])}
              onRename={rename}
              onPreview={openPreview}
            />
          )}
        </div>
      )}

      {tab === 'targets' && (
        <div className="tab-panel is-active target-list">
          {mc && !mc.available && <McGuide status={mc} checking={checkingMc} onRetry={checkMc} />}
          {targets.length === 0 && state && (!mc || mc.available) && (
            <div className="empty">
              <Icon name="cloud" size={28} />
              <h2>还没有存储桶目标</h2>
              <p>
                用本机 <code>mc</code> 已配置的别名上传，例如 <code>r2/config/config/</code>。密钥只保存在 <code>~/.mc/config.json</code>，控制台不会读取或保存。
              </p>
              <button type="button" className="btn primary" onClick={() => setTargetModal('new')}>
                <Icon name="plus" />
                添加存储桶
              </button>
            </div>
          )}
          {targets.map((t) => (
            <TargetCard
              key={t.id}
              target={t}
              remote={remote[t.id]}
              busy={uploading}
              onRefresh={() => loadRemote(t)}
              onUpload={(names) => uploadFiles(t, names)}
              onPull={(item) => pull(t, item)}
              onEdit={() => setTargetModal(t)}
              onRemove={() => removeTarget(t)}
              onCopyLink={(name) => copyLink(t, name)}
            />
          ))}
        </div>
      )}

      {dirtyFiles.length > 0 && (
        <div className="dist-savebar" role="region" aria-label="未保存的改动">
          <span className="dist-savebar-text">
            <strong>{dirtyFiles.length}</strong> 份配置有改动：
            <span className="mono">{dirtyFiles.join('、')}</span>
          </span>
          <div className="actions">
            <button type="button" className="btn small" onClick={() => setDraft({})} disabled={saving}>
              撤销
            </button>
            <button type="button" className="btn small" onClick={() => save(false)} disabled={saving}>
              仅保存
            </button>
            <button type="button" className="btn small primary" onClick={() => save(true)} disabled={saving}>
              <Icon name="upload" size={14} />
              {saving ? '处理中…' : '保存并上传'}
            </button>
          </div>
        </div>
      )}

      {syncOpen && (
        <DistSyncModal
          items={outdated}
          hasTargets={targets.length > 0}
          onCancel={() => setSyncOpen(false)}
          onConfirm={syncEntries}
        />
      )}
      {targetModal && (
        <DistTargetModal
          target={targetModal === 'new' ? null : targetModal}
          files={state?.files || []}
          onCancel={() => setTargetModal(null)}
          onSaved={(target) => {
            setTargetModal(null);
            setState((prev) => ({
              ...prev,
              targets: prev.targets.some((t) => t.id === target.id)
                ? prev.targets.map((t) => (t.id === target.id ? target : t))
                : [...prev.targets, target],
            }));
            loadRemote(target);
            notify(`已保存 ${target.name}`, 'success');
          }}
        />
      )}
      {dirModal && (
        <DistDirModal
          value={state?.configDir || ''}
          onCancel={() => setDirModal(false)}
          onSaved={(next) => {
            setDirModal(false);
            setDraft({});
            applyState(next);
          }}
        />
      )}
      {preview && <OutputModal {...preview} onClose={() => setPreview(null)} />}
    </div>
  );
}
