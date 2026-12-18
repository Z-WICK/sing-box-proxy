import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api.js';
import Icon from './Icon.jsx';

/** 未安装 mc 时的安装与配置指引。 */
export function McGuide({ status, onRetry, checking = false }) {
  return (
    <div className="mc-guide">
      <div className="mc-guide-head">
        <span className="mc-guide-icon">
          <Icon name="cloud" size={18} />
        </span>
        <div>
          <h3>没有检测到 mc 命令</h3>
          <p className="muted small">
            「存储桶」通过本机的 MinIO Client（<code>mc</code>）上传到 S3 / R2。先安装并配置别名，再回来添加存储桶目标。
            {status?.binary && (
              <>
                {' '}
                当前尝试的命令：<code className="mono">{status.binary}</code>
              </>
            )}
          </p>
        </div>
      </div>

      <div className="mc-steps">
        <div className="mc-step">
          <strong>1. 安装 mc</strong>
          <pre className="mc-cmd">
            <code>brew install minio-mc</code>
          </pre>
          <p className="muted small">
            其它系统可从{' '}
            <a href="https://dl.min.io/client/mc/release/" target="_blank" rel="noreferrer">
              dl.min.io
            </a>{' '}
            下载对应平台的二进制，或参考{' '}
            <a href="https://min.io/docs/minio/linux/reference/minio-mc.html" target="_blank" rel="noreferrer">
              官方文档
            </a>
            。
          </p>
        </div>
        <div className="mc-step">
          <strong>2. 配置存储别名</strong>
          <pre className="mc-cmd">
            <code>mc alias set r2 https://&lt;账号ID&gt;.r2.cloudflarestorage.com &lt;AccessKey&gt; &lt;SecretKey&gt;</code>
          </pre>
          <p className="muted small">
            密钥只保存在 <code>~/.mc/config.json</code>，控制台不会读取或保存。
          </p>
        </div>
      </div>

      {status?.error && <div className="banner error">检测结果：{status.error}</div>}

      <div className="mc-guide-foot">
        <span className="muted small">
          已安装但控制台找不到？用 <code>SBP_MC_BIN=/path/to/mc</code> 启动控制台指定路径。
        </span>
        {onRetry && (
          <button type="button" className="btn small" onClick={onRetry} disabled={checking}>
            <Icon name="refresh" size={14} className={checking ? 'spin' : ''} />
            {checking ? '检测中…' : '重新检测'}
          </button>
        )}
      </div>
    </div>
  );
}

function Backdrop({ onCancel, children }) {
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onCancel();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      {children}
    </div>,
    document.body,
  );
}

function useSubmit(fn) {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  async function submit(e) {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  }
  return { error, saving, submit };
}

const SECRET_FIELDS = /^(password|psk|uuid|username)$/;

