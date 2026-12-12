import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  lstat,
  symlink,
  rm,
  link,
  rename,
  readdir,
  chmod,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createStore } from "../lib/store.mjs";
import { createStorage } from "../lib/storage.mjs";
import { createNews } from "../lib/news.mjs";

async function fixture() {
  const vault = await mkdtemp(path.join(os.tmpdir(), "news-store-"));
  return { vault, store: createStore(vault) };
}
const prefs = () => ({ sources: [], editionSize: 6 });

test("new editions default to twenty stories and accept larger positive targets", async (t) => {
  const { vault, store } = await fixture();
  t.after(() => rm(vault, { recursive: true, force: true }));
  const source = {
    id: randomUUID(),
    url: "https://example.test/feed",
    kind: "feed",
    label: "Example",
  };
  const initial = await store.read();
  await store.writePreferences(initial.preferences.revision, {
    ...initial.preferences.value,
    sources: [source],
  });
  const articles = Array.from({ length: 35 }, (_, i) => ({
    id: "story-" + i,
    title: "Story " + i,
    url: "https://example.test/" + i,
    sourceId: source.id,
    source: source.label,
    publishedAt: null,
    excerpt: "",
  }));
  const news = createNews({
    store,
    sources: { collect: async () => ({ articles, warnings: [] }) },
    agent: { available: false },
  });
  t.after(() => news.close());
  assert.equal((await news.prepare()).edition.stories.length, 20);
  for (const size of [35, 1000]) {
    const state = await news.snapshot();
    await news.savePreferences({
      revision: state.preferences.revision,
      preferences: { ...state.preferences.value, editionSize: size },
    });
    assert.equal((await news.prepare()).edition.stories.length, 35);
    assert.equal((await store.read()).edition.stories.length, 35);
  }
  const state = await store.read();
  for (const editionSize of [0, -1, 1.5, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      store.writePreferences(state.preferences.revision, {
        ...state.preferences.value,
        editionSize,
      }),
      { code: "INVALID" },
    );
  }
});

test("persists preferences, detects stale revisions, and returns a vault-relative root", async () => {
  const { vault, store } = await fixture();
  const before = await store.read();
  assert.equal(store.root, path.join(".holi", "news"));
  const saved = await store.writePreferences(before.preferences.revision, prefs());
  await assert.rejects(store.writePreferences(before.preferences.revision, prefs()), {
    code: "CONFLICT",
  });
  assert.deepEqual(saved.preferences.value, prefs());
  const file = path.join(vault, store.root, "preferences.local.json");
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  assert.equal((await lstat(path.dirname(file))).mode & 0o777, 0o700);
});

test("detects whitespace edits and retains a readable edition with invalid preferences", async () => {
  const { vault, store } = await fixture();
  const initial = await store.read();
  const saved = await store.writePreferences(initial.preferences.revision, prefs());
  const edition = {
    day: "2026-01-01",
    mode: "source",
    generatedAt: "2026-01-01T00:00:00Z",
    stories: [],
  };
  await store.writeEdition(edition);
  const file = path.join(vault, store.root, "preferences.local.json");
  const raw = await readFile(file, "utf8");
  await writeFile(file, ` ${raw}`);
  await assert.rejects(store.writePreferences(saved.preferences.revision, prefs()), {
    code: "CONFLICT",
  });
  await writeFile(file, "{");
  const snapshot = await store.read();
  assert.ok(snapshot.preferenceError);
  assert.deepEqual(snapshot.edition, edition);
  await assert.rejects(store.writePreferences(snapshot.preferences.revision, prefs()), {
    code: "INVALID",
  });
});

test("serializes competing writes and creates immutable, bounded-id artifacts", async () => {
  const { store } = await fixture();
  const rev = (await store.read()).preferences.revision;
  const result = await Promise.allSettled([
    store.writePreferences(rev, prefs()),
    store.writePreferences(rev, { ...prefs(), editionSize: 5 }),
  ]);
  assert.equal(result.filter((x) => x.status === "fulfilled").length, 1);
  const id = randomUUID(),
    artifact = { prompt: "untrusted text" };
  await store.writeArtifact("input", id, artifact);
  assert.deepEqual(await store.readArtifact("input", id), artifact);
  await assert.rejects(store.writeArtifact("input", id, { prompt: "different" }), {
    code: "CONFLICT",
  });
  assert.throws(() => store.artifactPath("result", "../escape"), { code: "INVALID" });
  assert.match(store.artifactPath("result", id), /^\.holi[\\/]news[\\/]result-/);
});

