import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, lstat, symlink, rm, link } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createStore } from '../lib/store.mjs';

async function fixture() {
  const vault = await mkdtemp(path.join(os.tmpdir(), 'news-store-'));
  return { vault, store: createStore(vault) };
}
const prefs = () => ({ sources: [], editionSize: 6, topics: {} });

test('persists preferences, detects stale revisions, and returns a vault-relative root', async () => {
  const { vault, store } = await fixture();
  const before = await store.read();
  assert.equal(store.root, path.join('.holi', 'news'));
  const saved = await store.writePreferences(before.preferences.revision, prefs());
  await assert.rejects(store.writePreferences(before.preferences.revision, prefs()), { code: 'CONFLICT' });
  assert.deepEqual(saved.preferences.value, prefs());
  const file = path.join(vault, store.root, 'preferences.local.json');
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  assert.equal((await lstat(path.dirname(file))).mode & 0o777, 0o700);
});

test('detects whitespace edits and retains a readable edition with invalid preferences', async () => {
  const { vault, store } = await fixture();
  const initial = await store.read();
  const saved = await store.writePreferences(initial.preferences.revision, prefs());
  const edition = { day: '2026-01-01', mode: 'source', generatedAt: '2026-01-01T00:00:00Z', stories: [] };
  await store.writeEdition(edition);
  const file = path.join(vault, store.root, 'preferences.local.json');
  const raw = await readFile(file, 'utf8');
  await writeFile(file, ` ${raw}`);
  await assert.rejects(store.writePreferences(saved.preferences.revision, prefs()), { code: 'CONFLICT' });
  await writeFile(file, '{');
  const snapshot = await store.read();
  assert.ok(snapshot.preferenceError);
  assert.deepEqual(snapshot.edition, edition);
  await assert.rejects(store.writePreferences(snapshot.preferences.revision, prefs()), { code: 'INVALID' });
});

test('serializes competing writes and creates immutable, bounded-id artifacts', async () => {
  const { store } = await fixture();
  const rev = (await store.read()).preferences.revision;
  const result = await Promise.allSettled([
    store.writePreferences(rev, prefs()), store.writePreferences(rev, { ...prefs(), editionSize: 5 })
  ]);
  assert.equal(result.filter(x => x.status === 'fulfilled').length, 1);
  const id = randomUUID(), artifact = { prompt: 'untrusted text' };
  await store.writeArtifact('input', id, artifact);
  assert.deepEqual(await store.readArtifact('input', id), artifact);
  await assert.rejects(store.writeArtifact('input', id, { prompt: 'different' }), { code: 'CONFLICT' });
  assert.throws(() => store.artifactPath('result', '../escape'), { code: 'INVALID' });
  assert.match(store.artifactPath('result', id), /^\.holi[\\/]news[\\/]result-/);
});

test('refuses symlinked storage parents without writing outside the vault', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'news-escape-'));
  const vault = path.join(base, 'vault'), outside = path.join(base, 'outside');
  await mkdir(vault); await mkdir(outside); await symlink(outside, path.join(vault, '.holi'));
  const store = createStore(vault);
  await assert.rejects(store.read());
  assert.deepEqual(await (await import('node:fs/promises')).readdir(outside), []);
});

test('accepts UI UUID sources with blank topics and rejects unsafe URL preferences', async () => {
  const { store } = await fixture();
  const source = { id: randomUUID(), url: 'https://news.example:443/feed', kind: 'auto', label: 'News', topic: '' };
  const initial = await store.read();
  const saved = await store.writePreferences(initial.preferences.revision, { ...prefs(), sources: [source] });
  assert.deepEqual(saved.preferences.value.sources, [source]);
  for (const url of ['http://news.example/', 'https://user:pass@news.example/', 'https://news.example:8443/', 'https://127.0.0.1/', 'https://[::ffff:93.184.216.34]/']) {
    await assert.rejects(store.writePreferences(saved.preferences.revision, { ...prefs(), sources: [{ ...source, url }] }), { code: 'INVALID' });
  }
  await assert.rejects(store.writePreferences(saved.preferences.revision, { ...prefs(), sources: [source, source] }), { code: 'INVALID' });
});

