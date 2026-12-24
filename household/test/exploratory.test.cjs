'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const child = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

const repoRoot = path.resolve(__dirname, '..', '..');

function httpReq(opts, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
      );
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

test('exploratory: household-entry serves v2.2.0 status and enforces /household-shutdown guards', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-expl-entry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const statusPort = await getFreePort();
  const prevPort = process.env.HOUSEHOLD_STATUS_PORT;
  process.env.HOUSEHOLD_STATUS_PORT = String(statusPort);
  t.after(() => {
    if (prevPort === undefined) delete process.env.HOUSEHOLD_STATUS_PORT;
    else process.env.HOUSEHOLD_STATUS_PORT = prevPort;
  });

  const sidecar = http.createServer((_req, res) => {
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      pairing_id: 'p1',
      claim_secret: 'secret',
      user_code: 'ABCD1234',
      expires_at: new Date(Date.now() + 60000).toISOString(),
    }));
  });
  await new Promise((r) => sidecar.listen(0, '127.0.0.1', r));
  t.after(() => sidecar.close());

  const https = require('https');
  const origHttpsReq = https.request;
  https.request = (opts, ...args) =>
    http.request({ ...opts, protocol: 'http:', hostname: '127.0.0.1', port: sidecar.address().port, agent: undefined }, ...args);
  t.after(() => { https.request = origHttpsReq; });

  const origTizen = global.tizen;
  global.tizen = {
    filesystem: { resolve: (_name, ok) => ok({ toURI: () => pathToFileURL(dir).href }) },
  };
  t.after(() => {
    if (origTizen === undefined) delete global.tizen;
    else global.tizen = origTizen;
  });

  const entryPath = require.resolve('../../standalone/service/household-entry');
  delete require.cache[entryPath];
  const entry = require(entryPath);
  t.after(() => {
    entry.onStop();
    delete require.cache[entryPath];
  });

  let statusRes = null;
  for (let i = 0; i < 20; i++) {
    try {
      statusRes = await httpReq({
        host: '127.0.0.1',
        port: statusPort,
        path: '/household-status',
        headers: { Host: `127.0.0.1:${statusPort}`, Origin: 'file://' },
      });
      if (statusRes.status === 200) break;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(statusRes.status, 200);
  const statusJson = JSON.parse(statusRes.body);
  assert.equal(statusJson.state, 'waiting');
  assert.equal(statusJson.version, '2.2.0');

  const badOrigin = await httpReq({
    host: '127.0.0.1',
    port: statusPort,
    method: 'POST',
    path: '/household-shutdown',
    headers: { Host: `127.0.0.1:${statusPort}`, Origin: 'file://', 'X-Household-Version': '2.2.1' },
  });
  assert.equal(badOrigin.status, 403);
  const olderVer = await httpReq({
    host: '127.0.0.1',
    port: statusPort,
    method: 'POST',
    path: '/household-shutdown',
    headers: { Host: `127.0.0.1:${statusPort}`, 'X-Household-Version': '2.2.0' },
  });
  assert.equal(olderVer.status, 403);
});

test('exploratory: package.py requires --proxy-host and emits Tizen 10 single-app with com.samsung.tv.cobalt-app-test', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-expl-pkg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stageDir = path.join(dir, 'stage');
  fs.mkdirSync(path.join(stageDir, 'service', 'dist'), { recursive: true });
  let cfg = fs.readFileSync(path.join(repoRoot, 'standalone', 'config.xml'), 'utf8');
  cfg = cfg.replaceAll('xvvl3S1TT1', 'TTHomeQ70D').replace('<name>TizenTube</name>', '<name>Household YouTube</name>');
  fs.writeFileSync(path.join(stageDir, 'config.xml'), cfg);
  fs.writeFileSync(path.join(stageDir, 'index.html'), fs.readFileSync(path.join(repoRoot, 'household', 'launch.html')));
  fs.writeFileSync(path.join(stageDir, 'service', 'dist', 'index.js'), 'module.exports={onStart:()=>{},onStop:()=>{}};');
  for (const img of ['icon.png', 'icon_16b9.png']) {
    fs.copyFileSync(path.join(repoRoot, 'standalone', img), path.join(stageDir, img));
  }
  const inputZip = path.join(dir, 'service-build.zip');
  child.execFileSync('python3', [
    '-c',
    "import pathlib,sys,zipfile; p=pathlib.Path(sys.argv[1]); z=zipfile.ZipFile(sys.argv[2],'w'); [z.write(f, f.relative_to(p).as_posix()) for f in sorted(p.rglob('*')) if f.is_file()]; z.close()",
    stageDir,
    inputZip,
  ]);

  const outDir = path.join(dir, 'out');
  // Missing --proxy-host must fail.
  assert.throws(() => {
    child.execFileSync('python3', [path.join(repoRoot, 'tv-onboarding', 'package.py'), inputZip, outDir], { stdio: 'pipe' });
  });
  // Loopback --proxy-host must fail.
  assert.throws(() => {
    child.execFileSync('python3', [path.join(repoRoot, 'tv-onboarding', 'package.py'), inputZip, outDir, '--proxy-host', '127.0.0.2'], { stdio: 'pipe' });
  });

  child.execFileSync('python3', [path.join(repoRoot, 'tv-onboarding', 'package.py'), inputZip, outDir, '--proxy-host', '192.0.2.110']);
  const produced = fs.readdirSync(outDir);
  assert.deepEqual(produced, ['Household-YouTube-Cobalt-2.2.0-192.0.2.110.wgt']);

  const wgt = path.join(outDir, produced[0]);
  const singleCfg = child.execFileSync('unzip', ['-p', wgt, 'config.xml'], { maxBuffer: 8e6 }).toString('utf8');
  assert.match(singleCfg, /version="2\.2\.0"/);
  assert.match(singleCfg, /nativeID" value="com\.samsung\.tv\.cobalt-app-test"/);
  assert.ok(!singleCfg.includes('com.samsung.tv.cobalt-yt'));
  assert.ok(!singleCfg.includes('TTHomePlay'));
  assert.ok(!singleCfg.includes('prelaunch.support'));
  assert.match(singleCfg, /--proxy=http:\/\/192\.0\.2\.110:18101/);
  assert.match(singleCfg, /auto-restart="true"/);
  assert.match(singleCfg, /background-support="enable"/);
});