test("refuses symlinked storage parents without writing outside the vault", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "news-escape-"));
  const vault = path.join(base, "vault"),
    outside = path.join(base, "outside");
  await mkdir(vault);
  await mkdir(outside);
  await symlink(outside, path.join(vault, ".holi"));
  const store = createStore(vault);
  await assert.rejects(store.read());
  assert.deepEqual(await (await import("node:fs/promises")).readdir(outside), []);
});

test("accepts UI UUID sources without topics and rejects unsafe URL preferences", async () => {
  const { store } = await fixture();
  const source = {
    id: randomUUID(),
    url: "https://news.example:443/feed",
    kind: "auto",
    label: "News",
  };
  const initial = await store.read();
  const saved = await store.writePreferences(initial.preferences.revision, {
    ...prefs(),
    sources: [source],
  });
  assert.deepEqual(saved.preferences.value.sources, [source]);
  for (const url of [
    "http://news.example/",
    "https://user:pass@news.example/",
    "https://news.example:8443/",
    "https://127.0.0.1/",
    "https://[::ffff:93.184.216.34]/",
  ]) {
    await assert.rejects(
      store.writePreferences(saved.preferences.revision, {
        ...prefs(),
        sources: [{ ...source, url }],
      }),
      { code: "INVALID" },
    );
  }
  await assert.rejects(
    store.writePreferences(saved.preferences.revision, {
      ...prefs(),
      sources: [source, source],
    }),
    { code: "INVALID" },
  );
});

test("canonicalizes a symlinked vault without chmodding a symlinked storage parent", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "news-alias-"));
  const vault = path.join(base, "vault"),
    alias = path.join(base, "alias");
  await mkdir(vault);
  await symlink(vault, alias);
  const store = createStore(alias);
  await store.writePreferences((await store.read()).preferences.revision, prefs());
  assert.deepEqual((await createStore(vault).read()).preferences.value, prefs());
  const outside = path.join(base, "outside");
  await mkdir(outside, { mode: 0o755 });
  await rm(path.join(vault, ".holi"), { recursive: true });
  await symlink(outside, path.join(vault, ".holi"));
  await assert.rejects(store.read());
  assert.equal((await lstat(outside)).mode & 0o777, 0o755);
});

test("returns safe last-valid feedback and preferences for malformed editable wrappers", async () => {
  const { vault, store } = await fixture();
  let snapshot = await store.read();
  const defaults = structuredClone(snapshot.preferences.value);
  snapshot = await store.writePreferences(snapshot.preferences.revision, {
    ...prefs(),
    editionSize: 4,
  });
  await store.writeFeedback(
    { dismissedArticleIds: ["story"] },
    snapshot.preferences.revision,
  );
  const root = path.join(vault, store.root);
  await writeFile(
    path.join(root, "feedback.local.json"),
    '{"dismissedArticleIds":null}',
  );
  await writeFile(path.join(root, "preferences.local.json"), "null");
  snapshot = await store.read();
  assert.ok(snapshot.preferenceError);
  assert.deepEqual(snapshot.feedback, { dismissedArticleIds: ["story"] });
  assert.equal(snapshot.preferences.value.editionSize, 4);
  const fresh = await createStore(vault).read();
  assert.deepEqual(fresh.feedback, { dismissedArticleIds: [] });
  assert.deepEqual(fresh.preferences.value, defaults);
});

test("never exposes malformed edition or attempt records to callers", async () => {
  const { vault, store } = await fixture();
  await store.read();
  for (const [name, value] of [
    ["edition", { stories: [null] }],
    ["attempt", { launchState: {} }],
  ]) {
    await writeFile(
      path.join(vault, store.root, `${name}.local.json`),
      JSON.stringify(value),
    );
  }
  const result = await store.read();
  assert.equal(result.edition, null);
  assert.equal(result.attempt, null);
  assert.ok(result.preferenceError);
  await assert.rejects(store.writeEdition({ stories: [] }), { code: "INVALID" });
  await assert.rejects(store.writeAttempt({ launchState: "invented" }), {
    code: "INVALID",
  });
});

test("refuses symlink and hardlinked data files and oversized immutable artifacts", async () => {
  const { vault, store } = await fixture();
  const revision = (await store.read()).preferences.revision;
  const outside = path.join(vault, "outside.json");
  await writeFile(outside, "{}", { mode: 0o600 });
  const file = path.join(vault, store.root, "preferences.local.json");
  await symlink(outside, file);
  await assert.rejects(store.read());
  await assert.rejects(store.writePreferences(revision, prefs()));
  await rm(file);
  await link(outside, file);
  await assert.rejects(store.read(), { code: "INVALID" });
  await assert.rejects(store.writePreferences(revision, prefs()), { code: "INVALID" });
  assert.equal(await readFile(outside, "utf8"), "{}");
  await rm(file);
  const id = randomUUID();
  const artifact = path.join(vault, store.artifactPath("input", id));
  await writeFile(artifact, "x".repeat(262145), { mode: 0o600 });
  await assert.rejects(store.readArtifact("input", id), { code: "INVALID" });
  await assert.rejects(store.writeArtifact("input", id, {}), { code: "INVALID" });
});

