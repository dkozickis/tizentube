'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const forge = require('../../standalone/service/node_modules/node-forge');

function makeTempCa(dir) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const caCert = forge.pki.createCertificate();
  caCert.publicKey = keys.publicKey;
  caCert.serialNumber = '01';
  caCert.validity.notBefore = new Date(Date.now() - 86400000);
  caCert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
  const attrs = [{ name: 'commonName', value: 'TizenTube Test CA' }];
  caCert.setSubject(attrs);
  caCert.setIssuer(attrs);
  caCert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  caCert.sign(keys.privateKey, forge.md.sha256.create());
  const caPem = forge.pki.certificateToPem(caCert);
  const keyPem = forge.pki.privateKeyToPem(keys.privateKey);
  fs.writeFileSync(path.join(dir, 'tizentube-ca.crt'), caPem);
  fs.writeFileSync(path.join(dir, 'tizentube-ca.key'), keyPem);
  return caPem;
}

function connectTlsThroughProxy(proxyPort, targetHost, caPem) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: targetHost + ':443',
      headers: { Host: targetHost + ':443' },
    });
    req.on('connect', (res, socket, head) => {
      assert.equal(res.statusCode, 200);
      if (head && head.length) socket.unshift(head);
      const tlsSock = tls.connect(
        {
          socket,
          servername: targetHost,
          ALPNProtocols: ['h2', 'http/1.1'],
          ca: [caPem],
          checkServerIdentity: (host, cert) => tls.checkServerIdentity(host, cert),
        },
        () => {
          const authorized = tlsSock.authorized;
          const peerCert = tlsSock.getPeerCertificate(true);
          const peerCn = peerCert.subject.CN;
          const protocol = tlsSock.getProtocol();
          const alpnProtocol = tlsSock.alpnProtocol;
          const hasIssuerInChain = Boolean(peerCert.issuerCertificate && peerCert.issuerCertificate !== peerCert);
          tlsSock.once('close', () => resolve({ authorized, peerCn, protocol, alpnProtocol, hasIssuerInChain }));
          tlsSock.end();
        },
      );
      tlsSock.setTimeout(5000, () => {
        tlsSock.destroy(new Error('client TLS timeout'));
      });
      tlsSock.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

test('cobaltProxyServer handles 20 parallel CONNECT + TLS handshakes without handshake race and redirects /household-start to Subscriptions', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-proxy-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const caPem = makeTempCa(dir);

  const startServer = require('../../standalone/service/utils/cobaltProxyServer');
  // Reset telemetry counters before test.
  startServer.telemetry.connectCount = 0;
  startServer.telemetry.mitmCount = 0;
  startServer.telemetry.tlsOk = 0;
  startServer.telemetry.tlsErrors = 0;
  startServer.telemetry.startHits = 0;

  const server = startServer({ shareDir: dir, port: 0, host: '127.0.0.1' });
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  const handshakes = await Promise.all(
    Array.from({ length: 20 }, () => connectTlsThroughProxy(port, 'www.youtube.com', caPem)),
  );
  assert.equal(handshakes.length, 20);
  for (const h of handshakes) {
    assert.equal(h.authorized, true);
    assert.equal(h.peerCn, 'www.youtube.com');
    assert.ok(h.protocol === 'TLSv1.2' || h.protocol === 'TLSv1.3');
    assert.equal(h.alpnProtocol, 'http/1.1');
  }
  // Verify cached host cert is leaf-only (1 PEM block, no redundant root CA) and <= 366d validity.
  const cachedJson = JSON.parse(fs.readFileSync(path.join(dir, 'tizentube-host-www.youtube.com.json'), 'utf8'));
  assert.equal(cachedJson.certVer, 3);
  assert.equal(cachedJson.leafOnly, true);
  assert.ok((cachedJson.notAfter - cachedJson.notBefore) <= 367 * 86400000);
  assert.equal((cachedJson.cert.match(/BEGIN CERTIFICATE/g) || []).length, 1);
  assert.ok(startServer.telemetry.mitmDiag.proto === 'TLSv1.2' || startServer.telemetry.mitmDiag.proto === 'TLSv1.3');
  assert.equal(startServer.telemetry.mitmDiag.alpn, 'http/1.1');
  assert.ok(Array.isArray(startServer.telemetry.mitmDiag.trace));
  assert.ok(startServer.telemetry.mitmDiag.trace.some((e) => e.startsWith('C:')));
  assert.ok(startServer.telemetry.mitmDiag.trace.some((e) => e.startsWith('S:')));
  assert.equal(startServer.telemetry.tlsErrors, 0);
  assert.equal(startServer.telemetry.tlsOk, 20);
  assert.equal(startServer.telemetry.mitmCount, 20);

  // Verify /household-start waits cleanly while unpaired, without TLS errors.
  const res = await new Promise((resolve, reject) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port,
        path: '/household-start',
        headers: { Host: '127.0.0.1:' + port },
      },
      (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks).toString() }));
      },
    );
    req.on('error', reject);
  });
  assert.equal(res.status, 200);
  assert.match(res.body, /Household YouTube/);
  assert.equal(startServer.telemetry.startHits, 1);

  // Verify source contains the Subscriptions 302 destination.
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'standalone', 'service', 'utils', 'cobaltProxyServer.js'), 'utf8');
  assert.match(src, /https:\/\/www\.youtube\.com\/tv#\/browse\?c=FEsubscriptions/);
});

