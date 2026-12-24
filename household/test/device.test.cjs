'use strict';
const { test } = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('fs'),
  os = require('os'),
  path = require('path');
const { Store, digest } = require('../storage'),
  { Device } = require('../device');
const fixture = require('./protocol-v1.json');
function disk(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'household-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function rows() {
  return Object.fromEntries(
    Object.entries(fixture.object_bytes_utf8).map(([key, val]) => [
      fixture.manifest.objects[key].sha256,
      Buffer.from(val),
    ]),
  );
}
function reply(status, payload, etag) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => etag },
    json: async () => payload,
    buffer: async () => payload,
  };
}
test('cross-language fixture installs atomically, reuses objects, rejects bad input and survives recovery', async (t) => {
  const dir = disk(t),
    s = new Store(dir),
    bytes = rows(),
    log = [];
  const get = async (hash) => {
    log.push(hash);
    return bytes[hash];
  };
  const m = fixture.manifest;
  await s.install(m, '"42"', get);
  assert.equal(log.length, 3);
  assert.equal(s.last.data.rules[0].subject, 'abcdefghijk');
  const m2 = structuredClone(m);
  m2.sequence++;
  await s.install(m2, '"43"', get);
  assert.equal(log.length, 3);
  const m3 = structuredClone(m2);
  m3.sequence++;
  m3.objects.warn.sha256 = 'a'.repeat(64);
  await assert.rejects(s.install(m3, '"44"', async () => Buffer.from('tampered')));
  assert.equal(s.last.manifest.sequence, 43);
  await assert.rejects(s.install(m, '"42"', get), /older/);
  fs.writeFileSync(path.join(dir, 'current'), '{broken');
  assert.equal(new Store(dir).last.manifest.sequence, 42);
});
test('pairing exchanges private secret, uses conditional GET, persists offline rules and handles explicit revocation', async (t) => {
  const dir = disk(t),
    s = new Store(dir),
    history = [],
    bytes = rows();
  let approved = false,
    revoked = false,
    conditional = false;
  const request = async (url, o) => {
    const r = url.split('/device/v1/')[1];
    history.push([r, o]);
    if (r === 'pairings')
      return reply(201, {
        user_code: 'demo',
        pairing_id: 'test',
        claim_secret: 'private',
        expires_at: '2100-01-01',
        interval_seconds: 2,
      });
    if (r === 'pairings/claim') {
      assert.equal(JSON.parse(o.body).claim_secret, 'private');
      return approved ? reply(200, { access_token: 'localtest', device_id: 'tv' }) : reply(202, {});
    }
    assert.equal(o.headers.Authorization, 'Bearer localtest');
    if (revoked) return reply(401, {});
    if (r === 'policy') {
      conditional = o.headers['If-None-Match'] === '"42"';
      return conditional ? reply(304) : reply(200, fixture.manifest, '"42"');
    }
    if (r.startsWith('objects/')) return reply(200, bytes[r.slice(8)]);
    if (r === 'status') return reply(204);
    throw Error(r);
  };
  const d = new Device(s, request, 'https://device.test');
  await d.pairing();
  await d.pairing();
  assert.equal(d.bundle(), null);
  approved = true;
  await d.pairing();
  await d.policy();
  assert.equal(conditional, true);
  const publicBundle = d.bundle();
  assert.ok(!JSON.stringify(publicBundle).includes('localtest'));
  assert.ok(!JSON.stringify(publicBundle).includes('private'));
  const offline = new Device(
    new Store(dir),
    async () => {
      throw Error('offline');
    },
    'https://device.test',
  );
  await offline.cycle();
  assert.equal(offline.bundle().sequence, 42);
  revoked = true;
  await assert.rejects(d.policy());
  assert.equal(d.bundle(), null);
  assert.equal(s.read('auth'), null);
});
test('observations retry exactly, deduplicate warnings and resubmit with fresh event IDs after completion', async (t) => {
  const s = new Store(disk(t)),
    bytes = rows();
  await s.install(fixture.manifest, '"42"', async (h) => bytes[h]);
  s.write('auth', { device_id: 'tv', access_token: 'test' });
  const message = fixture.observations.items[0],
    sent = [],
    responses = ['retry', 'accepted', 'accepted'];
  const request = async (_url, o) => {
    const items = JSON.parse(o.body).items;
    sent.push(items);
    return reply(200, {
      items: items.map((i) => ({ event_id: i.event_id, status: responses.shift() })),
    });
  };
  let d = new Device(s, request, 'https://device.test');
  d.observe([message, { ...message, video_id: 'abcdefghijk', title: 'Another video' }]);
  assert.equal(d.outbox.length, 1);
  await d.work();
  d = new Device(s, request, 'https://device.test');
  await d.work();
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(d.outbox.length, 0);
  d.observe([{ ...message, video_id: 'abcdefghijk', title: 'Another video' }]);
  await d.work();
  assert.notEqual(sent[1][0].event_id, sent[2][0].event_id);
});
test('screened verdicts persist and expiry invalidates the page revision while offline', async (t) => {
  const s = new Store(disk(t)),
    bytes = rows(),
    m = structuredClone(fixture.manifest);
  m.mode = 'screened';
  await s.install(m, '"s"', async (h) => bytes[h]);
  s.write('auth', { device_id: 'tv', access_token: 'test' });
  let time = Date.now();
  const id = 'abcdefghijk';
  const d = new Device(
    s,
    async () =>
      reply(200, {
        items: [{ video_id: id, status: 'allow', expires_at: new Date(time + 1000).toISOString() }],
      }),
    'https://device.test',
    () => time,
  );
  d.pendingVideos.add(id);
  const orig = d.version();
  await d.work();
  assert.equal(d.bundle().results[id].status, 'allow');
  assert.notEqual(orig, d.version());
  time += 2000;
  const last = d.version();
  d.expireResults();
  assert.equal(d.bundle().results[id], undefined);
  assert.notEqual(last, d.version());
});

