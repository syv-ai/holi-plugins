import { mkdir, rename, lstat, rm, open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { publicSourceUrl } from './sources.mjs';

const defaults = { sources: [], editionSize: 6, topics: {} };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{16,64}$/i;
const limits = { 'preferences.local.json': 65536, 'feedback.local.json': 65536, 'edition.local.json': 524288, 'attempt.local.json': 65536 };
const fail = (code, message) => Object.assign(new Error(message), { code });
const object = value => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exact = (value, fields) => object(value) && Object.keys(value).sort().join(',') === [...fields].sort().join(',');
const topic = value => typeof value === 'string' && /^(?!__proto__$|constructor$|prototype$)[\p{L}\p{N}][\p{L}\p{N} _.-]{0,59}$/u.test(value);
const text = (value, max) => typeof value === 'string' && value.length <= max;
const iso = value => text(value, 40) && Number.isFinite(Date.parse(value));
const day = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && iso(value);

function validPreferences(v) {
  if (!exact(v, ['sources', 'editionSize', 'topics']) || !Array.isArray(v.sources) || v.sources.length > 20 || !Number.isInteger(v.editionSize) || v.editionSize < 1 || v.editionSize > 12 || !object(v.topics)) return false;
  const ids = new Set();
  for (const s of v.sources) {
    if (!exact(s, ['id', 'url', 'kind', 'label', 'topic']) || typeof s.id !== 'string' || !UUID.test(s.id) || ids.has(s.id) || !text(s.label, 100) || !s.label.trim() || !(s.topic === '' || topic(s.topic)) || !['auto', 'feed', 'page'].includes(s.kind) || !text(s.url, 2048)) return false;
    ids.add(s.id);
    try { publicSourceUrl(s.url); } catch { return false; }
  }
  return Object.entries(v.topics).every(([k, x]) => topic(k) && ['normal', 'less', 'hide'].includes(x));
}
function validFeedback(v) { return exact(v, ['dismissedArticleIds']) && Array.isArray(v.dismissedArticleIds) && v.dismissedArticleIds.length <= 10000 && v.dismissedArticleIds.every(x => text(x, 256)) && new Set(v.dismissedArticleIds).size === v.dismissedArticleIds.length; }
function validEdition(v) {
  return v === null || (exact(v, ['day', 'mode', 'generatedAt', 'stories']) && day(v.day) && ['source', 'agent'].includes(v.mode) && iso(v.generatedAt) && Array.isArray(v.stories) && v.stories.length <= 12 && v.stories.every(s => {
    if (!exact(s, ['id', 'title', 'url', 'source', 'topic', 'publishedAt', 'excerpt']) || !text(s.id, 256) || !s.id || !text(s.title, 300) || !text(s.source, 100) || !text(s.topic, 60) || !text(s.excerpt, 3000) || !(s.publishedAt === null || iso(s.publishedAt))) return false;
    try { return text(s.url, 2048) && Boolean(publicSourceUrl(s.url)); } catch { return false; }
  }));
}
function validAttempt(v) {
  return v === null || (exact(v, ['id', 'day', 'inputHash', 'inputRevision', 'name', 'launchState', 'runId']) && typeof v.id === 'string' && UUID.test(v.id) && day(v.day) && typeof v.inputHash === 'string' && HASH.test(v.inputHash) && text(v.inputRevision, 128) && text(v.name, 100) && ['starting', 'running', 'stopped', 'failed', 'completed', 'unknown'].includes(v.launchState) && (v.runId === null || text(v.runId, 256)));
}

export function createStore(vault) {
  const vaultPath = path.resolve(vault);
  let canonical;
  let root;
  let queue = Promise.resolve();
  let lastPreferences = structuredClone(defaults);
  let lastFeedback = { dismissedArticleIds: [] };
  const serialized = fn => { const result = queue.then(fn); queue = result.catch(() => {}); return result; };
  async function ensure() {
    canonical ??= realpath(vaultPath);
    const base = await canonical;
    let cursor = base;
    for (const segment of ['.holi', 'news']) {
      cursor = path.join(cursor, segment);
      try { await mkdir(cursor, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      const handle = await open(cursor, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isDirectory() || await realpath(cursor) !== cursor) throw fail('UNAVAILABLE', 'Unsafe storage directory');
        await handle.chmod(0o700);
      } finally { await handle.close(); }
    }
    root = cursor;
    return root;
  }
  async function parentSafe() {
    if (!root || await realpath(root) !== root || await realpath(path.dirname(root)) !== path.dirname(root)) throw fail('UNAVAILABLE', 'Unsafe storage directory');
  }
  function maximum(name) { return limits[name] ?? (name.startsWith('input-') ? 262144 : 524288); }
  async function raw(name, max = maximum(name)) {
    await ensure();
    let handle;
    try {
      await parentSafe();
      handle = await open(path.join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > max) throw fail('INVALID', 'Stored data is unsafe');
      await parentSafe();
      const chunks = [];
      let size = 0;
      while (true) {
        const buffer = Buffer.alloc(Math.min(16384, max + 1 - size));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        size += bytesRead;
        if (size > max) throw fail('INVALID', 'Stored data is too large');
        chunks.push(buffer.subarray(0, bytesRead));
      }
      await parentSafe();
      return Buffer.concat(chunks);
    } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    finally { await handle?.close(); }
  }
  async function readFileJson(name, fallback, max = maximum(name)) {
    const data = await raw(name, max);
    return data === null ? fallback : JSON.parse(data.toString('utf8'));
  }
  async function revision() {
    const pref = await raw('preferences.local.json'), feedback = await raw('feedback.local.json');
    return createHash('sha256').update(pref ?? '').update(Buffer.from([0])).update(feedback ?? '').digest('hex');
  }
  async function atomic(name, value, max = maximum(name), expected) {
    await ensure();
    const data = Buffer.from(JSON.stringify(value));
    if (data.length > max) throw fail('INVALID', 'Stored data is too large');
    const target = path.join(root, name), temp = path.join(root, `.${randomUUID()}.local.tmp`);
    try {
      const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
      const prior = await lstat(target).catch(e => e.code === 'ENOENT' ? null : Promise.reject(e));
      if (prior && (!prior.isFile() || prior.isSymbolicLink() || prior.nlink !== 1)) throw fail('UNAVAILABLE', 'Unsafe storage file');
      await parentSafe();
      if (expected !== undefined && await revision() !== expected) throw fail('CONFLICT', 'Stored data changed');
      await rename(temp, target);
    } finally { await rm(temp, { force: true }); }
  }
  async function snapshot() {
    const prefRaw = await raw('preferences.local.json'), feedRaw = await raw('feedback.local.json');
    let preferenceError = null;
    try {
      if (prefRaw) {
        const stored = JSON.parse(prefRaw);
        if (!exact(stored, ['value', 'revision']) || !text(stored.revision, 128) || !validPreferences(stored.value)) throw Error();
        lastPreferences = stored.value;
      } else lastPreferences = structuredClone(defaults);
    } catch { preferenceError = 'Preferences file is invalid'; }
    try {
      if (feedRaw) { const parsed = JSON.parse(feedRaw); if (!validFeedback(parsed)) throw Error(); lastFeedback = parsed; }
      else lastFeedback = { dismissedArticleIds: [] };
    } catch { preferenceError ||= 'Feedback file is invalid'; }
    let edition = null, attempt = null;
    try { edition = await readFileJson('edition.local.json', null); if (!validEdition(edition)) throw Error(); } catch { edition = null; preferenceError ||= 'Edition file is invalid'; }
    try { attempt = await readFileJson('attempt.local.json', null); if (!validAttempt(attempt)) throw Error(); } catch { attempt = null; preferenceError ||= 'Attempt file is invalid'; }
    const rev = createHash('sha256').update(prefRaw ?? '').update(Buffer.from([0])).update(feedRaw ?? '').digest('hex');
    return { preferences: { value: structuredClone(lastPreferences), revision: rev }, preferenceError, feedback: structuredClone(lastFeedback), edition, attempt };
  }
  async function check(expected) { const s = await snapshot(); if (s.preferenceError) throw fail('INVALID', s.preferenceError); if (s.preferences.revision !== expected) throw fail('CONFLICT', 'Stored data changed'); return s; }
  const api = {
    root: path.join('.holi', 'news'),
    read: snapshot,
    writePreferences: (expected, value) => serialized(async () => { if (!validPreferences(value)) throw fail('INVALID', 'Invalid preferences'); await check(expected); await atomic('preferences.local.json', { value, revision: randomUUID() }, undefined, expected); return api.read(); }),
    writeFeedback: (value, expected) => serialized(async () => { if (!validFeedback(value)) throw fail('INVALID', 'Invalid feedback'); await check(expected); await atomic('feedback.local.json', value, undefined, expected); return api.read(); }),
    writeEdition: (value, { expectedRevision } = {}) => serialized(async () => { if (!validEdition(value)) throw fail('INVALID', 'Invalid edition'); if (expectedRevision !== undefined) await check(expectedRevision); await atomic('edition.local.json', value, undefined, expectedRevision); return api.read(); }),
    writeAttempt: value => serialized(async () => { if (!validAttempt(value)) throw fail('INVALID', 'Invalid attempt'); await atomic('attempt.local.json', value); }),
    artifactPath(kind, id) { if (!['input', 'result'].includes(kind) || typeof id !== 'string' || !(UUID.test(id) || HASH.test(id))) throw fail('INVALID', 'Invalid artifact identifier'); return path.join('.holi', 'news', `${kind}-${id}.local.json`); },
    readArtifact: async (kind, id) => readFileJson(path.basename(api.artifactPath(kind, id)), null),
    writeArtifact: (kind, id, value) => serialized(async () => {
      const name = path.basename(api.artifactPath(kind, id)), max = maximum(name), next = Buffer.from(JSON.stringify(value));
      if (next.length > max) throw fail('INVALID', 'Artifact too large');
      if (kind === 'input') { const current = await raw(name); if (current) { if (!current.equals(next)) throw fail('CONFLICT', 'Artifact already exists'); return; } }
      await atomic(name, value, max);
    }),
  };
  return api;
}