test('exploratory: Tizen 10 vm banner defines CommonJS globals in bare vm.runInNewContext without ReferenceError', () => {
  const buildSrc = fs.readFileSync(path.join(repoRoot, 'household', 'build.cjs'), 'utf8');
  const m = buildSrc.match(/const vmBanner =([\s\S]*?);\n/);
  assert.ok(m, 'vmBanner missing from household/build.cjs');
  const banner = vm.runInNewContext(m[1]);
  const sandbox = {};
  const result = vm.runInNewContext(
    banner + '({ hasDir: typeof __dirname === "string", hasFile: typeof __filename === "string", hasMod: typeof module === "object", hasExp: typeof exports === "object", dir: __dirname });',
    sandbox,
  );
  assert.equal(result.hasDir, true);
  assert.equal(result.hasFile, true);
  assert.equal(result.hasMod, true);
  assert.equal(result.hasExp, true);
  assert.equal(result.dir, '/service/dist');
});

test('exploratory: duplicate household-entry yields and exits cleanly on status port EADDRINUSE', async (t) => {
  const holder = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
  await new Promise((r) => holder.listen(0, '127.0.0.1', r));
  t.after(() => holder.close());
  const busyPort = holder.address().port;

  const entryFile = path.join(repoRoot, 'standalone', 'service', 'household-entry.js');
  const exitCode = await new Promise((resolve, reject) => {
    const proc = child.spawn(process.execPath, [entryFile], {
      env: { ...process.env, HOUSEHOLD_STATUS_PORT: String(busyPort) },
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('duplicate household-entry did not exit on EADDRINUSE'));
    }, 3000);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  assert.equal(exitCode, 0);
});

test('exploratory: newer household-entry takes over status port from older version via loopback /household-shutdown', async (t) => {
  let shutdownHeader = '';
  const oldServer = http.createServer((req, res) => {
    if (req.url === '/household-status' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      return res.end(JSON.stringify({ state: 'waiting', version: '2.1.38' }));
    }
    if (req.url === '/household-shutdown' && req.method === 'POST') {
      shutdownHeader = String(req.headers['x-household-version'] || '');
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: true, shuttingDown: true }));
      setTimeout(() => {
        oldServer.close();
        if (typeof oldServer.closeAllConnections === 'function') oldServer.closeAllConnections();
      }, 10);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => oldServer.listen(0, '127.0.0.1', r));
  t.after(() => { try { oldServer.close(); } catch (_) {} });
  const port = oldServer.address().port;

  const entryFile = path.join(repoRoot, 'standalone', 'service', 'household-entry.js');
  const proc = child.spawn(process.execPath, [entryFile], {
    env: { ...process.env, HOUSEHOLD_STATUS_PORT: String(port) },
    stdio: 'ignore',
  });
  t.after(() => { try { proc.kill('SIGKILL'); } catch (_) {} });

  let res = null;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await httpReq({
        host: '127.0.0.1',
        port,
        path: '/household-status',
        headers: { Host: `127.0.0.1:${port}` },
      });
      if (r.status === 200) {
        const body = JSON.parse(r.body);
        if (body.version === '2.2.0') {
          res = body;
          break;
        }
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(shutdownHeader, '2.2.0');
  assert.ok(res, 'new household-entry did not take over status port');
  assert.equal(res.version, '2.2.0');
});

test('exploratory: household-entry derives TLS servername from bridge.ORIGIN', () => {
  const entrySrc = fs.readFileSync(path.join(repoRoot, 'standalone', 'service', 'household-entry.js'), 'utf8');
  assert.match(entrySrc, /new url\.URL\(bridge\.ORIGIN\)\.hostname/);
  assert.match(entrySrc, /new https\.Agent\(\{\s*ca,\s*rejectUnauthorized:\s*true,\s*servername\s*\}\)/);
});
