import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { runSpeedtest } from '../api.js';
import Icon from './Icon.jsx';

const DURATIONS = [
  { label: '5s', durationSec: 5 },
  { label: '10s', durationSec: 10 },
  { label: '15s', durationSec: 15 },
];

const PRESET_LABELS = {
  apple: 'Apple CDN（Surge 默认）',
  cloudflare: 'Cloudflare',
  custom: '自定义 URL',
};

const STAGE_LABELS = {
  idle: '就绪',
  tunnel: '正在建立本机到服务器的加密隧道…',
  meta: '正在识别出口节点…',
  latency: '正在测量端到端延迟与抖动…',
  download: '正在进行 4 并发下载测速…',
  upload: '正在进行 4 并发上传测速…',
  done: '测速完成',
  aborted: '已停止测速',
  error: '测速出错',
};

function formatMbps(v) {
  if (v == null || Number.isNaN(v)) return '—';
  if (v >= 100) return v.toFixed(0);
  if (v >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

function formatMBs(mbps) {
  if (mbps == null || Number.isNaN(mbps)) return '';
  return `${(mbps / 8).toFixed(2)} MB/s`;
}

function Sparkline({ samples, tone = 'down' }) {
  if (samples.length < 2) {
    return (
      <div className="speed-chart-empty">
        <span>{samples.length === 1 ? `${formatMbps(samples[0])} Mbps` : '等待采样数据…'}</span>
      </div>
    );
  }
  const w = 520;
  const h = 84;
  const padY = 8;
  const padX = 6;
  const max = Math.max(...samples, 1) * 1.15;
  const pts = samples.map((v, i) => {
    const x = padX + (i / (samples.length - 1)) * (w - padX * 2);
    const y = h - padY - (v / max) * (h - padY * 2);
    return [x, y];
  });
  const line = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${line} L${pts[pts.length - 1][0].toFixed(1)},${h - padY} L${pts[0][0].toFixed(1)},${h - padY} Z`;
  const [lastX, lastY] = pts[pts.length - 1];
  const gradId = `speed-grad-${tone}`;

  return (
    <svg className={`speed-svg tone-${tone}`} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.26" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0.01" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gradId})`} />
      <path d={line} fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={lastX} cy={lastY} r="3.6" fill="currentColor" />
    </svg>
  );
}

function formatMeta(meta) {
  if (!meta) return '';
  const colo = typeof meta.colo === 'string' ? meta.colo : meta.colo?.iata;
  const city = meta.city || (typeof meta.colo === 'object' ? meta.colo?.city : '');
  const country = meta.country || (typeof meta.colo === 'object' ? meta.colo?.cca2 : '');
  return [
    meta.appleEndpoint && meta.appleEndpoint.split('.')[0],
    colo && `PoP ${colo}`,
    city && `${city}${country ? `, ${country}` : ''}`,
    meta.asOrganization,
  ]
    .filter(Boolean)
    .join(' · ');
}

const INITIAL_STATE = {
  stage: 'idle',
  actualMode: null,
  meta: null,
  pings: [],
  latency: null,
  download: null,
  downloadProgress: null,
  downloadSamples: [],
  upload: null,
  uploadProgress: null,
  uploadSamples: [],
  errors: [],
};

