'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const idPattern = /^UC[A-Za-z0-9_-]{22}$/;
const handlePattern = /^@[^\s@/?#]{1,100}$/u;
const videoPattern = /^[A-Za-z0-9_-]{11}$/;
const caps = { block: 8 * 1024 * 1024, warn: 4 * 1024 * 1024, rules: 2 * 1024 * 1024 };
function atomic(file, bytes) {
  const temp = file + '.tmp';
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
    let offset = 0;
    while (offset < buffer.length) {
      const written = fs.writeSync(fd, buffer, offset, buffer.length - offset, null);
      if (!written) throw Error('incomplete storage write');
      offset += written;
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
  try {
    const dir = fs.openSync(path.dirname(file), 'r');
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  } catch (e) {
    if (!['EINVAL', 'EBADF', 'EPERM', 'EROFS', 'ENOTSUP'].includes(e && e.code)) throw e;
  }
}
class Store {
  constructor(dir) {
    this.dir = dir;
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, 0o700);
    this.last = null;
    for (const slot of ['current', 'previous']) {
      try {
        const value = this.read(slot);
        this.last = this.materialize(value);
        break;
      } catch (_) {}
    }
  }
  path(key) {
    return path.join(this.dir, key);
  }
  read(key) {
    return JSON.parse(fs.readFileSync(this.path(key), 'utf8'));
  }
  readOptional(key, fallback) {
    try {
      return this.read(key);
    } catch (e) {
      if (e.code === 'ENOENT') return fallback;
      throw e;
    }
  }
  write(key, data) {
    atomic(this.path(key), JSON.stringify(data));
  }
  validate(man) {
    if (
      !man ||
      man.schema !== 1 ||
      typeof man.generation !== 'string' ||
      !man.generation ||
      man.generation.length > 128 ||
      !Number.isSafeInteger(man.sequence) ||
      man.sequence < 0 ||
      !['list', 'audit', 'screened', 'allowlist'].includes(man.mode) ||
      typeof man.judgment_version !== 'string' ||
      !man.judgment_version ||
      !man.objects
    )
      throw Error('unsupported policy');
    for (const type of Object.keys(caps)) {
      const obj = man.objects[type];
      if (
        !obj ||
        !/^[a-f0-9]{64}$/.test(obj.sha256) ||
        !Number.isSafeInteger(obj.bytes) ||
        obj.bytes < 0 ||
        obj.bytes > caps[type] ||
        !Number.isSafeInteger(obj.count) ||
        obj.count < 0
      )
        throw Error('invalid object');
    }
  }
  decode(type, spec, buf) {
    if (buf.length !== spec.bytes || digest(buf) !== spec.sha256) throw Error('object integrity');
    const raw = buf.toString('utf8');
    const entries = type === 'rules' ? JSON.parse(raw) : raw.trim().split(/\r?\n/).filter(Boolean);
    if (!Array.isArray(entries) || entries.length !== spec.count) throw Error('bad entry count');
    if (type === 'rules') {
      for (const row of entries) {
        if (
          !row ||
          !['allow', 'block'].includes(row.decision) ||
          !(row.scope === 'channel'
            ? idPattern.test(row.subject || '') || handlePattern.test(row.subject || '')
            : row.scope === 'video' && videoPattern.test(row.subject || ''))
        )
          throw Error('bad rule');
      }
    } else if (!entries.every((s) => idPattern.test(s))) throw Error('bad channel ID');
    return entries;
  }
  materialize(record) {
    this.validate(record.manifest);
    const data = {};
    for (const type of Object.keys(caps)) {
      const spec = record.manifest.objects[type];
      data[type] = this.decode(type, spec, fs.readFileSync(this.path(spec.sha256)));
    }
    return Object.assign({}, record, { data });
  }
  async install(manifest, etag, get) {
    this.validate(manifest);
    if (
      this.last &&
      this.last.manifest.generation === manifest.generation &&
      manifest.sequence < this.last.manifest.sequence
    )
      throw Error('older policy');
    const record = { manifest, etag },
      data = {};
    for (const type of Object.keys(caps)) {
      const spec = manifest.objects[type],
        file = this.path(spec.sha256);
      try {
        data[type] = this.decode(type, spec, fs.readFileSync(file));
      } catch (_) {
        const buf = await get(spec.sha256, caps[type]);
        data[type] = this.decode(type, spec, buf);
        atomic(file, buf);
      }
    }
    if (this.last) this.write('previous', { manifest: this.last.manifest, etag: this.last.etag });
    this.write('current', record);
    const old = this.last;
    this.last = Object.assign({}, record, { data });
    const live = new Set();
    for (const rec of [old, this.last])
      if (rec) for (const d of Object.values(rec.manifest.objects)) live.add(d.sha256);
    for (const name of fs.readdirSync(this.dir))
      if (/^[a-f0-9]{64}$/.test(name) && !live.has(name)) fs.unlinkSync(this.path(name));
  }
}
module.exports = { Store, atomic, digest, idPattern, videoPattern };
