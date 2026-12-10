import { mkdir, readFile, rename, lstat, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const defaults = { sources: [], editionSize: 6, topics: {} };
const validPreferences = value => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === 3 && Array.isArray(value.sources)
  && value.sources.length <= 20 && Number.isInteger(value.editionSize)
  && value.editionSize >= 1 && value.editionSize <= 12
  && value.topics && typeof value.topics === 'object' && !Array.isArray(value.topics)
  && value.sources.every(s => s && typeof s.id === 'string' && s.id.length > 0
    && typeof s.url === 'string' && ['auto', 'feed', 'page'].includes(s.kind)
    && typeof s.label === 'string' && typeof s.topic === 'string');

export function createStore(vault) {
  const root = path.resolve(vault, '.holi', 'news');
  async function ensure() {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe storage directory');
    await import('node:fs/promises').then(({ chmod }) => chmod(root, 0o700));
  }
  async function read(name, fallback) {
    await ensure();
    try {
      const file = path.join(root, name);
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Unsafe storage file');
      return JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return fallback;
      throw error;
    }
  }
  async function write(name, value) {
    await ensure();
    const target = path.join(root, name);
    try {
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Unsafe storage file');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const temp = path.join(root, `.${randomUUID()}.local`);
    try {
      await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
      await rename(temp, target);
    } finally { await rm(temp, { force: true }); }
  }
  return {
    async read() {
      const [stored, feedback, edition, attempt] = await Promise.all([
        read('preferences.local.json', { value: defaults, revision: '' }),
        read('feedback.local.json', { dismissedArticleIds: [] }),
        read('edition.local.json', null), read('attempt.local.json', null)
      ]);
      let preferenceError = null;
      if (!validPreferences(stored.value)) preferenceError = 'Preferences file is invalid';
      const revision = createHash('sha256').update(JSON.stringify({ value: stored.value, feedback })).digest('hex');
      return { preferences: { value: validPreferences(stored.value) ? stored.value : defaults, revision }, preferenceError, feedback, edition, attempt };
    },
    async writePreferences(expectedRevision, value) {
      if (!validPreferences(value)) throw Object.assign(new Error('Invalid preferences'), { code: 'INVALID' });
      const snapshot = await this.read();
      if (snapshot.preferenceError) throw Object.assign(new Error(snapshot.preferenceError), { code: 'INVALID' });
      if (snapshot.preferences.revision !== expectedRevision) throw Object.assign(new Error('Preferences changed'), { code: 'CONFLICT' });
      await write('preferences.local.json', { value, revision: randomUUID() });
      return this.read();
    },
    writeFeedback: (value) => write('feedback.local.json', value),
    writeEdition: value => write('edition.local.json', value),
    writeAttempt: value => write('attempt.local.json', value),
    root
  };
}
