'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const url = require('url');
const fetch = require('node-fetch');
const bridge = require('../../household/bridge');

const STATUS_HOST = '127.0.0.1';
const STATUS_PORT = Number(process.env.HOUSEHOLD_STATUS_PORT || 18102);
const EXPECTED_HOST = STATUS_HOST + ':' + STATUS_PORT;
const SERVICE_VERSION = '2.2.0';

function compareVersions(a, b) {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

function isLoopbackAddr(addr) {
  const clean = String(addr || '').replace(/^::ffff:/, '');
  return clean === '127.0.0.1' || clean === '::1';
}

let statusServer, timer, proxyMod, proxyInstance;
let playerState = 'waiting', playerError = '', lastPlayerAttempt = 0;
let initError = '', setupDone = false, statusError = '', lastStatusAttempt = 0, statusListening = false;
let statusHits = 0, lastStatusOrigin = '', launcherError = '';
let lastHeartbeat = 0, handoffRetries = 0, handoffInProgress = false;
const startedAt = Date.now();

function maybeEnsurePlayer() {
  if (initError || handoffInProgress || playerState === 'ready') return;
  if (fs.existsSync('/usr/apps/com.samsung.tv.cobalt') || bridge.launchStatus().state === 'ready') {
    ensurePlayer();
  }
}

function ensurePlayer() {
  if (playerState === 'ready' || playerState === 'starting') return;
  if (playerState === 'failed' && Date.now() - lastPlayerAttempt < 5000) return;
  playerState = 'starting';
  playerError = '';
  lastPlayerAttempt = Date.now();
  let proxyListening = false;
  let mitmReady = false;
  const syncReady = () => {
    if (proxyListening && mitmReady && playerState === 'starting') {
      playerState = 'ready';
    }
  };
  try {
    proxyMod = require('./utils/cobaltProxyServer');
    const proxy = proxyMod({
      prepare: () => {
        if (!require('./utils/cobaltSetup')()) throw Error('Cobalt setup failed');
      },
      getPlayerState: () => playerState
    });
    proxyInstance = proxy;
    if (proxy.listening) proxyListening = true;
    proxy.once('listening', () => {
      proxyListening = true;
      syncReady();
    });
    proxy.once('mitmReady', () => {
      mitmReady = true;
      syncReady();
    });
    proxy.once('mitmError', (err) => {
      playerState = 'failed';
      playerError = (err && (err.code || err.message)) || 'mitm setup error';
      if (proxyInstance === proxy) {
        proxyInstance = null;
        try { proxy.close(); } catch (_) {}
      }
    });
    proxy.once('close', () => {
      if (proxyInstance === proxy) {
        proxyInstance = null;
        if (playerState === 'ready' || playerState === 'starting') playerState = 'waiting';
      }
    });
    proxy.on('error', (err) => {
      const code = err && err.code;
      if (proxyInstance === proxy) {
        proxyInstance = null;
        try { proxy.close(); } catch (_) {}
      }
      if (code === 'EADDRINUSE') {
        // Older service may still be releasing :18101 during /household-shutdown handoff.
        playerState = 'waiting';
        playerError = '';
        lastPlayerAttempt = 0;
        return;
      }
      playerState = 'failed';
      playerError = (err && (code || err.message)) || 'proxy error';
    });
  } catch (err) {
    playerState = 'failed';
    playerError = (err && (err.code || err.message)) || 'player setup error';
  }
}

function currentStatus() {
  if (initError) {
    return {
      state: 'waiting',
      version: SERVICE_VERSION,
      message: 'Household service setup failed: ' + initError,
      runtime: process.version
    };
  }
  const status = bridge.launchStatus();
  if (status.state === 'ready' && playerState !== 'ready') {
    ensurePlayer();
    return {
      state: 'waiting',
      version: SERVICE_VERSION,
      message: playerState === 'failed'
        ? 'Paired, but the player service could not start (' + (playerError || 'check Partner signing') + '). Reopen the app.'
        : 'Preparing Household Player…',
      runtime: process.version,
      playerState,
      playerError,
      proxy: proxyMod && proxyMod.telemetry ? proxyMod.telemetry : null,
      browser: typeof bridge.diag === 'function' ? bridge.diag() : null
    };
  }
  return {
    state: status.state,
    version: SERVICE_VERSION,
    message: status.message,
    code: status.code,
    runtime: process.version,
    playerState,
    playerError,
    proxy: proxyMod && proxyMod.telemetry ? proxyMod.telemetry : null,
    browser: typeof bridge.diag === 'function' ? bridge.diag() : null
  };
}

function handleStatusRequest(req, res) {
  if (req.headers.host !== EXPECTED_HOST) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('{"error":"forbidden"}');
  }
  const origin = req.headers.origin || '';
  const allowedOrigin = !origin || origin === 'null' || origin === 'file://' || /^app:\/\//i.test(origin) || /^widget:\/\//i.test(origin);
  if (!allowedOrigin) {
    lastStatusOrigin = 'rejected:' + origin.slice(0, 64);
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('{"error":"forbidden"}');
  }
  const parsed = url.parse(req.url, true);
  if (parsed.pathname === '/household-shutdown') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('{"error":"method_not_allowed"}');
    }
    const reqVersion = String(req.headers['x-household-version'] || '');
    if (origin || !isLoopbackAddr(req.socket && req.socket.remoteAddress) ||
        compareVersions(reqVersion, SERVICE_VERSION) <= 0) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('{"error":"forbidden"}');
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'close' });
    res.end(JSON.stringify({ ok: true, shuttingDown: true, from: SERVICE_VERSION, to: reqVersion }));
    setTimeout(() => {
      onStop();
      if (process.env.HOUSEHOLD_NO_EXIT !== '1') {
        try { process.exit(0); } catch (_) {}
      }
    }, 25);
    return;
  }
  if (parsed.pathname !== '/household-status') {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('{"error":"not_found"}');
  }
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Private-Network': 'true'
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, headers);
    return res.end();
  }
  if (req.method !== 'GET') {
    res.writeHead(405, headers);
    return res.end('{"error":"method_not_allowed"}');
  }
  if (parsed.query && parsed.query.event === 'launch_err') {
    launcherError = String(parsed.query.msg || 'launch_err').replace(/[^\x20-\x7e]/g, '').slice(0, 160);
    if (typeof bridge.touch === 'function') bridge.touch();
    res.writeHead(200, headers);
    return res.end('{"ok":true}');
  }
  statusHits++;
  lastStatusOrigin = origin || 'none';
  res.writeHead(200, headers);
  res.end(JSON.stringify(currentStatus()));
}