test('audit mode fetches results and bumps revision only when verdict is hide', async (t) => {
  const s = new Store(disk(t)),
    bytes = rows(),
    m = structuredClone(fixture.manifest);
  m.mode = 'audit';
  await s.install(m, '"a"', async (h) => bytes[h]);
  s.write('auth', { device_id: 'tv', access_token: 'test' });
  const time = Date.now();
  let now = time;
  let status = 'allow';
  const id = 'abcdefghijk';
  const d = new Device(
    s,
    async () =>
      reply(200, {
        items: [{ video_id: id, status, expires_at: new Date(now + 5000).toISOString() }],
      }),
    'https://device.test',
    () => now,
  );
  d.pendingVideos.add(id);
  const v0 = d.version();
  await d.work();
  assert.equal(d.bundle().results[id].status, 'allow');
  assert.equal(d.version(), v0);

  now += 6000;
  d.expireResults();
  assert.equal(d.bundle().results[id], undefined);
  assert.equal(d.version(), v0);

  status = 'hide';
  d.pendingVideos.add(id);
  await d.work();
  assert.equal(d.bundle().results[id].status, 'hide');
  assert.notEqual(d.version(), v0);
});

test('manifest sequence bump evicts stale allow verdicts and queues lastVisible for recheck', async (t) => {
  const s = new Store(disk(t)),
    bytes = rows(),
    m1 = structuredClone(fixture.manifest);
  m1.mode = 'audit';
  await s.install(m1, '"10"', async (h) => bytes[h]);
  s.write('auth', { device_id: 'tv', access_token: 'test', needs_sync: false });
  const m2 = structuredClone(m1);
  m2.sequence = m1.sequence + 1;

  const id = 'abcdefghijk';
  const d = new Device(
    s,
    async (url) => {
      if (url.endsWith('/policy')) return reply(200, m2, '"11"');
      if (url.includes('/objects/')) return reply(200, bytes[url.split('/objects/')[1]]);
      throw Error(url);
    },
    'https://device.test',
  );
  d.verdicts[id] = {
    status: 'allow',
    expires_at: new Date(Date.now() + 60000).toISOString(),
    judgment_version: d.jv,
    sequence: m1.sequence,
    mode: 'audit',
  };
  d.setVisible([id]);
  await d.policy();
  assert.equal(d.bundle().results[id], undefined);
  assert.equal(d.pendingVideos.has(id), true);
});