function showValue(field, value) {
  if (value === null || value === undefined) return '（无）';
  if (SECRET_FIELDS.test(field)) return '••••••';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** 列出与服务器参数不一致的配置条目，勾选后以服务器参数为准更新。 */
export function DistSyncModal({ items, hasTargets, onCancel, onConfirm }) {
  const keyOf = (i) => `${i.file}\u0000${i.name}`;
  const [picked, setPicked] = useState(() => new Set(items.map(keyOf)));
  const [andUpload, setAndUpload] = useState(hasTargets);
  const { error, saving, submit } = useSubmit(async () => {
    await onConfirm(
      items.filter((i) => picked.has(keyOf(i))).map(({ file, name }) => ({ file, name })),
      andUpload,
    );
  });

  function toggle(key) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  return (
    <Backdrop onCancel={onCancel}>
      <form className="modal wide" onSubmit={submit}>
        <div className="modal-head">
          <h2>与服务器参数不一致的条目</h2>
        </div>
        <p className="small">
          勾选的条目会改成服务器上的参数，条目名称和配置里额外的选项（如 block-quic、ip-version）保持不变。
          服务器地址变了时请确认：如果你特意用了别的 IP 或中转，就不要勾选它。
        </p>
        <div className="sync-list">
          {items.map((item) => {
            const key = keyOf(item);
            return (
              <label key={key} className={`sync-item ${picked.has(key) ? 'on' : ''}`}>
                <input type="checkbox" checked={picked.has(key)} onChange={() => toggle(key)} />
                <div className="sync-item-body">
                  <div className="sync-item-head">
                    <strong>{item.name}</strong>
                    <span className="mono muted">{item.file}</span>
                    {item.node && (
                      <span className="muted small">
                        ← {item.node.serverName} · {item.node.protocol}
                      </span>
                    )}
                  </div>
                  <table className="sync-diff mono">
                    <tbody>
                      {item.diff.map((d) => (
                        <tr key={d.field} className={/^(server|port)$/.test(d.field) ? 'important' : ''}>
                          <td>{d.field}</td>
                          <td className="from">{showValue(d.field, d.from)}</td>
                          <td>→</td>
                          <td className="to">{showValue(d.field, d.to)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </label>
            );
          })}
        </div>
        {error && <div className="banner error">{error}</div>}
        <div className="modal-actions">
          {hasTargets && (
            <label className="check-field grow">
              <input type="checkbox" checked={andUpload} onChange={(e) => setAndUpload(e.target.checked)} />
              更新后上传到存储桶
            </label>
          )}
          <button type="button" className="btn" onClick={onCancel}>
            取消
          </button>
          <button type="submit" className="btn primary" disabled={saving || picked.size === 0}>
            {saving ? '更新中…' : `更新 ${picked.size} 个条目`}
          </button>
        </div>
      </form>
    </Backdrop>
  );
}

export function DistTargetModal({ target, files, onCancel, onSaved }) {
  const [form, setForm] = useState({
    name: target?.name || '',
    alias: target?.alias || '',
    bucket: target?.bucket || '',
    prefix: target?.prefix || '',
    publicUrl: target?.publicUrl || '',
  });
  const [scope, setScope] = useState(target?.files ? 'some' : 'all');
  const [picked, setPicked] = useState(new Set(target?.files || []));
  const [aliases, setAliases] = useState(null);
  const [aliasError, setAliasError] = useState('');
  const [mc, setMc] = useState(null);
  const [checkingMc, setCheckingMc] = useState(true);
  const [recheck, setRecheck] = useState(0);
  const [buckets, setBuckets] = useState({ alias: '', list: [], loading: false, error: '' });

  useEffect(() => {
    let alive = true;
    setCheckingMc(true);
    setAliases(null);
    setAliasError('');
    api
      .mcStatus()
      .then((status) => {
        if (!alive) return;
        setMc(status);
        if (!status.available) {
          setAliases([]);
          return;
        }
        return api
          .mcAliases()
          .then(({ aliases: list }) => alive && setAliases(list))
          .catch((err) => {
            if (!alive) return;
            setAliases([]);
            setAliasError(err.message);
          });
      })
      .catch((err) => {
        if (!alive) return;
        setMc({ available: false, error: err.message });
        setAliases([]);
      })
      .finally(() => alive && setCheckingMc(false));
    return () => {
      alive = false;
    };
  }, [recheck]);

  useEffect(() => {
    if (!form.alias) return undefined;
    let alive = true;
    setBuckets({ alias: form.alias, list: [], loading: true, error: '' });
    api
      .mcBuckets(form.alias)
      .then(({ buckets: list }) => alive && setBuckets({ alias: form.alias, list, loading: false, error: '' }))
      .catch((err) => alive && setBuckets({ alias: form.alias, list: [], loading: false, error: err.message }));
    return () => {
      alive = false;
    };
  }, [form.alias]);

  const set = (key) => (e) => setForm((prev) => ({ ...prev, [key]: e.target.value }));
  const aliasUrl = aliases?.find((a) => a.alias === form.alias)?.url;

  const { error, saving, submit } = useSubmit(async () => {
    const body = { ...form, files: scope === 'all' ? null : [...picked] };
    if (!body.name) body.name = `${form.alias}/${form.bucket}${form.prefix ? `/${form.prefix}` : ''}`;
    const { target: saved } = await api.saveTarget(target?.id, body);
    onSaved(saved);
  });

  function togglePick(name) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  return (
    <Backdrop onCancel={onCancel}>
      <form className="modal" onSubmit={submit}>
        <div className="modal-head">
          <h2>{target ? '编辑存储桶目标' : '添加存储桶目标'}</h2>
        </div>
        {mc && !mc.available ? (
          <>
            <McGuide status={mc} checking={checkingMc} onRetry={() => setRecheck((n) => n + 1)} />
            <div className="modal-actions">
              <button type="button" className="btn" onClick={onCancel}>
                关闭
              </button>
            </div>
          </>
        ) : (
          <>
        <label>
          mc 别名
          <select value={form.alias} onChange={set('alias')} required>
            <option value="" disabled>
              {aliases === null ? '读取中…' : '选择别名'}
            </option>
            {(aliases || []).map((a) => (
              <option key={a.alias} value={a.alias}>
                {a.alias}
              </option>
            ))}
          </select>
          {aliasUrl && <span className="form-hint mono">{aliasUrl}</span>}
          {aliasError && <span className="form-hint error-text">{aliasError}</span>}
          {aliases && aliases.length === 0 && !aliasError && !checkingMc && (
            <span className="form-hint">
              还没有配置 mc 别名，先在终端运行 <code>mc alias set ...</code>，然后
              <button type="button" className="mc-retry-inline" onClick={() => setRecheck((n) => n + 1)}>
                重新检测
              </button>
              。
            </span>
          )}
        </label>
        <div className="row">
          <label>
            存储桶
            <input value={form.bucket} onChange={set('bucket')} list="dist-buckets" placeholder="config" required />
            <datalist id="dist-buckets">
              {buckets.list.map((b) => (
                <option key={b} value={b} />
              ))}
            </datalist>
            {buckets.loading && <span className="form-hint">读取存储桶列表…</span>}
            {buckets.error && <span className="form-hint error-text">{buckets.error}</span>}
          </label>
          <label>
            路径前缀（可选）
            <input value={form.prefix} onChange={set('prefix')} placeholder="例如 clash" />
          </label>
        </div>
        <label>
          名称（可选）
          <input value={form.name} onChange={set('name')} placeholder={form.alias ? `${form.alias}/${form.bucket}` : 'R2 订阅'} />
        </label>
        <label>
          公开访问地址（可选）
          <input value={form.publicUrl} onChange={set('publicUrl')} placeholder="https://sub.example.com" />
          <span className="form-hint">填了以后可以一键复制每份配置的订阅链接（地址 + / + 文件名）。</span>
        </label>
        <div className="form-field">
          <span className="form-label">上传哪些配置</span>
          <div className="segmented" role="group">
            <button type="button" className={scope === 'all' ? 'on' : ''} onClick={() => setScope('all')}>
              全部配置
            </button>
            <button type="button" className={scope === 'some' ? 'on' : ''} onClick={() => setScope('some')}>
              指定配置
            </button>
          </div>
          {scope === 'some' && (
            <div className="pick-list">
              {files.map((f) => (
                <label key={f.name} className="check-field">
                  <input type="checkbox" checked={picked.has(f.name)} onChange={() => togglePick(f.name)} />
                  <span className="mono">{f.name}</span>
                </label>
              ))}
            </div>
          )}
        </div>
        {error && <div className="banner error">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onCancel}>
            取消
          </button>
          <button type="submit" className="btn primary" disabled={saving || (scope === 'some' && picked.size === 0)}>
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
          </>
        )}
      </form>
    </Backdrop>
  );
}

export function DistDirModal({ value, onCancel, onSaved }) {
  const [dir, setDir] = useState(value);
  const { error, saving, submit } = useSubmit(async () => {
    onSaved(await api.distSetConfigDir(dir));
  });
  return (
    <Backdrop onCancel={onCancel}>
      <form className="modal" onSubmit={submit}>
        <div className="modal-head">
          <h2>配置目录</h2>
        </div>
        <label>
          绝对路径
          <input className="mono" value={dir} onChange={(e) => setDir(e.target.value)} placeholder="/Users/you/proxy/config" required autoFocus />
          <span className="form-hint">读取其中的 .yaml / .yml（Clash、Mihomo、Stash）和 .conf（Surge）文件。</span>
        </label>
        {error && <div className="banner error">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onCancel}>
            取消
          </button>
          <button type="submit" className="btn primary" disabled={saving}>
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </form>
    </Backdrop>
  );
}