function yieldToExistingService() {
  handoffInProgress = false;
  onStop();
  if (process.env.HOUSEHOLD_NO_EXIT !== '1') {
    try { process.exit(0); } catch (_) {}
  }
}

function tryVersionHandoff() {
  if (handoffInProgress) return;
  if (handoffRetries >= 4) return yieldToExistingService();
  handoffInProgress = true;
  handoffRetries++;
  const statusReq = http.request({
    host: STATUS_HOST,
    port: STATUS_PORT,
    path: '/household-status',
    method: 'GET',
    headers: { Host: EXPECTED_HOST, Connection: 'close' },
    timeout: 1500
  }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => {
      let peerVersion = '';
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        peerVersion = parsed && parsed.version ? String(parsed.version) : '';
      } catch (_) {}
      if (!peerVersion || compareVersions(SERVICE_VERSION, peerVersion) <= 0) {
        return yieldToExistingService();
      }
      const shutReq = http.request({
        host: STATUS_HOST,
        port: STATUS_PORT,
        path: '/household-shutdown',
        method: 'POST',
        headers: { Host: EXPECTED_HOST, 'X-Household-Version': SERVICE_VERSION, Connection: 'close' },
        timeout: 1500
      }, (shutRes) => {
        shutRes.resume();
        if (shutRes.statusCode !== 200) {
          return yieldToExistingService();
        }
        // Keep the timer ref'd so the process does not exit before re-binding.
        setTimeout(() => {
          handoffInProgress = false;
          startStatusServer(true);
        }, 300);
      });
      shutReq.on('error', yieldToExistingService);
      shutReq.on('timeout', () => { try { shutReq.destroy(); } catch (_) {} yieldToExistingService(); });
      shutReq.end();
    });
  });
  statusReq.on('error', yieldToExistingService);
  statusReq.on('timeout', () => { try { statusReq.destroy(); } catch (_) {} yieldToExistingService(); });
  statusReq.end();
}