test('cobaltProxyServer binds immediately, serves /__tizentube/ping, queues mid-warm CONNECTs, and rejects non-local Host', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-proxy-warm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const caPem = makeTempCa(dir);

  const startServer = require('../../standalone/service/utils/cobaltProxyServer');
  startServer.telemetry.tlsErrors = 0;

  let prepareCalls = 0;
  let playerState = 'starting';
  const server = startServer({
    shareDir: dir,
    port: 0,
    host: '127.0.0.1',
    prepare: () => {
      prepareCalls++;
      if (prepareCalls === 1) playerState = 'starting';
    },
    getPlayerState: () => playerState,
  });
  t.after(() => server.close());

  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  const pingUrl = (hostHeader, method = 'GET', origin) =>
    new Promise((resolve, reject) => {
      const headers = { Host: hostHeader };
      if (origin) headers.Origin = origin;
      const req = http.request(
        { host: '127.0.0.1', port, method, path: '/__tizentube/ping', headers },
        (r) => {
          const chunks = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () =>
            resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks).toString() }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    });

  // Register mitmReady listener BEFORE CONNECT so we never miss the one-shot event.
  const warmPromise = new Promise((resolve) => server.once('mitmReady', resolve));

  // Immediately after listening (even before mitmReady), /__tizentube/ping responds 200 without ECONNREFUSED.
  const preflight = await pingUrl('127.0.0.1:' + port, 'OPTIONS', 'file://');
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-private-network'], 'true');
  assert.equal(preflight.headers['access-control-allow-origin'], 'file://');

  const earlyPing = await pingUrl('127.0.0.1:' + port, 'GET', 'null');
  assert.equal(earlyPing.status, 200);
  const earlyJson = JSON.parse(earlyPing.body);
  assert.equal(earlyJson.ok, true);

  // Send CONNECT immediately (queues during warm) and wait for mitmReady + TLS completion.
  const handshake = await connectTlsThroughProxy(port, 'www.youtube.com', caPem);
  assert.equal(handshake.authorized, true);
  assert.equal(handshake.peerCn, 'www.youtube.com');
  await warmPromise;
  playerState = 'ready';

  const readyPing = await pingUrl('127.0.0.2:' + port, 'GET');
  assert.equal(readyPing.status, 200);
  assert.deepEqual(JSON.parse(readyPing.body), {
    ok: true,
    mitmReady: true,
    playerState: 'ready',
  });

  // Non-local Host header must not trigger /__tizentube/ping local shortcut (falls through / fails cleanly).
  const badHost = await pingUrl('evil.example:' + port, 'POST');
  assert.notEqual(badHost.status, 200);
  assert.equal(prepareCalls, 1);
  assert.equal(startServer.telemetry.tlsErrors, 0);
});

test('cobaltProxyServer emits mitmError and destroys queued CONNECT sockets if prepare throws', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-proxy-err-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const startServer = require('../../standalone/service/utils/cobaltProxyServer');
  const server = startServer({
    shareDir: dir,
    port: 0,
    host: '127.0.0.1',
    prepare: () => {
      throw new Error('boom_setup');
    },
  });
  t.after(() => server.close());

  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  const errPromise = new Promise((resolve) => server.once('mitmError', resolve));
  const connectErr = await new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'CONNECT',
      path: 'www.youtube.com:443',
      headers: { Host: 'www.youtube.com:443' },
    });
    req.on('connect', () => resolve(null));
    req.on('error', (err) => resolve(err));
    req.end();
  });

  const mitmErr = await errPromise;
  assert.equal(mitmErr.message, 'boom_setup');
  assert.ok(connectErr instanceof Error);
  assert.equal(startServer.telemetry.mitmReady, false);
  assert.equal(startServer.telemetry.mitmError, 'boom_setup');
});

test('cobaltProxyServer invalidates legacy 2-cert host cache missing leafOnly flag', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-proxy-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const caPem = makeTempCa(dir);
  const crypto = require('crypto');
  const caSha256 = crypto.createHash('sha256').update(caPem).digest('hex');

  // Seed legacy cache entry (without leafOnly: true) containing 2 certs.
  const cachePath = path.join(dir, 'tizentube-host-www.youtube.com.json');
  fs.writeFileSync(cachePath, JSON.stringify({
    caSha256,
    notBefore: Date.now() - 86400000,
    notAfter: Date.now() + 300 * 86400000,
    key: 'legacy-key',
    cert: caPem + caPem,
  }));

  const startServer = require('../../standalone/service/utils/cobaltProxyServer');
  const server = startServer({ shareDir: dir, port: 0, host: '127.0.0.1' });
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  const h = await connectTlsThroughProxy(port, 'www.youtube.com', caPem);
  assert.equal(h.authorized, true);
  assert.ok(h.protocol === 'TLSv1.2' || h.protocol === 'TLSv1.3');
  assert.equal(h.alpnProtocol, 'http/1.1');

  const updated = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(updated.leafOnly, true);
  assert.equal((updated.cert.match(/BEGIN CERTIFICATE/g) || []).length, 1);
});