test('canonicalizes a symlinked vault without chmodding a symlinked storage parent', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'news-alias-'));
  const vault = path.join(base, 'vault'), alias = path.join(base, 'alias');
  await mkdir(vault); await symlink(vault, alias);
  const store = createStore(alias);
  await store.writePreferences((await store.read()).preferences.revision, prefs());
  assert.deepEqual((await createStore(vault).read()).preferences.value, prefs());
  const outside = path.join(base, 'outside');
  await mkdir(outside, { mode: 0o755 });
  await rm(path.join(vault, '.holi'), { recursive: true });
  await symlink(outside, path.join(vault, '.holi'));
  await assert.rejects(store.read());
  assert.equal((await lstat(outside)).mode & 0o777, 0o755);
});

test('returns safe last-valid feedback and preferences for malformed editable wrappers', async () => {
  const { vault, store } = await fixture();
  let snapshot = await store.read();
  snapshot = await store.writePreferences(snapshot.preferences.revision, { ...prefs(), editionSize: 4 });
  await store.writeFeedback({ dismissedArticleIds: ['story'] }, snapshot.preferences.revision);
  const root = path.join(vault, store.root);
  await writeFile(path.join(root, 'feedback.local.json'), '{"dismissedArticleIds":null}');
  await writeFile(path.join(root, 'preferences.local.json'), 'null');
  snapshot = await store.read();
  assert.ok(snapshot.preferenceError);
  assert.deepEqual(snapshot.feedback, { dismissedArticleIds: ['story'] });
  assert.equal(snapshot.preferences.value.editionSize, 4);
  const fresh = await createStore(vault).read();
  assert.deepEqual(fresh.feedback, { dismissedArticleIds: [] });
  assert.deepEqual(fresh.preferences.value, prefs());
});

test('never exposes malformed edition or attempt records to callers', async () => {
  const { vault, store } = await fixture();
  await store.read();
  for (const [name, value] of [['edition', { stories: [null] }], ['attempt', { launchState: {} }]]) {
    await writeFile(path.join(vault, store.root, `${name}.local.json`), JSON.stringify(value));
  }
  const result = await store.read();
  assert.equal(result.edition, null);
  assert.equal(result.attempt, null);
  assert.ok(result.preferenceError);
  await assert.rejects(store.writeEdition({ stories: [] }), { code: 'INVALID' });
  await assert.rejects(store.writeAttempt({ launchState: 'invented' }), { code: 'INVALID' });
});

test('refuses symlink and hardlinked data files and oversized immutable artifacts', async () => {
  const { vault, store } = await fixture();
  await store.read();
  const outside = path.join(vault, 'outside.json');
  await writeFile(outside, '{}');
  const file = path.join(vault, store.root, 'preferences.local.json');
  await symlink(outside, file);
  await assert.rejects(store.read());
  await rm(file);
  await link(outside, file);
  await assert.rejects(store.read());
  await rm(file);
  const id = randomUUID();
  const artifact = path.join(vault, store.artifactPath('input', id));
  await writeFile(artifact, 'x'.repeat(262145));
  await assert.rejects(store.readArtifact('input', id), { code: 'INVALID' });
  await assert.rejects(store.writeArtifact('input', id, {}), { code: 'INVALID' });
});


test('refuses FIFO data files without blocking the storage reader', { timeout: 5000, skip: process.platform === 'win32' }, async () => {
  const { vault, store } = await fixture();
  await store.read();
  await promisify(execFile)('mkfifo', [path.join(vault, store.root, 'preferences.local.json')]);
  await assert.rejects(store.read(), { code: 'INVALID' });
});
