import { spawn } from 'node:child_process';
import { createServer, connect } from 'node:net';
import { explainSshFailure, runSsh, sshArgs } from './ssh.mjs';

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CF_HEADERS = ['-H', 'Referer: https://speed.cloudflare.com/', '-H', 'Origin: https://speed.cloudflare.com'];

const PRESETS = {
  apple: {
    pingUrl: 'https://mensura.cdn-apple.com/api/v1/gm/small',
    downUrl: 'https://mensura.cdn-apple.com/api/v1/gm/large',
    upUrl: 'https://mensura.cdn-apple.com/api/v1/gm/slurp',
    headers: [],
  },
  cloudflare: {
    pingUrl: 'https://speed.cloudflare.com/__down?bytes=0',
    downUrl: 'https://speed.cloudflare.com/__down?bytes=100000000',
    upUrl: 'https://speed.cloudflare.com/__up',
    headers: CF_HEADERS,
  },
};

function cleanCurlEnv() {
  const env = { ...process.env };
  for (const key of ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
    delete env[key];
  }
  return env;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function canConnect(port) {
  return new Promise((resolve) => {
    const sock = connect({ host: '127.0.0.1', port });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(300, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 打开临时本机 SSH SOCKS5 隧道（127.0.0.1:<port> -> server）。
 * 先确保 ControlMaster 已建立且不携带 -D，避免关闭隧道后端口残留在复用主连接上。
 */
async function openSshSocksTunnel(server, signal) {
  const checkArgs = sshArgs(server);
  const sepIdx = checkArgs.lastIndexOf('--');
  const masterCheck = [...checkArgs.slice(0, sepIdx), '-O', 'check', ...checkArgs.slice(sepIdx)];
  const hasMaster = await new Promise((resolve) => {
    const p = spawn('ssh', masterCheck, { stdio: 'ignore' });
    p.on('error', () => resolve(false));
    p.on('close', (code) => resolve(code === 0));
  });

  if (!hasMaster) {
    const warm = await runSsh(server, 'true', { timeoutMs: 25_000 });
    if (warm.code !== 0) {
      throw new Error(explainSshFailure(warm.code, warm.stderr));
    }
  }

  if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });

  const port = await findFreePort();
  const baseArgs = sshArgs(server);
  const idx = baseArgs.lastIndexOf('--');
  const tunnelArgs = [
    ...baseArgs.slice(0, idx),
    '-N',
    '-o',
    'ExitOnForwardFailure=yes',
    '-D',
    `127.0.0.1:${port}`,
    ...baseArgs.slice(idx),
  ];

  const child = spawn('ssh', tunnelArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
  const stderrChunks = [];
  child.stderr.on('data', (c) => stderrChunks.push(c));

  let exited = null;
  child.on('close', (code) => {
    exited = code ?? -1;
  });
  child.on('error', (err) => {
    exited = err;
  });

  const close = () => {
    if (exited === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  };
  const onAbort = () => close();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      if (exited !== null) {
        if (exited instanceof Error) throw exited;
        throw new Error(explainSshFailure(exited, Buffer.concat(stderrChunks).toString('utf8')));
      }
      if (await canConnect(port)) {
        return {
          proxyUrl: `socks5h://127.0.0.1:${port}`,
          close: () => {
            signal?.removeEventListener('abort', onAbort);
            close();
          },
        };
      }
      await sleep(60, signal);
    }
    throw new Error('建立本地 SSH 代理隧道超时');
  } catch (err) {
    signal?.removeEventListener('abort', onAbort);
    close();
    throw err;
  }
}

function runCurlCapture(args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'], env: cleanCurlEnv() });
    const out = [];
    const err = [];
    const onAbort = () => child.kill('SIGTERM');
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      reject(e);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

async function runMetaStage({ proxyUrl, preset, onEvent, signal }) {
  onEvent({ type: 'stage', stage: 'meta' });
  const cfTask = runCurlCapture(
    ['-fsSL', '--connect-timeout', '8', '--max-time', '8', '--proxy', proxyUrl, '-A', BROWSER_UA, ...CF_HEADERS, 'https://speed.cloudflare.com/meta'],
    signal,
  ).catch(() => null);
  const appleTask =
    preset === 'apple'
      ? runCurlCapture(
          ['-fsSL', '--connect-timeout', '8', '--max-time', '8', '--proxy', proxyUrl, '-A', BROWSER_UA, 'https://mensura.cdn-apple.com/api/v1/gm/config'],
          signal,
        ).catch(() => null)
      : Promise.resolve(null);

  const [cfRes, appleRes] = await Promise.all([cfTask, appleTask]);
  const meta = {};
  if (cfRes?.code === 0 && cfRes.stdout.trim().startsWith('{')) {
    try {
      Object.assign(meta, JSON.parse(cfRes.stdout));
    } catch {
      // ignore
    }
  }
  if (appleRes?.code === 0 && appleRes.stdout.trim().startsWith('{')) {
    try {
      const cfg = JSON.parse(appleRes.stdout);
      if (cfg.test_endpoint) meta.appleEndpoint = cfg.test_endpoint;
    } catch {
      // ignore
    }
  }
  if (Object.keys(meta).length > 0) {
    onEvent({ type: 'meta', data: meta });
  }
}

async function runLatencyStage({ proxyUrl, preset, pingUrl, headers, onEvent, signal }) {
  onEvent({ type: 'stage', stage: 'latency' });

  // 1 次预热建连 + 5 次同连接复用采样，测量端到端 1-RTT 延迟与抖动。
  const totalRuns = 6;
  const args = [];
  for (let i = 0; i < totalRuns; i += 1) {
    if (i > 0) args.push('--next');
    args.push('-sS', '--connect-timeout', '10', '--max-time', '15', '--proxy', proxyUrl, '-A', BROWSER_UA, ...headers);
    if (preset === 'custom') args.push('-I');
    args.push('-o', '/dev/null', '-w', '%{http_code} %{time_starttransfer}\n', pingUrl);
  }

  const samples = [];
  let lineIndex = 0;

  await new Promise((resolve, reject) => {
    const child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'], env: cleanCurlEnv() });
    const onAbort = () => child.kill('SIGTERM');
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const idx = lineIndex++;
        if (idx === 0) continue; // 跳过首次预热
        const [code, secStr] = line.split(/\s+/);
        const ms = Number((Number(secStr) * 1000).toFixed(1));
        if (/^[23]/.test(code) && Number.isFinite(ms) && ms > 0) {
          samples.push(ms);
          onEvent({ type: 'ping', index: idx, total: 5, ms, ok: true });
        } else {
          onEvent({ type: 'ping', index: idx, total: 5, ms: null, ok: false, code });
        }
      }
    });
    child.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      reject(e);
    });
    child.on('close', () => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      resolve();
    });
  });

  if (samples.length > 0) {
    const minMs = Number(Math.min(...samples).toFixed(1));
    const maxMs = Number(Math.max(...samples).toFixed(1));
    const avgMs = Number((samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(1));
    let jsum = 0;
    for (let i = 1; i < samples.length; i += 1) jsum += Math.abs(samples[i] - samples[i - 1]);
    const jitterMs = samples.length > 1 ? Number((jsum / (samples.length - 1)).toFixed(1)) : 0;
    onEvent({ type: 'latency', minMs, avgMs, maxMs, jitterMs, okCount: samples.length, total: 5 });
  } else {
    onEvent({ type: 'latency', minMs: null, avgMs: null, maxMs: null, jitterMs: null, okCount: 0, total: 5 });
  }
}