function startStatusServer(bypassCooldown) {
  if (statusServer || handoffInProgress) return;
  if (!bypassCooldown && lastStatusAttempt && Date.now() - lastStatusAttempt < 5000) return;
  lastStatusAttempt = Date.now();
  statusError = '';
  const srv = http.createServer(handleStatusRequest);
  statusServer = srv;
  srv.once('listening', () => {
    if (statusServer !== srv) return;
    statusListening = true;
    statusError = '';
    handoffRetries = 0;
    maybeEnsurePlayer();
  });
  srv.once('close', () => {
    if (statusServer === srv) {
      statusServer = null;
      statusListening = false;
    }
  });
  srv.on('error', (err) => {
    const code = err && err.code;
    statusError = (err && (code || err.message)) || 'status server error';
    if (statusServer === srv) {
      statusServer = null;
      statusListening = false;
      try { srv.close(); } catch (_) {}
    }
    if (code === 'EADDRINUSE') {
      // Another StandaloneService instance owns :18102. If it is an older
      // version that supports loopback version handoff, ask it to exit so the
      // updated service takes over; otherwise yield cleanly.
      tryVersionHandoff();
    }
  });
  srv.listen(STATUS_PORT, STATUS_HOST);
}

function cobaltDiag() {
  const certsDir = '/home/owner/share/tizentube-content/ssl/certs';
  let certFiles = -1;
  try {
    certFiles = fs.readdirSync(certsDir).length;
  } catch (_) {}
  let caDiag = { caHashPresent: false, caNotBefore: 0, caNotAfter: 0 };
  try {
    const cobaltSetup = require('./utils/cobaltSetup');
    if (typeof cobaltSetup.getCaDiag === 'function') {
      caDiag = cobaltSetup.getCaDiag();
    } else if (typeof cobaltSetup.isCaHashPresent === 'function') {
      caDiag.caHashPresent = Boolean(cobaltSetup.isCaHashPresent());
    }
  } catch (_) {}
  return {
    caCrt: fs.existsSync('/home/owner/share/tizentube-ca.crt'),
    caKey: fs.existsSync('/home/owner/share/tizentube-ca.key'),
    certsDir: fs.existsSync(certsDir),
    certFiles,
    caHashPresent: caDiag.caHashPresent,
    caNotBefore: caDiag.caNotBefore,
    caNotAfter: caDiag.caNotAfter,
    dirMode: caDiag.dirMode || '',
    certMode: caDiag.certMode || '',
    sslEntries: caDiag.sslEntries || [],
    ogCobalt: fs.existsSync('/usr/apps/com.samsung.tv.cobalt/content/app/cobalt/content'),
    oldCobalt: fs.existsSync('/usr/apps/com.samsung.tv.cobalt/content/data'),
  };
}

function getTelemetry() {
  return {
    version: SERVICE_VERSION,
    runtime: process.version,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    statusHits,
    lastStatusOrigin,
    statusError,
    launcherError,
    playerState,
    playerError,
    initError,
    cobaltDiag: cobaltDiag(),
    proxy: proxyMod && proxyMod.telemetry ? proxyMod.telemetry : null,
    browser: typeof bridge.diag === 'function' ? bridge.diag() : null
  };
}

function setupBridge() {
  if (setupDone) return;
  try {
    const ca = ['isrg-root-x1.pem', 'isrg-root-x2.pem'].map((name) =>
      fs.readFileSync(path.join(__dirname, name), 'utf8'));
    const servername = new url.URL(bridge.ORIGIN).hostname;
    const agent = new https.Agent({ ca, rejectUnauthorized: true, servername });
    bridge.setup((targetUrl, options) => fetch(targetUrl, Object.assign({}, options, { agent })), getTelemetry);
    setupDone = true;
    initError = '';
  } catch (err) {
    initError = (err && (err.code || err.message)) || 'init error';
  }
}

function start() {
  // Bind :18101 as early as possible (in parallel with :18102) to eliminate
  // cold-start ECONNREFUSED races in --single-app Cobalt launches.
  setupBridge();
  maybeEnsurePlayer();
  startStatusServer();
  if (!timer) {
    lastHeartbeat = Date.now();
    timer = setInterval(() => {
      if (!statusServer) startStatusServer();
      maybeEnsurePlayer();
      if (statusListening && !initError && Date.now() - lastHeartbeat >= 20000) {
        lastHeartbeat = Date.now();
        if (typeof bridge.touch === 'function') bridge.touch();
      }
    }, 1000);
    if (timer.unref) timer.unref();
  }
}

function onStop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (proxyInstance) {
    try { proxyInstance.close(); } catch (_) {}
    proxyInstance = null;
  }
  if (statusServer) {
    try { statusServer.close(); } catch (_) {}
    statusServer = null;
  }
  statusListening = false;
}

module.exports = { onStart: start, onRequest: start, onStop, onExit: onStop };
start();
