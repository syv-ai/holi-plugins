import { mkdir, readFile, rename, lstat, writeFile, rm, open, chmod, realpath } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const defaults = { sources: [], editionSize: 6, topics: {} };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{16,64}$/i;
const limits = { 'preferences.local.json': 65536, 'feedback.local.json': 65536, 'edition.local.json': 524288, 'attempt.local.json': 65536 };
const fail = (code, message) => Object.assign(new Error(message), { code });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, fields) => object(value) && Object.keys(value).sort().join(',') === [...fields].sort().join(',');

function validPreferences(v) {
  if (!exact(v, ['sources', 'editionSize', 'topics']) || !Array.isArray(v.sources) || v.sources.length > 20 || !Number.isInteger(v.editionSize) || v.editionSize < 1 || v.editionSize > 12 || !object(v.topics)) return false;
  const ids = new Set();
  for (const s of v.sources) {
    if (!exact(s, ['id', 'url', 'kind', 'label', 'topic']) || typeof s.id !== 'string' || !UUID.test(s.id) || ids.has(s.id) || typeof s.label !== 'string' || !s.label.trim() || s.label.length > 100 || typeof s.topic !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,59}$/u.test(s.topic) || !['auto', 'feed', 'page'].includes(s.kind)) return false;
    ids.add(s.id);
    try { const u = new URL(s.url); if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || (u.protocol === 'https:' && u.port) || s.url.length > 2048) return false; } catch { return false; }
  }
  return Object.entries(v.topics).every(([k, x]) => /^(?!__proto__$|constructor$|prototype$)[\p{L}\p{N}][\p{L}\p{N} _.-]{0,59}$/u.test(k) && ['normal', 'less', 'hide'].includes(x));
}
function validFeedback(v) { return exact(v, ['dismissedArticleIds']) && Array.isArray(v.dismissedArticleIds) && v.dismissedArticleIds.length <= 10000 && v.dismissedArticleIds.every(x => typeof x === 'string' && x.length <= 256) && new Set(v.dismissedArticleIds).size === v.dismissedArticleIds.length; }

export function createStore(vault) {
  const vaultPath = path.resolve(vault);
  const root = path.join(vaultPath, '.holi', 'news');
  let queue = Promise.resolve();
  const serialized = fn => { const result = queue.then(fn); queue = result.catch(() => {}); return result; };
  async function ensure() {
    const vaultReal = await realpath(vaultPath);
    let cursor = vaultReal;
    for (const segment of ['.holi', 'news']) {
      cursor = path.join(cursor, segment);
      try { await mkdir(cursor, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      const info = await lstat(cursor);
      if (!info.isDirectory() || info.isSymbolicLink() || await realpath(cursor) !== cursor) throw fail('UNAVAILABLE', 'Unsafe storage directory');
      await chmod(cursor, 0o700);
    }
    return vaultReal;
  }
  async function readFileJson(name, fallback, max = limits[name]) {
    await ensure();
    try {
      const file = path.join(root, name), info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > max) throw fail('INVALID', 'Stored data is unsafe');
      const handle = await open(file, 'r');
      try { const stat = await handle.stat(); if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw fail('INVALID', 'Stored data is unsafe'); return JSON.parse(await handle.readFile('utf8')); } finally { await handle.close(); }
    } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
  }
  async function raw(name) {
    await ensure();
    try { const file = path.join(root, name), info = await lstat(file); if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > limits[name]) throw fail('INVALID', 'Stored data is unsafe'); return await readFile(file); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }
  async function atomic(name, value, max = limits[name]) {
    await ensure(); const data = Buffer.from(JSON.stringify(value)); if (data.length > max) throw fail('INVALID', 'Stored data is too large');
    const target = path.join(root, name), temp = path.join(root, `.${randomUUID()}.local.tmp`);
    try {
      await writeFile(temp, data, { mode: 0o600, flag: 'wx' });
      const prior = await lstat(target).catch(e => e.code === 'ENOENT' ? null : Promise.reject(e));
      if (prior && (!prior.isFile() || prior.isSymbolicLink() || prior.nlink !== 1)) throw fail('UNAVAILABLE', 'Unsafe storage file');
      await rename(temp, target);
    } finally { await rm(temp, { force: true }); }
  }
  async function snapshot() {
    const prefRaw = await raw('preferences.local.json'), feedRaw = await raw('feedback.local.json');
    let stored = { value: defaults, revision: '' }, feedback = { dismissedArticleIds: [] }, preferenceError = null;
    try { if (prefRaw) { stored = JSON.parse(prefRaw); if (!exact(stored, ['value', 'revision']) || typeof stored.revision !== 'string' || !validPreferences(stored.value)) throw Error(); } } catch { preferenceError = 'Preferences file is invalid'; }
    try { if (feedRaw) { feedback = JSON.parse(feedRaw); if (!validFeedback(feedback)) throw Error(); } } catch { preferenceError = preferenceError || 'Feedback file is invalid'; }
    const edition = await readFileJson('edition.local.json', null);
    const attempt = await readFileJson('attempt.local.json', null);
    const revision = createHash('sha256').update(prefRaw ?? '').update(Buffer.from([0])).update(feedRaw ?? '').digest('hex');
    return { preferences: { value: validPreferences(stored.value) ? stored.value : defaults, revision }, preferenceError, feedback, edition, attempt, _validFeedback: !feedRaw || validFeedback(feedback) };
  }
  async function check(expected) { const s = await snapshot(); if (s.preferenceError) throw fail('INVALID', s.preferenceError); if (s.preferences.revision !== expected) throw fail('CONFLICT', 'Stored data changed'); return s; }
  const api = {
    root: path.relative(vaultPath, root),
    read: async () => { const { _validFeedback, ...s } = await snapshot(); return s; },
    writePreferences: (expected, value) => serialized(async () => { if (!validPreferences(value)) throw fail('INVALID', 'Invalid preferences'); await check(expected); await atomic('preferences.local.json', { value, revision: randomUUID() }); return api.read(); }),
    writeFeedback: (value, expected) => serialized(async () => { if (!validFeedback(value)) throw fail('INVALID', 'Invalid feedback'); const s = await check(expected); if (!s._validFeedback) throw fail('INVALID', 'Feedback file is invalid'); await atomic('feedback.local.json', value); return api.read(); }),
    writeEdition: (value, { expectedRevision } = {}) => serialized(async () => { if (expectedRevision !== undefined) await check(expectedRevision); await atomic('edition.local.json', value); return api.read(); }),
    writeAttempt: value => serialized(() => atomic('attempt.local.json', value)),
    artifactPath(kind, id) { if (!['input', 'result'].includes(kind) || !(UUID.test(id) || HASH.test(id))) throw fail('INVALID', 'Invalid artifact identifier'); return path.relative(vaultPath, path.join(root, `${kind}-${id}.local.json`)); },
    readArtifact: async (kind, id) => { const rel = api.artifactPath(kind, id), name = path.basename(rel), max = kind === 'input' ? 262144 : 524288; return readFileJson(name, null, max); },
    writeArtifact: (kind, id, value) => serialized(async () => { const rel = api.artifactPath(kind, id), name = path.basename(rel), max = kind === 'input' ? 262144 : 524288; if (kind === 'input') { const current = await raw(name); const next = Buffer.from(JSON.stringify(value)); if (next.length > max) throw fail('INVALID', 'Artifact too large'); if (current) { if (!current.equals(next)) throw fail('CONFLICT', 'Artifact already exists'); return; } await atomic(name, value, max); } else await atomic(name, value, max); }),
  };
  return api;
}