export default function SpeedTestModal({ server, onClose }) {
  const [mode, setMode] = useState('proxy'); // 'proxy' (本机->服务器->目标) | 'direct' (服务器直连)
  const [preset, setPreset] = useState('apple'); // 'apple' (Surge 默认) | 'cloudflare' | 'custom'
  const [durationSec, setDurationSec] = useState(10); // Surge 默认 10s, 4 并发
  const [customUrl, setCustomUrl] = useState('');
  const [chartView, setChartView] = useState('auto'); // 'auto' | 'down' | 'up'
  const [running, setRunning] = useState(false);
  const [state, setState] = useState(INITIAL_STATE);
  const abortRef = useRef(null);
  const startedOnce = useRef(false);

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const start = useCallback(
    async (optsOverride) => {
      stop();
      const useMode = optsOverride?.mode ?? mode;
      const usePreset = optsOverride?.preset ?? preset;
      const useDuration = optsOverride?.durationSec ?? durationSec;
      const url = usePreset === 'custom' ? (optsOverride?.customUrl ?? customUrl).trim() : '';
      if (usePreset === 'custom' && !url) {
        setState({ ...INITIAL_STATE, stage: 'error', errors: ['请填写自定义测速文件 URL'] });
        return;
      }

      const ac = new AbortController();
      abortRef.current = ac;
      setRunning(true);
      setChartView('auto');
      setState({
        ...INITIAL_STATE,
        stage: useMode === 'proxy' ? 'tunnel' : 'meta',
      });

      try {
        await runSpeedtest(
          server.id,
          {
            mode: useMode,
            preset: usePreset,
            durationSec: useDuration,
            concurrency: 4,
            url,
          },
          (ev) => {
            setState((prev) => {
              switch (ev.type) {
                case 'start':
                  return { ...prev, actualMode: ev.mode || 'direct' };
                case 'stage':
                  return { ...prev, stage: ev.stage };
                case 'meta':
                  return { ...prev, meta: ev.data || null };
                case 'ping':
                  return { ...prev, pings: [...prev.pings, ev] };
                case 'latency':
                  return { ...prev, latency: ev };
                case 'download_progress':
                  return {
                    ...prev,
                    downloadProgress: ev,
                    downloadSamples: [...prev.downloadSamples.slice(-79), ev.instantMbps ?? ev.mbps ?? 0],
                  };
                case 'download':
                  return {
                    ...prev,
                    download: ev,
                    downloadProgress: { bytes: ev.bytes, elapsedMs: ev.elapsedMs, durationMs: ev.elapsedMs, mbps: ev.mbps },
                    downloadSamples:
                      prev.downloadSamples.length > 0 ? [...prev.downloadSamples, ev.mbps] : [ev.mbps, ev.mbps],
                  };
                case 'upload_progress':
                  return {
                    ...prev,
                    uploadProgress: ev,
                    uploadSamples: [...prev.uploadSamples.slice(-79), ev.instantMbps ?? ev.mbps ?? 0],
                  };
                case 'upload':
                  return {
                    ...prev,
                    upload: ev,
                    uploadProgress: { bytes: ev.bytes, elapsedMs: ev.elapsedMs, durationMs: ev.elapsedMs, mbps: ev.mbps },
                    uploadSamples:
                      prev.uploadSamples.length > 0 ? [...prev.uploadSamples, ev.mbps] : [ev.mbps, ev.mbps],
                  };
                case 'error':
                  return { ...prev, errors: [...prev.errors, ev.message || '测速失败'] };
                case 'done':
                  return { ...prev, stage: prev.errors.length && !prev.download ? 'error' : 'done' };
                default:
                  return prev;
              }
            });
          },
          ac.signal,
        );
      } catch (err) {
        if (err.name === 'AbortError') {
          setState((prev) => ({ ...prev, stage: 'aborted' }));
        } else {
          setState((prev) => ({ ...prev, stage: 'error', errors: [...prev.errors, err.message] }));
        }
      } finally {
        if (abortRef.current === ac) abortRef.current = null;
        setRunning(false);
      }
    },
    [customUrl, durationSec, mode, preset, server.id, stop],
  );

  // 打开弹窗时自动以 Apple CDN（Surge Proxy Diagnostics 默认：4 并发 / 10s）开始测速
  useEffect(() => {
    if (startedOnce.current) return;
    startedOnce.current = true;
    start();
  }, [start]);

  useEffect(() => () => stop(), [stop]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        stop();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, stop]);

  const dlMbps = state.download?.mbps ?? state.downloadProgress?.mbps ?? null;
  const dlPct = state.download
    ? 100
    : state.downloadProgress?.durationMs
      ? Math.min(100, Math.round((state.downloadProgress.elapsedMs / state.downloadProgress.durationMs) * 100))
      : state.downloadProgress?.targetBytes
        ? Math.min(100, Math.round((state.downloadProgress.bytes / state.downloadProgress.targetBytes) * 100))
        : 0;

  const ulSkipped = preset === 'custom' || (mode === 'direct' && preset !== 'cloudflare');
  const ulMbps = state.upload?.mbps ?? state.uploadProgress?.mbps ?? null;
  const ulPct = state.upload
    ? 100
    : state.uploadProgress?.durationMs
      ? Math.min(100, Math.round((state.uploadProgress.elapsedMs / state.uploadProgress.durationMs) * 100))
      : state.uploadProgress?.targetBytes
        ? Math.min(100, Math.round((state.uploadProgress.bytes / state.uploadProgress.targetBytes) * 100))
        : 0;

  const autoTone =
    state.stage === 'upload'
      ? 'up'
      : state.downloadSamples.length > 0
        ? 'down'
        : state.uploadSamples.length > 0
          ? 'up'
          : 'down';
  const activeChartTone = chartView === 'auto' ? autoTone : chartView;
  const activeSamples = activeChartTone === 'up' ? state.uploadSamples : state.downloadSamples;
  const peakMbps = activeSamples.length > 0 ? Math.max(...activeSamples) : null;
  const pingMax = Math.max(...state.pings.map((p) => p.ms || 0), 1);
  const metaText = formatMeta(state.meta);
  const staleBackend = mode === 'proxy' && state.actualMode === 'direct';

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          stop();
          onClose();
        }
      }}
    >
      <div className="modal speed-modal" role="dialog" aria-modal="true" aria-label="服务器测速">
        <div className="modal-head">
          <div className="speed-head-title">
            <span className="speed-badge-icon" aria-hidden="true">
              <Icon name="gauge" size={19} />
            </span>
            <div>
              <h2>代理测速</h2>
              <p className="action-target mono">
                {mode === 'proxy' ? `本机 → ${server.name} → ` : `${server.name} 直连 → `}
                {PRESET_LABELS[preset]} · 4 并发 {durationSec}s
              </p>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn ghost"
            onClick={() => {
              stop();
              onClose();
            }}
            aria-label="关闭"
          >
            <Icon name="close" />
          </button>
        </div>

        <div className="speed-controls">
          <div className="speed-preset" role="group" aria-label="测速链路">
            <button
              type="button"
              className={mode === 'proxy' ? 'active' : ''}
              disabled={running}
              onClick={() => setMode('proxy')}
              title="从本机经由目标服务器转发到测速节点（真实代理体验）"
            >
              本机 → 服务器 → 目标
            </button>
            <button
              type="button"
              className={mode === 'direct' ? 'active' : ''}
              disabled={running}
              onClick={() => setMode('direct')}
              title="从服务器直接访问测速节点（测试机房出口带宽）"
            >
              服务器直连
            </button>
          </div>

          {mode === 'proxy' && (
            <div className="speed-sizes" role="group" aria-label="测速时长">
              {DURATIONS.map((d) => (
                <button
                  key={d.label}
                  type="button"
                  className={durationSec === d.durationSec ? 'active' : ''}
                  disabled={running}
                  onClick={() => setDurationSec(d.durationSec)}
                >
                  {d.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="speed-controls-sub">
          <div className="speed-preset" role="group" aria-label="测速源">
            <button
              type="button"
              className={preset === 'apple' ? 'active' : ''}
              disabled={running}
              onClick={() => setPreset('apple')}
            >
              Apple CDN（Surge 默认）
            </button>
            <button
              type="button"
              className={preset === 'cloudflare' ? 'active' : ''}
              disabled={running}
              onClick={() => setPreset('cloudflare')}
            >
              Cloudflare
            </button>
            <button
              type="button"
              className={preset === 'custom' ? 'active' : ''}
              disabled={running}
              onClick={() => setPreset('custom')}
            >
              自定义 URL
            </button>
          </div>
        </div>

        {preset === 'custom' && (
          <input
            className="search"
            type="url"
            value={customUrl}
            disabled={running}
            onChange={(e) => setCustomUrl(e.target.value)}
            placeholder="例如 https://mensura.cdn-apple.com/api/v1/gm/large 或 https://speed.cloudflare.com/__down?bytes=100000000"
          />
        )}

        {staleBackend && (
          <div className="callout callout-warn">
            <Icon name="shield" size={16} />
            <span>检测到本地控制台后端仍是旧进程，本次实际走了「服务器直连」。请在终端重启 <code>npm start</code> 以启用「本机 → 服务器 → 目标」端到端测速。</span>
          </div>
        )}

        <div className={`speed-status-bar stage-${state.stage}`}>
          {running ? <span className="loader" /> : <span className={`dot dot-${state.stage === 'error' ? 'down' : state.stage === 'done' ? 'up' : 'warn'}`} />}
          <span className="speed-stage-text">{STAGE_LABELS[state.stage] || '测速中…'}</span>
          {metaText && <span className="speed-meta mono">{metaText}</span>}
        </div>

        <div className="speed-cards">
          <div className={`speed-card ${state.stage === 'latency' ? 'is-active' : ''}`}>
            <div className="speed-card-label">
              <span>延迟 / 抖动</span>
              {state.latency?.jitterMs != null && <span className="mono">±{state.latency.jitterMs} ms</span>}
            </div>
            <div className="speed-card-value">
              <span className="speed-num">{state.latency?.avgMs != null ? state.latency.avgMs.toFixed(1) : '—'}</span>
              <span className="speed-unit">ms</span>
            </div>
            <div className="speed-pings" aria-label="延迟采样">
              {[0, 1, 2, 3, 4].map((idx) => {
                const p = state.pings[idx];
                const hPct = p?.ok && p.ms != null ? Math.max(18, Math.round((p.ms / pingMax) * 100)) : 12;
                return (
                  <span
                    key={idx}
                    className={`ping-bar ${p ? (p.ok ? 'ok' : 'fail') : ''}`}
                    style={{ '--h': `${hPct}%` }}
                    title={p ? (p.ok ? `${p.ms} ms` : '超时/失败') : '等待中'}
                  />
                );
              })}
            </div>
          </div>

          <div className={`speed-card ${state.stage === 'download' ? 'is-active' : ''}`}>
            <div className="speed-card-label">
              <span>
                <Icon name="arrowDown" size={13} /> 下载速度
              </span>
              <span className="mono">
                {state.download?.medianMbps != null ? `中位 ${formatMbps(state.download.medianMbps)}` : formatMBs(dlMbps)}
              </span>
            </div>
            <div className="speed-card-value">
              <span className="speed-num accent">{formatMbps(dlMbps)}</span>
              <span className="speed-unit">Mbps</span>
            </div>
            <div className="speed-progress">
              <span style={{ width: `${dlPct}%` }} />
            </div>
          </div>

          <div className={`speed-card ${state.stage === 'upload' ? 'is-active' : ''}`}>
            <div className="speed-card-label">
              <span>
                <Icon name="arrowUp" size={13} /> 上传速度
              </span>
              <span className="mono">
                {ulSkipped
                  ? '已跳过'
                  : state.upload?.medianMbps != null
                    ? `中位 ${formatMbps(state.upload.medianMbps)}`
                    : formatMBs(ulMbps)}
              </span>
            </div>
            <div className="speed-card-value">
              <span className="speed-num up">{ulSkipped ? '—' : formatMbps(ulMbps)}</span>
              <span className="speed-unit">Mbps</span>
            </div>
            <div className="speed-progress up">
              <span style={{ width: `${ulSkipped ? 0 : ulPct}%` }} />
            </div>
          </div>
        </div>

        <div className="speed-chart-box">
          <div className="speed-chart-head">
            <div className="speed-chart-tabs">
              <button
                type="button"
                className={activeChartTone === 'down' ? 'active' : ''}
                onClick={() => setChartView('down')}
              >
                下载曲线
              </button>
              {!ulSkipped && (
                <button
                  type="button"
                  className={activeChartTone === 'up' ? 'active' : ''}
                  onClick={() => setChartView('up')}
                >
                  上传曲线
                </button>
              )}
            </div>
            <span className="mono muted">
              {peakMbps != null && `峰值 ${formatMbps(peakMbps)} Mbps`}
              {peakMbps != null && state.meta?.clientIp && ' · '}
              {state.meta?.clientIp && `出口 ${state.meta.clientIp}`}
            </span>
          </div>
          <Sparkline samples={activeSamples} tone={activeChartTone} />
        </div>

        {state.errors.length > 0 && (
          <div className="banner error">
            <Icon name="shield" size={16} />
            <span>{state.errors[state.errors.length - 1]}</span>
          </div>
        )}

        <div className="modal-actions">
          <span className="muted small grow">
            {mode === 'proxy'
              ? `经由 ${server.name} 代理转发访问 ${preset === 'apple' ? 'mensura.cdn-apple.com/api/v1/gm/large' : preset === 'cloudflare' ? 'speed.cloudflare.com' : '目标地址'}`
              : `从 ${server.name} 直连 ${preset === 'apple' ? 'mensura.cdn-apple.com' : preset === 'cloudflare' ? 'speed.cloudflare.com' : '目标地址'}`}
          </span>
          {running ? (
            <button type="button" className="btn danger-solid" onClick={stop}>
              <Icon name="stop" size={14} />
              停止
            </button>
          ) : (
            <button type="button" className="btn primary" onClick={() => start()}>
              <Icon name="refresh" size={14} />
              重新测速
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