test(
  "refuses FIFO data files without blocking the storage reader",
  { timeout: 5000, skip: process.platform === "win32" },
  async () => {
    const { vault, store } = await fixture();
    const revision = (await store.read()).preferences.revision;
    const file = path.join(vault, store.root, "preferences.local.json");
    await promisify(execFile)("mkfifo", ["-m", "600", file]);
    await assert.rejects(store.read(), { code: "INVALID" });
    await assert.rejects(store.writePreferences(revision, prefs()), {
      code: "INVALID",
    });
    assert.ok((await lstat(file)).isFIFO());
  },
);

test("round-trips edition source ownership and attempt retirement and stop confirmations", async () => {
  const { store } = await fixture();
  const source = {
    id: randomUUID(),
    url: "https://news.example/feed",
    kind: "feed",
    label: "News",
  };
  const story = {
    id: "article",
    title: "Headline",
    url: "https://news.example/article",
    sourceId: source.id,
    source: source.label,
    publishedAt: null,
    excerpt: "Collected text",
  };
  const edition = {
    day: "2026-01-01",
    mode: "source",
    generatedAt: "2026-01-01T00:00:00.000Z",
    sources: [source],
    sourceRevision: "a".repeat(64),
    stories: [story],
  };
  assert.deepEqual((await store.writeEdition(edition)).edition, edition);
  const id = randomUUID();
  const attempt = {
    id,
    day: edition.day,
    inputHash: "b".repeat(64),
    contentHash: "c".repeat(64),
    inputRevision: (await store.read()).preferences.revision,
    name: `news-${edition.day}-${id}`,
    launchState: "starting",
    runId: null,
    retired: false,
    stopUnconfirmed: false,
    stopConfirmed: false,
  };
  await store.writeAttempt(attempt);
  assert.deepEqual((await store.read()).attempt, attempt);
  const stopping = {
    ...attempt,
    runId: "owned-run",
    launchState: "running",
    stopUnconfirmed: true,
  };
  await store.writeAttempt(stopping);
  assert.deepEqual((await store.read()).attempt, stopping);
  const retired = {
    ...stopping,
    retired: true,
    stopUnconfirmed: false,
    stopConfirmed: true,
    inputContentHash: "d".repeat(64),
  };
  await store.writeAttempt(retired);
  assert.deepEqual((await store.read()).attempt, retired);
  for (const changed of [
    { sources: [{ ...source, id: "not-a-uuid" }] },
    { sourceRevision: 42 },
    { stories: [{ ...story, sourceId: randomUUID() }] },
    { stories: [{ ...story, sourceId: 42 }] },
    { stories: [{ ...story, source: "Another source" }] },
    { stories: [{ ...story, title: 42 }] },
    { sources: undefined },
    { day: "2026-02-30" },
  ])
    await assert.rejects(store.writeEdition({ ...edition, ...changed }), {
      code: "INVALID",
    });
  for (const changed of [
    { contentHash: 42 },
    { inputContentHash: "bad" },
    { retired: "true" },
    { stopConfirmed: 1 },
    { stopUnconfirmed: null },
    { stopConfirmed: true, stopUnconfirmed: true },
    { inputRevision: [] },
    { name: "another-run" },
    { runId: "" },
  ])
    await assert.rejects(store.writeAttempt({ ...retired, ...changed }), {
      code: "INVALID",
    });
  assert.deepEqual((await store.read()).attempt, retired);
  assert.deepEqual((await store.read()).edition, edition);
});

test("rejects unsafe permissions and bounded JSON reads without replacing existing data", async () => {
  const { vault, store } = await fixture();
  const id = randomUUID(),
    file = path.join(vault, store.artifactPath("result", id));
  await store.writeArtifact("result", id, { stories: [] });
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  await chmod(file, 0o644);
  await assert.rejects(store.readArtifact("result", id), { code: "INVALID" });
  await assert.rejects(store.writeArtifact("result", id, {}), { code: "INVALID" });
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { stories: [] });
  await chmod(file, 0o600);
  await writeFile(file, " ".repeat(524289));
  await assert.rejects(store.readArtifact("result", id), { code: "INVALID" });
  const preferences = path.join(vault, store.root, "preferences.local.json");
  await writeFile(preferences, " ".repeat(65537), { mode: 0o600 });
  await assert.rejects(store.read(), { code: "INVALID" });
});

