'use strict';
const crypto = require('crypto');
const { idPattern, videoPattern } = require('./storage');
const random = () => crypto.randomBytes(16).toString('hex');
const sleepAfterError = 60000;
class Device {
  constructor(store, request, origin, now = Date.now) {
    this.store = store;
    this.request = request;
    this.origin = origin;
    this.now = now;
    this.auth = store.readOptional('auth', null);
    this.pair = store.readOptional('pair', null);
    this.outbox = store.readOptional('outbox', []);
    this.verdicts = store.readOptional('results', {});
    this.pendingVideos = new Set();
    for (const event of this.outbox)
      if (event.kind !== 'warning') this.pendingVideos.add(event.video_id);
    this.pendingAttempts = new Map();
    this.lastVisible = [];
    this.workTimer = null;
    this.workPending = false;
    this.resultsTick = 0;
    this.session = random();
    this.statusSeq = 0;
    this.status = 'pending_refresh';
    this.busy = false;
    this.lastTouch = 0;
    this.nextPoll = 0;
    this.failures = 0;
    this.etagCounter = 0;
    this.getTelemetry = null;
  }
  get head() {
    return this.store.last;
  }
  get jv() {
    return this.head ? this.head.manifest.judgment_version : '';
  }
  version() {
    return this.head
      ? this.head.manifest.generation + ':' + this.head.manifest.sequence + ':' + this.etagCounter
      : '';
  }
  setVisible(list) {
    if (!Array.isArray(list)) return;
    const next = [];
    for (const id of list) {
      if (videoPattern.test(id) && next.indexOf(id) === -1 && next.length < 64) next.push(id);
    }
    this.lastVisible = next;
  }
  scheduleWork(delayMs = 300) {
    if (!this.auth || !this.head || this.auth.needs_sync) return;
    if (this.busy) {
      this.workPending = true;
      return;
    }
    if (this.workTimer) return;
    this.workTimer = setTimeout(() => {
      this.workTimer = null;
      this.runWork();
    }, delayMs);
    if (this.workTimer && this.workTimer.unref) this.workTimer.unref();
  }
  async runWork() {
    if (this.busy || !this.head || !this.auth || this.auth.needs_sync) return;
    this.busy = true;
    try {
      await this.work();
    } catch (_) {
    } finally {
      this.busy = false;
      if (this.workPending) {
        this.workPending = false;
        this.scheduleWork(150);
      }
    }
  }
  expireResults() {
    const m = this.head ? this.head.manifest : null;
    let removed = false;
    let hadHide = false;
    for (const id of Object.keys(this.verdicts)) {
      const value = this.verdicts[id];
      const expired =
        value.judgment_version !== this.jv ||
        (m && value.mode && value.mode !== m.mode) ||
        (m && value.sequence !== undefined && value.sequence !== m.sequence) ||
        !(Date.parse(value.expires_at) > this.now());
      if (expired) {
        if (value.status === 'hide') hadHide = true;
        delete this.verdicts[id];
        removed = true;
      }
    }
    if (removed) {
      this.store.write('results', this.verdicts);
      if (m && (m.mode !== 'audit' || hadHide)) this.etagCounter++;
    }
  }
  bundle() {
    if (!this.head || !this.auth || this.auth.needs_sync) return null;
    const m = this.head.manifest,
      results = {};
    for (const id of Object.keys(this.verdicts)) {
      const v = this.verdicts[id];
      if (
        v.judgment_version === this.jv &&
        (!v.mode || v.mode === m.mode) &&
        (v.sequence === undefined || v.sequence === m.sequence) &&
        Date.parse(v.expires_at) > this.now()
      )
        results[id] = v;
    }
    return Object.assign(
      {
        generation: m.generation,
        sequence: m.sequence,
        mode: m.mode,
        judgment_version: this.jv,
        version: this.version(),
        results,
      },
      this.head.data,
    );
  }
  async call(route, method, body, extra, cap = 256 * 1024) {
    const headers = Object.assign({ Accept: 'application/json' }, extra);
    if (this.auth) headers.Authorization = 'Bearer ' + this.auth.access_token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await this.request(this.origin + '/device/v1/' + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      timeout: 9000,
      size: cap,
    });
    if (res.status === 401 && this.auth) {
      this.auth = null;
      this.pair = null;
      this.store.write('auth', null);
      this.store.write('pair', null);
      this.outbox = [];
      this.verdicts = {};
      this.pendingVideos.clear();
      this.store.write('outbox', []);
      this.store.write('results', {});
      this.etagCounter++;
    }
    if (!res.ok && res.status !== 304) {
      const err = Error('device API ' + res.status);
      err.status = res.status;
      throw err;
    }
    return res;
  }
  touch() {
    if (this.head) this.expireResults();
    this.lastTouch = this.now();
    if (!this.busy && this.now() >= this.nextPoll) this.cycle();
  }
  async cycle() {
    if (this.busy) return;
    this.busy = true;
    try {
      if (!this.auth) await this.pairing();
      else {
        await this.policy();
        await this.reportStatus();
        await this.work();
      }
      this.failures = 0;
      this.nextPoll =
        this.now() +
        (this.auth
          ? 14000 + Math.floor(Math.random() * 1800)
          : Math.max(
              2000,
              Math.min(30000, Number((this.pair && this.pair.interval_seconds) || 3) * 1000),
            ));
    } catch (e) {
      this.failures++;
      this.lastFailure = e.status ? 'HTTP ' + e.status :
        /^[A-Z0-9_]{2,50}$/.test(e.code || '') ? e.code :
        /^[a-z0-9_-]{2,40}$/i.test(e.type || '') ? e.type :
        /SSL routines/i.test(e.message || '') ? 'TLS_HANDSHAKE' :
        /^[A-Za-z]{3,30}Error$/.test(e.name || '') && e.name !== 'Error' ? e.name :
        'connection or storage error';
      this.nextPoll =
        this.now() +
        Math.min(sleepAfterError, 1000 * Math.pow(2, Math.min(6, this.failures))) +
        Math.floor(Math.random() * 400);
    } finally {
      this.busy = false;
      if (this.workPending) {
        this.workPending = false;
        this.scheduleWork(150);
      }
    }
  }
  async pairing() {
    if (!this.pair || !(Date.parse(this.pair.expires_at) > this.now())) {
      const res = await this.call('pairings', 'POST', {});
      const pair = await res.json();
      if (!pair.claim_secret || !pair.pairing_id || !pair.user_code || !Date.parse(pair.expires_at))
        throw Error('invalid pairing');
      this.store.write('pair', pair);
      this.pair = pair;
      return;
    }
    try {
      const res = await this.call('pairings/claim', 'POST', {
        pairing_id: this.pair.pairing_id,
        claim_secret: this.pair.claim_secret,
      });
      if (res.status === 202) return;
      const auth = await res.json();
      if (!auth.access_token || !auth.device_id) throw Error('invalid claim');
      // A newly approved pairing must obtain a policy before showing the child feed.
      this.store.write('auth', Object.assign({}, auth, { needs_sync: true }));
      this.auth = Object.assign({}, auth, { needs_sync: true });
      this.store.write('pair', null);
      this.pair = null;
      await this.policy();
    } catch (e) {
      if ([400, 403, 404, 409, 410].includes(e.status)) {
        this.pair = null;
        this.store.write('pair', null);
      }
      throw e;
    }
  }
  async policy() {
    const head = this.head;
    const prev = head
      ? {
          gen: head.manifest.generation,
          seq: head.manifest.sequence,
          mode: head.manifest.mode,
        }
      : null;
    const condition = head && !this.auth.needs_sync ? { 'If-None-Match': head.etag } : {};
    const res = await this.call('policy', 'GET', undefined, condition);
    if (res.status === 304 && head && !this.auth.needs_sync) return;
    if (res.status !== 200) throw Error('policy unavailable');
    const manifest = await res.json(),
      etag = res.headers.get('etag');
    if (!etag || etag.length > 160) throw Error('invalid ETag');
    await this.store.install(manifest, etag, async (hash, cap) => {
      const reply = await this.call('objects/' + hash, 'GET', undefined, {}, cap);
      return reply.buffer();
    });
    if (this.auth.needs_sync) {
      this.auth.needs_sync = false;
      this.store.write('auth', this.auth);
    }
    if (prev && (prev.gen !== manifest.generation || prev.mode !== manifest.mode)) {
      this.verdicts = {};
      this.pendingVideos.clear();
      this.pendingAttempts.clear();
      this.store.write('results', {});
      this.etagCounter++;
    } else if (prev && prev.seq !== manifest.sequence) {
      let pruned = false;
      for (const id of Object.keys(this.verdicts)) {
        const v = this.verdicts[id];
        if (!v || v.sequence !== manifest.sequence || v.status !== 'hide') {
          delete this.verdicts[id];
          pruned = true;
        }
      }
      if (pruned) this.store.write('results', this.verdicts);
      this.pendingAttempts.clear();
      if (manifest.mode === 'audit' || manifest.mode === 'screened' || manifest.mode === 'allowlist') {
        for (const id of this.lastVisible) {
          if (this.pendingVideos.size < 256) this.pendingVideos.add(id);
        }
      }
      this.etagCounter++;
    }
    this.status = 'pending_refresh';
  }
  observe(items) {
    if (!this.head || !Array.isArray(items) || items.length > 32)
      throw Error('invalid observations');
    const added = [];
    for (const row of items) {
      if (
        !row ||
        !['warning', 'candidate', 'identity'].includes(row.kind) ||
        !videoPattern.test(row.video_id || '') ||
        (row.channel_id && !idPattern.test(row.channel_id)) ||
        (row.kind === 'warning' && !row.channel_id)
      )
        continue;
      const subject = row.kind === 'warning' ? row.channel_id : row.video_id;
      const same = (e) =>
        e.kind === row.kind &&
        e.judgment_version === this.jv &&
        (row.kind === 'warning' ? e.channel_id : e.video_id) === subject &&
        (row.kind === 'warning' ||
          (e.channel_id === (row.channel_id || '') &&
            e.title === String(row.title || '').slice(0, 240)));
      if (this.outbox.some(same) || added.some(same)) continue;
      const event_id = random();
      if (this.outbox.length + added.length >= 256) break;
      added.push({
        event_id,
        kind: row.kind,
        video_id: row.video_id,
        channel_id: row.channel_id || '',
        title: String(row.title || '').slice(0, 240),
        channel_title: String(row.channel_title || '').slice(0, 120),
        judgment_version: this.jv,
      });
      if (row.kind !== 'warning' && this.pendingVideos.size < 256) {
        this.pendingVideos.add(row.video_id);
        this.pendingAttempts.delete(row.video_id);
      }
    }
    if (added.length) {
      const next = this.outbox.concat(added);
      this.store.write('outbox', next);
      this.outbox = next;
      this.scheduleWork(300);
    } else if (this.pendingVideos.size) {
      this.scheduleWork(300);
    }
  }
  async work() {
    if (!this.head) return;
    const batch = this.outbox.slice(0, 32);
    if (batch.length) {
      const res = await this.call('observations', 'POST', { items: batch });
      const payload = await res.json(),
        acknowledged = new Set();
      const sent = new Set(batch.map((x) => x.event_id));
      for (const item of payload.items || [])
        if (sent.has(item.event_id) && ['accepted', 'invalid'].includes(item.status))
          acknowledged.add(item.event_id);
      const next = this.outbox.filter((r) => !acknowledged.has(r.event_id));
      this.store.write('outbox', next);
      this.outbox = next;
    }
    const m = this.head.manifest;
    const mode = m.mode;
    if ((mode !== 'screened' && mode !== 'audit' && mode !== 'allowlist') || !this.pendingVideos.size) return;
    const ids = Array.from(this.pendingVideos).slice(0, 32);
    const res = await this.call('results', 'POST', { video_ids: ids, judgment_version: this.jv });
    const payload = await res.json();
    let changed = false;
    let notify = false;
    let maxRetrySec = 0;
    for (const v of payload.items || []) {
      if (!ids.includes(v.video_id)) continue;
      this.pendingVideos.delete(v.video_id);
      if (['allow', 'hide', 'review'].includes(v.status) && Date.parse(v.expires_at) > this.now()) {
        this.pendingAttempts.delete(v.video_id);
        const value = {
          status: v.status,
          expires_at: v.expires_at,
          judgment_version: this.jv,
          sequence: m.sequence,
          mode,
        };
        if (JSON.stringify(this.verdicts[v.video_id]) !== JSON.stringify(value)) {
          this.verdicts[v.video_id] = value;
          changed = true;
          if (mode !== 'audit' || v.status === 'hide') notify = true;
        }
      } else {
        const tries = (this.pendingAttempts.get(v.video_id) || 0) + 1;
        this.pendingAttempts.set(v.video_id, tries);
        if (tries <= 8) {
          this.pendingVideos.add(v.video_id);
          const ra = Number(v.retry_after_seconds || (mode === 'audit' ? 2 : 5));
          if (ra > maxRetrySec) maxRetrySec = ra;
        }
      }
    }
    if (changed) {
      const valid = Object.entries(this.verdicts)
        .filter(
          (entry) =>
            entry[1].judgment_version === this.jv &&
            (!entry[1].mode || entry[1].mode === mode) &&
            (entry[1].sequence === undefined || entry[1].sequence === m.sequence) &&
            Date.parse(entry[1].expires_at) > this.now(),
        )
        .slice(-512);
      this.verdicts = Object.fromEntries(valid);
      this.store.write('results', this.verdicts);
      if (notify) this.etagCounter++;
    }
    if (this.pendingVideos.size && maxRetrySec > 0) {
      const delayMs = Math.max(1500, Math.min(10000, maxRetrySec * 1000));
      this.scheduleWork(delayMs);
    }
  }
  async reportStatus() {
    if (!this.head || this.auth.needs_sync) return;
    const m = this.head.manifest;
    const payload = {
      session_id: this.session,
      status_seq: ++this.statusSeq,
      generation: m.generation,
      sequence: m.sequence,
      surface_state: this.status,
    };
    if (typeof this.getTelemetry === 'function') {
      try {
        const telemetry = this.getTelemetry();
        if (telemetry !== undefined && telemetry !== null) payload.telemetry = telemetry;
      } catch (_) {}
    }
    await this.call('status', 'POST', payload);
  }
}
module.exports = { Device };