/**
 * 与 Surge Proxy Diagnostics 一致：多并发定时下载（默认 Concurrency: 4, Duration: 10s），
 * 记录每秒速率桶并计算 Avg / Median。
 */
async function runTimedDownloadStage({ proxyUrl, downUrl, headers, durationSec, concurrency, onEvent, signal }) {
  const durationMs = durationSec * 1000;
  onEvent({ type: 'stage', stage: 'download', durationSec, concurrency });

  const workers = new Set();
  const env = cleanCurlEnv();
  const args = ['-fsSL', '--connect-timeout', '10', '--max-time', String(durationSec + 5), '--proxy', proxyUrl, '-A', BROWSER_UA, ...headers, downUrl];

  let totalBytes = 0;
  let lastError = '';
  let finished = false;
  const startedAt = performance.now();
  let lastTickT = startedAt;
  let lastTickBytes = 0;
  let lastSecT = startedAt;
  let lastSecBytes = 0;
  const secBucketsMbps = [];

  const killAll = () => {
    for (const child of workers) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  };

  const spawnWorker = () => {
    if (finished || signal?.aborted) return;
    const child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    workers.add(child);
    const errChunks = [];
    child.stdout.on('data', (chunk) => {
      if (!finished) totalBytes += chunk.length;
    });
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('close', (code) => {
      workers.delete(child);
      if (finished || signal?.aborted) return;
      if (code !== 0) {
        const msg = Buffer.concat(errChunks).toString('utf8').trim();
        if (msg) lastError = msg;
      } else if (performance.now() - startedAt < durationMs - 200) {
        // 单次请求提前下完时继续补充连接，保证跑满设定时长
        spawnWorker();
      }
    });
  };

  await new Promise((resolve, reject) => {
    const onAbort = () => {
      finished = true;
      clearInterval(ticker);
      clearTimeout(stopTimer);
      killAll();
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    for (let i = 0; i < concurrency; i += 1) spawnWorker();

    const ticker = setInterval(() => {
      const now = performance.now();
      const elapsedSec = (now - startedAt) / 1000;
      const dt = (now - lastTickT) / 1000;
      const mbps = elapsedSec > 0 ? (totalBytes * 8) / (elapsedSec * 1_000_000) : 0;
      const instantMbps = dt > 0 ? ((totalBytes - lastTickBytes) * 8) / (dt * 1_000_000) : 0;
      lastTickT = now;
      lastTickBytes = totalBytes;

      if (now - lastSecT >= 980) {
        const secDt = (now - lastSecT) / 1000;
        secBucketsMbps.push(((totalBytes - lastSecBytes) * 8) / (secDt * 1_000_000));
        lastSecT = now;
        lastSecBytes = totalBytes;
      }

      onEvent({
        type: 'download_progress',
        bytes: totalBytes,
        elapsedMs: Math.round(now - startedAt),
        durationMs,
        mbps: Number(mbps.toFixed(2)),
        instantMbps: Number(instantMbps.toFixed(2)),
      });
    }, 250);

    const stopTimer = setTimeout(() => {
      finished = true;
      clearInterval(ticker);
      signal?.removeEventListener('abort', onAbort);
      const now = performance.now();
      if (now - lastSecT >= 400) {
        const secDt = (now - lastSecT) / 1000;
        secBucketsMbps.push(((totalBytes - lastSecBytes) * 8) / (secDt * 1_000_000));
      }
      killAll();
      resolve();
    }, durationMs);
  });

  const elapsedSec = Math.max((performance.now() - startedAt) / 1000, 0.001);
  if (totalBytes === 0) {
    onEvent({ type: 'error', stage: 'download', message: lastError || '下载测速未收到数据' });
    return;
  }
  const mbps = (totalBytes * 8) / (elapsedSec * 1_000_000);
  const medianMbps = secBucketsMbps.length > 0 ? median(secBucketsMbps) : mbps;
  const mbs = totalBytes / (elapsedSec * 1_000_000);
  onEvent({
    type: 'download',
    bytes: totalBytes,
    elapsedMs: Math.round(elapsedSec * 1000),
    mbps: Number(mbps.toFixed(2)),
    medianMbps: Number(medianMbps.toFixed(2)),
    mbs: Number(mbs.toFixed(2)),
  });
}

/**
 * 与 Surge Proxy Diagnostics 一致：多并发定时上传（默认 Concurrency: 4, Duration: 10s）。
 * 每个并发流通过单次大 Content-Length POST 持续泵送数据并在定时结束时中止，
 * 使用 curl stdin 背压感知真实出站吞吐量。
 */
async function runTimedUploadStage({ proxyUrl, upUrl, headers, durationSec, concurrency, onEvent, signal }) {
  const durationMs = durationSec * 1000;
  onEvent({ type: 'stage', stage: 'upload', durationSec, concurrency });

  const perReqBytes = 100_000_000;
  const block = Buffer.alloc(32768);
  const workers = new Set();
  const env = cleanCurlEnv();
  const args = [
    '-fsS',
    '--connect-timeout',
    '10',
    '--max-time',
    String(durationSec + 5),
    '--proxy',
    proxyUrl,
    '-A',
    BROWSER_UA,
    ...headers,
    '-X',
    'POST',
    '-H',
    'Expect:',
    '-H',
    'Content-Type: application/octet-stream',
    '-H',
    `Content-Length: ${perReqBytes}`,
    '-T',
    '-',
    '-o',
    '/dev/null',
    upUrl,
  ];

  // 丢弃首个 1 秒内的内核管道预填充字节，避免虚高，后续每个采样窗口都是稳定真实吞吐
  let totalBytes = 0;
  let warmDone = false;
  let warmBytes = 0;
  let lastError = '';
  let finished = false;
  const startedAt = performance.now();
  let measureStart = startedAt;
  let lastTickT = startedAt;
  let lastTickBytes = 0;
  let lastSecT = startedAt;
  let lastSecBytes = 0;
  const secBucketsMbps = [];

  const killAll = () => {
    for (const child of workers) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  };

  const spawnWorker = () => {
    if (finished || signal?.aborted) return;
    const child = spawn('curl', args, { stdio: ['pipe', 'ignore', 'pipe'], env });
    workers.add(child);
    const errChunks = [];
    child.stderr.on('data', (c) => errChunks.push(c));
    child.stdin.on('error', () => {});

    let reqSent = 0;
    const pump = () => {
      while (!finished && !signal?.aborted && reqSent < perReqBytes && !child.stdin.destroyed) {
        const n = Math.min(block.length, perReqBytes - reqSent);
        const ok = child.stdin.write(n === block.length ? block : block.subarray(0, n));
        reqSent += n;
        if (warmDone) totalBytes += n;
        else warmBytes += n;
        if (!ok) {
          child.stdin.once('drain', pump);
          return;
        }
      }
      if (reqSent >= perReqBytes && !child.stdin.destroyed) {
        child.stdin.end();
      }
    };
    pump();

    child.on('close', (code) => {
      workers.delete(child);
      if (finished || signal?.aborted) return;
      if (code !== 0) {
        const msg = Buffer.concat(errChunks).toString('utf8').trim();
        if (msg) lastError = msg;
      } else if (performance.now() - startedAt < durationMs - 200) {
        spawnWorker();
      }
    });
  };

  await new Promise((resolve, reject) => {
    const onAbort = () => {
      finished = true;
      clearInterval(ticker);
      clearTimeout(stopTimer);
      killAll();
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    for (let i = 0; i < concurrency; i += 1) spawnWorker();

    const ticker = setInterval(() => {
      const now = performance.now();
      if (!warmDone && now - startedAt >= 800) {
        warmDone = true;
        measureStart = now;
        lastTickT = now;
        lastTickBytes = 0;
        lastSecT = now;
        lastSecBytes = 0;
        return;
      }
      if (!warmDone) {
        onEvent({
          type: 'upload_progress',
          bytes: warmBytes,
          elapsedMs: Math.round(now - startedAt),
          durationMs,
          mbps: 0,
          instantMbps: 0,
        });
        return;
      }

      const measureSec = Math.max((now - measureStart) / 1000, 0.001);
      const dt = Math.max((now - lastTickT) / 1000, 0.001);
      const mbps = (totalBytes * 8) / (measureSec * 1_000_000);
      const instantMbps = ((totalBytes - lastTickBytes) * 8) / (dt * 1_000_000);
      lastTickT = now;
      lastTickBytes = totalBytes;

      if (now - lastSecT >= 980) {
        const secDt = (now - lastSecT) / 1000;
        secBucketsMbps.push(((totalBytes - lastSecBytes) * 8) / (secDt * 1_000_000));
        lastSecT = now;
        lastSecBytes = totalBytes;
      }

      onEvent({
        type: 'upload_progress',
        bytes: totalBytes + warmBytes,
        elapsedMs: Math.round(now - startedAt),
        durationMs,
        mbps: Number(mbps.toFixed(2)),
        instantMbps: Number(instantMbps.toFixed(2)),
      });
    }, 250);

    const stopTimer = setTimeout(() => {
      finished = true;
      clearInterval(ticker);
      signal?.removeEventListener('abort', onAbort);
      const now = performance.now();
      if (warmDone && now - lastSecT >= 400) {
        const secDt = (now - lastSecT) / 1000;
        secBucketsMbps.push(((totalBytes - lastSecBytes) * 8) / (secDt * 1_000_000));
      }
      killAll();
      resolve();
    }, durationMs);
  });

  const measureSec = Math.max((performance.now() - measureStart) / 1000, 0.001);
  const effectiveBytes = warmDone ? totalBytes : warmBytes;
  if (effectiveBytes === 0) {
    onEvent({ type: 'error', stage: 'upload', message: lastError || '上传测速失败' });
    return;
  }
  const mbps = (effectiveBytes * 8) / (measureSec * 1_000_000);
  const medianMbps = secBucketsMbps.length > 0 ? median(secBucketsMbps) : mbps;
  const mbs = effectiveBytes / (measureSec * 1_000_000);
  onEvent({
    type: 'upload',
    bytes: effectiveBytes + (warmDone ? warmBytes : 0),
    elapsedMs: Math.round(performance.now() - startedAt),
    mbps: Number(mbps.toFixed(2)),
    medianMbps: Number(medianMbps.toFixed(2)),
    mbs: Number(mbs.toFixed(2)),
  });
}

/**
 * 端到端代理测速：本机 -> SSH SOCKS5 隧道 -> 目标服务器 -> Apple CDN（Surge 默认）/ Cloudflare / 自定义 URL。
 */
export async function runLocalProxySpeedtest(server, { preset = 'apple', durationSec = 10, concurrency = 4, url = '', onEvent, signal }) {
  const cfg =
    preset === 'custom'
      ? { pingUrl: url, downUrl: url, upUrl: '', headers: [] }
      : PRESETS[preset] || PRESETS.apple;

  onEvent({ type: 'start', mode: 'proxy', preset, durationSec, concurrency, url: cfg.downUrl });
  onEvent({ type: 'stage', stage: 'tunnel' });

  const tunnel = await openSshSocksTunnel(server, signal);
  try {
    await runMetaStage({ proxyUrl: tunnel.proxyUrl, preset, onEvent, signal });
    await runLatencyStage({ proxyUrl: tunnel.proxyUrl, preset, pingUrl: cfg.pingUrl, headers: cfg.headers, onEvent, signal });
    await runTimedDownloadStage({
      proxyUrl: tunnel.proxyUrl,
      downUrl: cfg.downUrl,
      headers: cfg.headers,
      durationSec,
      concurrency,
      onEvent,
      signal,
    });
    if (cfg.upUrl) {
      await runTimedUploadStage({
        proxyUrl: tunnel.proxyUrl,
        upUrl: cfg.upUrl,
        headers: cfg.headers,
        durationSec,
        concurrency,
        onEvent,
        signal,
      });
    }
    onEvent({ type: 'done' });
  } finally {
    tunnel.close();
  }
}