test("anchors reads and replacements while real intermediate parents are replaced", async () => {
  for (const parent of ["vault", ".holi"]) {
    const base = await mkdtemp(path.join(os.tmpdir(), "news-parent-race-"));
    const vault = path.join(base, "vault"),
      outside = path.join(base, "outside");
    await mkdir(vault);
    await mkdir(outside);
    const store = createStore(vault),
      id = randomUUID();
    await store.writeArtifact("result", id, { origin: "vault" });
    const file = path.basename(store.artifactPath("result", id));
    const outsideRoot =
      parent === "vault"
        ? path.join(outside, ".holi", "news")
        : path.join(outside, "news");
    await mkdir(outsideRoot, { recursive: true, mode: 0o755 });
    await writeFile(
      path.join(outsideRoot, file),
      JSON.stringify({ origin: "outside" }),
      { mode: 0o600 },
    );
    const original = parent === "vault" ? vault : path.join(vault, ".holi");
    const moved = path.join(base, "detached");
    await createStorage(vault)(async (directory) => {
      await directory.replace(
        file,
        Buffer.from(JSON.stringify({ origin: "updated" })),
        1024,
        async () => {
          await rename(original, moved);
          await symlink(outside, original);
          assert.deepEqual(JSON.parse(await directory.read(file, 1024)), {
            origin: "vault",
          });
        },
      );
      assert.deepEqual(JSON.parse(await directory.read(file, 1024)), {
        origin: "updated",
      });
    });
    assert.deepEqual(JSON.parse(await readFile(path.join(outsideRoot, file), "utf8")), {
      origin: "outside",
    });
    assert.deepEqual(await readdir(outsideRoot), [file]);
    assert.equal((await lstat(outsideRoot)).mode & 0o777, 0o755);
    const detachedRoot =
      parent === "vault" ? path.join(moved, ".holi", "news") : path.join(moved, "news");
    assert.deepEqual(
      JSON.parse(await readFile(path.join(detachedRoot, file), "utf8")),
      { origin: "updated" },
    );
    await assert.rejects(store.readArtifact("result", id));
  }
});

test("persists real News preparation and confirmed-stop metadata without schema errors", async () => {
  const { store } = await fixture();
  const source = {
    id: randomUUID(),
    url: "https://news.example/feed",
    kind: "feed",
    label: "News",
  };
  await store.writePreferences((await store.read()).preferences.revision, {
    ...prefs(),
    sources: [source],
  });
  let run;
  const agent = {
    available: true,
    async list() {
      return run ? [{ ...run }] : [];
    },
    async start({ name }) {
      run = { id: "owned-run", name, state: "running" };
      return { ...run };
    },
    async stop(id) {
      assert.equal(id, run.id);
      run = { ...run, state: "stopped" };
      return { ...run };
    },
  };
  const sources = {
    async collect() {
      return {
        articles: [
          {
            id: "article",
            title: "Headline",
            url: "https://news.example/article",
            sourceId: source.id,
            source: source.label,
            topic: source.topic,
            publishedAt: null,
            excerpt: "Collected text",
          },
        ],
        warnings: [],
      };
    },
  };
  const news = createNews({ store, sources, agent });
  try {
    const prepared = await news.prepare();
    assert.equal(prepared.edition.mode, "source");
    assert.equal(prepared.edition.stories.length, 1);
    assert.equal(prepared.preferenceError, null);
    const stopped = await news.stop();
    assert.equal(stopped.run, null);
    const persisted = await store.read();
    assert.equal(persisted.preferenceError, null);
    assert.equal(persisted.attempt.retired, true);
    assert.equal(persisted.attempt.stopConfirmed, true);
    assert.equal(persisted.attempt.stopUnconfirmed, false);
    assert.deepEqual(persisted.edition.sources, [source]);
    assert.equal(persisted.edition.stories[0].sourceId, source.id);
  } finally {
    await news.close();
  }
});