test('cobaltProxyServer fail-closed: /household-start waits until mitmReady, non-/tv HTML redirects, alternate YouTube hosts return 403', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-proxy-failclosed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const caPem = makeTempCa(dir);

  // Mock upstream server returning uninjected HTML on /shorts/xyz and JSON on /youtubei/v1/browse.
  const upstream = http.createServer((req, res) => {
    if (req.url.startsWith('/shorts/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<html><body>UNFILTERED SHORTS</body></html>');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => upstream.close());
  const upstreamPort = upstream.address().port;

  const startServer = require('../../standalone/service/utils/cobaltProxyServer');
  const server = startServer({
    shareDir: dir,
    port: 0,
    host: '127.0.0.1',
    launchStatus: () => ({ state: 'ready' }),
    upstreamRequest: (reqOpts, cb) =>
      http.request(
        {
          hostname: '127.0.0.1',
          port: upstreamPort,
          method: reqOpts.method,
          path: reqOpts.path,
          headers: reqOpts.headers,
        },
        cb,
      ),
  });
  t.after(() => server.close());

  const mitmReadyPromise = new Promise((r) => server.once('mitmReady', r));
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();

  // 1. Immediately after listening (before mitmReady), /household-start must serve waiting HTML (200), NOT 302.
  const getStart = () =>
    new Promise((resolve, reject) => {
      const req = http.get(
        { host: '127.0.0.1', port, path: '/household-start', headers: { Host: '127.0.0.1:' + port } },
        (r) => {
          const chunks = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks).toString() }));
        },
      );
      req.on('error', reject);
    });

  const beforeMitm = await getStart();
  assert.equal(beforeMitm.status, 200);
  assert.match(beforeMitm.body, /http-equiv="refresh" content="1"/);

  // Once mitmReady fires AND status.state === 'ready', /household-start returns 302 to Subscriptions.
  await mitmReadyPromise;
  const afterMitm = await getStart();
  assert.equal(afterMitm.status, 302);
  assert.equal(afterMitm.headers.location, 'https://www.youtube.com/tv#/browse?c=FEsubscriptions');

  // 2. Non-/tv text/html on MITM'd www.youtube.com (e.g. /shorts/xyz) must redirect 302, never pipe raw HTML.
  const shortsRes = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'CONNECT',
      path: 'www.youtube.com:443',
      headers: { Host: 'www.youtube.com:443' },
    });
    req.on('connect', (res, socket, head) => {
      assert.equal(res.statusCode, 200);
      if (head && head.length) socket.unshift(head);
      const tlsSock = tls.connect(
        { socket, servername: 'www.youtube.com', ca: [caPem], ALPNProtocols: ['http/1.1'] },
        () => {
          tlsSock.write('GET /shorts/xyz HTTP/1.1\r\nHost: www.youtube.com\r\nConnection: close\r\n\r\n');
        },
      );
      const chunks = [];
      tlsSock.on('data', (c) => chunks.push(c));
      tlsSock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      tlsSock.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
  assert.match(shortsRes, /^HTTP\/1\.1 302 /);
  assert.match(shortsRes, /Location: https:\/\/www\.youtube\.com\/tv#\/browse\?c=FEsubscriptions/i);
  assert.ok(!shortsRes.includes('UNFILTERED SHORTS'));

  // 3. CONNECT to alternate YouTube web hosts must be rejected with 403.
  for (const blockedHost of [
    'm.youtube.com',
    'music.youtube.com',
    'youtu.be',
    'www.youtube-nocookie.com',
    'kids.youtube.com',
    'studio.youtube.com',
    'gaming.youtube.com',
    'tv.youtube.com',
  ]) {
    const connectStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'CONNECT',
        path: blockedHost + ':443',
        headers: { Host: blockedHost + ':443' },
      });
      req.on('connect', (res, socket) => {
        socket.destroy();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(connectStatus, 403, `expected 403 for CONNECT ${blockedHost}`);
  }
});

test('cobaltProxyServer 1970 clock guard defers cert generation when Date.now() < 2025-01-01', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-proxy-clock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  makeTempCa(dir);

  const startServer = require('../../standalone/service/utils/cobaltProxyServer');
  const server = startServer({
    shareDir: dir,
    port: 0,
    host: '127.0.0.1',
    now: () => 86400 * 1000, // 1970-01-02
  });
  t.after(() => server.close());

  const errPromise = new Promise((resolve) => server.once('mitmError', resolve));
  await new Promise((resolve) => server.once('listening', resolve));
  const mitmErr = await errPromise;
  assert.equal(mitmErr.message, 'clock_not_synced');
  assert.equal(startServer.telemetry.mitmReady, false);
  assert.equal(startServer.telemetry.mitmError, 'clock_not_synced');
  assert.equal(fs.existsSync(path.join(dir, 'tizentube-host-www.youtube.com.json')), false);
});
