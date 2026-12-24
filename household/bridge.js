'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { Store, videoPattern } = require('./storage');
const { Device } = require('./device');
const ORIGIN = 'https://tizentube.example.com'; // Build script replaces this with HOUSEHOLD_ORIGIN.
const PREFIX = '/_tizentube_household/';
const enc = (data) =>
  JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
const html = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const asset = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8');
const sessions = new Map();
let device,
  lastDiag = null,
  startupError = false;
function setup(nodeFetch, getTelemetry) {
  if (typeof tizen === 'undefined') return;
  tizen.filesystem.resolve(
    'wgt-private',
    (dir) => {
      try {
        const uri = dir.toURI();
        if (!uri.startsWith('file:///')) throw Error('storage path');
        const root = decodeURIComponent(uri.slice(7));
        const network = (url, options) => nodeFetch(url, options);
        device = new Device(new Store(path.join(root, 'household')), network, ORIGIN);
        if (typeof getTelemetry === 'function') device.getTelemetry = getTelemetry;
        device.touch();
      } catch (e) {
        startupError = true;
      }
    },
    () => {
      startupError = true;
    },
    'rw',
  );
}
function prepare() {
  if (device) device.touch();
  if (!device || !device.auth || device.auth.needs_sync || !device.head) {
    const content = startupError
      ? 'App storage unavailable.'
      : device && device.pair
        ? 'Open ' +
          html(ORIGIN) +
          ' on a parent device and approve code <strong>' +
          html(device.pair.user_code) +
          '</strong>.'
        : 'Connecting to ' + html(ORIGIN) + ' for household settings.';
    return {
      waiting:
        '<!doctype html><html><head><meta http-equiv="refresh" content="3"><style>html{background:#151515;color:white;font:36px sans-serif}main{margin:15vh 8vw}</style></head><body><main><h1>Household YouTube</h1><p>' +
        content +
        '</p></main></body></html>',
    };
  }
  const key = crypto.randomBytes(24).toString('hex'),
    route = PREFIX + key + '/';
  sessions.set(key, { created: Date.now() });
  while (sessions.size > 4) sessions.delete(sessions.keys().next().value);
  return {
    inject: (body) => {
      if (!/<head\b[^>]*>/i.test(body)) throw Error('unrecognized TV bootstrap');
      const boot =
        '<style>html:not([data-household-ready]) body{visibility:hidden!important}html:not([data-household-ready]):after{content:"Loading household feed…";position:fixed;inset:0;background:#171717;color:#fff;padding:12vh 8vw;z-index:2147483647;font:32px sans-serif}</style><script src="' +
        route +
        'boot.js"></script>';
      return body
        .replace(/<head\b[^>]*>/i, (m) => m + boot)
        .replace(/<\/body>/i, '<script src="' + route + 'upstream.js"></script></body>');
    },
  };
}
function reply(res, status, body, type = 'application/json') {
  res.writeHead(status, {
    'Content-Type': type + '; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}
function serve(req, res) {
  if (!req.url.startsWith(PREFIX)) return false;
  const parts = req.url.slice(PREFIX.length).split('/');
  if (
    parts.length !== 2 ||
    !sessions.has(parts[0]) ||
    !device ||
    !device.auth ||
    device.auth.needs_sync
  ) {
    reply(res, 403, '{}');
    return true;
  }
  const route = PREFIX + parts[0] + '/',
    op = parts[1];
  device.touch();
  try {
    if (req.method === 'GET' && op === 'boot.js') {
      const bundle = device.bundle();
      if (!bundle) {
        reply(res, 403, '{}');
        return true;
      }
      reply(
        res,
        200,
        'window.householdBoot=' +
          enc({ path: route, bundle }) +
          ';\n' +
          asset('policy.js') +
          '\n' +
          asset('browser.js'),
        'application/javascript',
      );
      return true;
    }
    if (req.method === 'GET' && op === 'upstream.js') {
      reply(res, 200, asset('userScript.js'), 'application/javascript');
      return true;
    }
    if (
      !['observe', 'state', 'status'].includes(op) ||
      req.method !== 'POST' ||
      !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')
    ) {
      reply(res, 400, '{}');
      return true;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (b) => {
      size += b.length;
      if (size <= 32768) chunks.push(b);
    });
    req.on('end', () => {
      try {
        if (size > 32768) {
          reply(res, 413, '{}');
          return;
        }
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (op === 'observe') device.observe(value.items);
        if (
          op === 'status' &&
          value.generation === device.head.manifest.generation &&
          value.sequence === device.head.manifest.sequence &&
          ['applied', 'pending_refresh'].includes(value.surface_state)
        )
          device.status = value.surface_state;
        if (op === 'state') {
          if (!Array.isArray(value.visible) || value.visible.length > 64)
            throw Error('bad visible');
          if (value.diag && typeof value.diag === 'object') lastDiag = value.diag;
          device.setVisible(value.visible);
          const m = device.head.manifest;
          if (m.mode === 'screened' || m.mode === 'audit' || m.mode === 'allowlist') {
            let queued = false;
            for (const id of value.visible) {
              if (!videoPattern.test(id) || device.pendingVideos.size >= 256) continue;
              const verdict = device.verdicts[id];
              const fresh =
                verdict &&
                verdict.judgment_version === device.jv &&
                (!verdict.mode || verdict.mode === m.mode) &&
                (verdict.sequence === undefined || verdict.sequence === m.sequence) &&
                Date.parse(verdict.expires_at) > device.now();
              if (!fresh && !device.pendingVideos.has(id)) {
                device.pendingVideos.add(id);
                device.pendingAttempts.delete(id);
                queued = true;
              }
            }
            if (queued) device.scheduleWork(250);
          }
          const curVer = device.version();
          if (value.version === curVer) {
            reply(res, 200, enc({ changed: false }));
            return;
          }
          const nextBundle = device.bundle();
          if (!nextBundle) {
            reply(res, 200, enc({ changed: true }));
            return;
          }
          const curGenSeq = device.head
            ? device.head.manifest.generation + ':' + device.head.manifest.sequence
            : '';
          const prevGenSeq = String(value.version || '').split(':').slice(0, 2).join(':');
          if (curGenSeq && prevGenSeq === curGenSeq) {
            reply(res, 200, enc({ changed: true, version: curVer, results: nextBundle.results }));
            return;
          }
          reply(res, 200, enc({ changed: true, bundle: nextBundle }));
          return;
        }
        reply(res, 200, '{}');
      } catch (e) {
        reply(res, 400, '{}');
      }
    });
  } catch (e) {
    reply(res, 500, '{}');
  }
  return true;
}
function launchStatus() {
  if (startupError) return {state:'waiting', message:'Household app storage is unavailable.'};
  if (!device) return {state:'waiting', message:'Opening household app storage…'};
  device.touch();
  if (device.auth && !device.auth.needs_sync && device.head) return {state:'ready'};
  if (!device.auth && device.pair && Date.parse(device.pair.expires_at) > Date.now()) {
    return {state:'pair', code:device.pair.user_code, message:'Open ' + ORIGIN + ' on your phone or computer. In Devices, enter this code:'};
  }
  return {state:'waiting', message: device.failures
    ? 'Household setup is retrying: ' + (device.lastFailure || 'connection or storage error')
    : device.auth ? 'Downloading your household policy…' : 'Requesting a pairing code from ' + ORIGIN + '…'};
}
function touch() {
  if (device) device.touch();
}
module.exports = { setup, prepare, serve, launchStatus, touch, diag: () => lastDiag, ORIGIN };