test("legacy topic preferences preserve source identity and counts without read-time rewrites", async () => {
  const { vault, store } = await fixture();
  const initial = await store.read();
  await store.writePreferences(initial.preferences.revision, prefs());
  const source = {
    id: randomUUID(),
    url: "https://news.example/legacy-page",
    kind: "page",
    label: "Legacy page",
  };
  const value = {
    sources: [{ ...source, topic: "Science" }],
    editionSize: 35,
    topics: { Science: "hide" },
  };
  const file = path.join(vault, store.root, "preferences.local.json");
  const original = JSON.stringify({ value, revision: "legacy" });
  await writeFile(file, original);
  const reopened = createStore(vault);
  const loaded = await reopened.read();
  assert.equal(loaded.preferenceError, null);
  assert.deepEqual(loaded.preferences.value, { sources: [source], editionSize: 35 });
  assert.equal(await readFile(file, "utf8"), original);
  await reopened.writePreferences(loaded.preferences.revision, {
    ...loaded.preferences.value,
    editionSize: 36,
  });
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).value, {
    sources: [source],
    editionSize: 36,
  });
});

test("invalid image alternatives cannot replace a readable edition", async (t) => {
  const { vault, store } = await fixture();
  t.after(() => rm(vault, { recursive: true, force: true }));
  const edition = {
    day: "2026-12-11",
    mode: "source",
    generatedAt: "2026-12-11T12:00:00Z",
    stories: [
      {
        id: "pictures",
        title: "Pictures",
        url: "https://example.test/story",
        source: "Example",
        publishedAt: null,
        excerpt: "",
        imageUrl: "https://example.test/first.png",
      },
    ],
  };
  await store.writeEdition(edition);
  for (const imageUrls of [
    ["http://example.test/image.png"],
    ["https://127.0.0.1/image.png"],
    ["https://user:password@example.test/image.png"],
    ["https://example.test/image.png", "https://example.test/image.png"],
    Array.from({ length: 25 }, (_, i) => `https://example.test/${i}.png`),
    "https://example.test/image.png",
  ]) {
    await assert.rejects(
      store.writeEdition({
        ...edition,
        stories: [{ ...edition.stories[0], imageUrls }],
      }),
      { code: "INVALID" },
    );
    assert.deepEqual((await store.read()).edition, edition);
  }
});

test("cancellation during the final asynchronous storage check preserves the saved bytes", async (t) => {
  const { vault } = await fixture();
  t.after(() => rm(vault, { recursive: true, force: true }));
  const withDirectory = createStorage(vault);
  const saved = Buffer.from("saved evidence");
  await withDirectory((directory) =>
    directory.replace("guard.local.json", saved, 1024),
  );
  let enter, release;
  const entered = new Promise((resolve) => {
    enter = resolve;
  });
  const released = new Promise((resolve) => {
    release = resolve;
  });
  const controller = new AbortController();
  const write = withDirectory((directory) =>
    directory.replace(
      "guard.local.json",
      Buffer.from("late evidence"),
      1024,
      async () => {
        enter();
        await released;
      },
      () => {
        if (controller.signal.aborted)
          throw Object.assign(new Error("Cancelled"), { code: "UNAVAILABLE" });
      },
    ),
  );
  const rejected = assert.rejects(write, { code: "UNAVAILABLE" });
  await entered;
  controller.abort();
  release();
  await rejected;
  assert.deepEqual(
    await withDirectory((directory) => directory.read("guard.local.json", 1024)),
    saved,
  );
  assert.deepEqual(await readdir(path.join(vault, ".holi/news")), ["guard.local.json"]);
});

test("automatic state uses byte revisions, refuses stale writes and preserves bytes on cancellation", async (t) => {
  const { vault, store } = await fixture();
  t.after(() => rm(vault, { recursive: true, force: true }));
  const initial = await store.readAutomatic();
  const claimed = {
    ...initial.value,
    reservation: { day: "2026-12-10", id: randomUUID() },
  };
  await store.writeAutomatic(claimed, { expectedKey: initial.key });
  const saved = await store.readAutomatic();
  const filename = path.join(vault, ".holi/news/auto.local.json");
  assert.equal((await lstat(filename)).mode & 0o777, 0o600);
  const bytes = await readFile(filename, "utf8");
  await writeFile(filename, bytes + "\n");
  const success = {
    ...claimed,
    lastGeneratedDay: "2026-12-10",
    lastGeneratedAt: "2026-12-10T12:00:00.000Z",
  };
  await assert.rejects(store.writeAutomatic(success, { expectedKey: saved.key }), {
    code: "CONFLICT",
  });
  assert.equal(await readFile(filename, "utf8"), bytes + "\n");
  await assert.rejects(
    store.writeAutomatic(success, {
      expectedKey: (await store.readAutomatic()).key,
      beforeCommit() {
        throw Object.assign(Error("Stopped"), { code: "UNAVAILABLE" });
      },
    }),
    { code: "UNAVAILABLE" },
  );
  assert.equal(await readFile(filename, "utf8"), bytes + "\n");
});
