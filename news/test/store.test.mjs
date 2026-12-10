import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, lstat, symlink, mkfifo } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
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
  await store.writePreferences(initial.preferences.revision, prefs());
  const edition = { day: '2026-01-01', mode: 'source', generatedAt: '2026-01-01T00:00:00Z', stories: [] };
  await store.writeEdition(edition);
  const file = path.join(vault, store.root, 'preferences.local.json');
  const raw = await readFile(file, 'utf8');
  await writeFile(file, ` ${raw}`);
  await assert.rejects(store.writePreferences(initial.preferences.revision, prefs()), { code: 'CONFLICT' });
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
