import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  rm,
  readFile,
  writeFile,
  readdir,
  chmod,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../lib/store.mjs";

const hour = 3600000;
const time = (base, hours = 0) => new Date(base + hours * hour).toISOString();
const source = (label = "Example") => ({
  id: randomUUID(),
  url: `https://example.test/${label}/feed`,
  kind: "feed",
  label,
});
const article = (owner, id = "story", extra = {}) => ({
  id,
  sourceId: owner.id,
  source: owner.label,
  title: `Headline ${id}`,
  url: `https://example.test/${id}`,
  publishedAt: null,
  excerpt: "Collected evidence",
  ...extra,
});
async function fixture(t, sources = [source()]) {
  const vault = await mkdtemp(path.join(tmpdir(), "news-pool-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const store = createStore(vault);
  const initial = await store.read();
  await store.writePreferences(initial.preferences.revision, {
    sources,
    editionSize: 35,
  });
  return {
    vault,
    store,
    sources,
    base: Date.now(),
    root: path.join(vault, store.root),
  };
}
const collection = (articles, sourceSnapshot, at) => ({ articles, sourceSnapshot, at });
const edition = (sources, stories, at) => ({
  day: at.slice(0, 10),
  mode: "source",
  generatedAt: at,
  sources,
  stories,
});

test("recollection updates grounded content and pictures without renewing first observation or preference revision", async (t) => {
  const h = await fixture(t);
  const [owner] = h.sources;
  const revision = (await h.store.read()).preferences.revision;
  const first = time(h.base, -2);
  await h.store.mergeCollection(collection([article(owner)], h.sources, first), {
    expectedRevision: revision,
  });
  const reopened = createStore(h.vault);
  const imageUrls = [
    "https://example.test/first.png",
    "https://example.test/alternate.png",
  ];
  const updated = article(owner, "story", {
    title: "Updated headline",
    excerpt: "Updated evidence",
    imageUrl: imageUrls[0],
    imageUrls,
  });
  const pool = await reopened.mergeCollection(
    collection([updated], h.sources, time(h.base)),
    { expectedRevision: revision },
  );
  assert.deepEqual(pool.articles, [{ ...updated, discoveredAt: first }]);
  assert.equal(pool.observations[0].firstObservedAt, first);
  assert.equal(pool.observations[0].lastObservedAt, time(h.base));
  assert.deepEqual((await createStore(h.vault).readPool()).articles, pool.articles);
  assert.equal((await reopened.read()).preferences.revision, revision);
  await assert.rejects(
    reopened.mergeCollection(
      collection(
        [article(owner, "story", { imageUrls: ["http://example.test/unsafe.png"] })],
        h.sources,
        time(h.base),
      ),
    ),
    { code: "INVALID" },
  );
  assert.deepEqual((await reopened.readPool()).articles, pool.articles);
});

test("retention uses nonfuture publication dates and otherwise the durable observation, never the recollection time", async (t) => {
  const h = await fixture(t);
  const [owner] = h.sources;
  const at = time(h.base, -71);
  const items = [
    article(owner, "undated"),
    article(owner, "future", { publishedAt: time(h.base, 100) }),
    article(owner, "published", { publishedAt: time(h.base, -73) }),
    article(owner, "two-days-old", { publishedAt: time(h.base, -49) }),
  ];
  const pool = await h.store.mergeCollection(collection(items, h.sources, at));
  assert.deepEqual(
    new Set(pool.articles.map((item) => item.id)),
    new Set(["undated", "future", "published", "two-days-old"]),
  );
  await h.store.writeEdition(edition(h.sources, [items[0]], at));
  const saved = await h.store.read();
  assert.equal((await h.store.readPool({ at: time(h.base) })).articles.length, 3);
  const expired = await createStore(h.vault).mergeCollection(
    collection(items.slice(0, 2), h.sources, time(h.base, 1)),
  );
  assert.deepEqual(
    expired.articles.map((item) => item.id),
    ["two-days-old"],
  );
  assert.deepEqual((await h.store.read()).edition, saved.edition);
  assert.equal((await h.store.read()).editionKey, saved.editionKey);
  assert.deepEqual((await h.store.readPool({ at: time(h.base, 24) })).articles, []);
});

test("a newest-source flood cannot erase another source or either older age band", async (t) => {
  const sources = [source("Flood"), source("Quiet")];
  const h = await fixture(t, sources);
  await h.store.mergeCollection(
    collection(
      [
        article(sources[0], "one-day-old", { publishedAt: time(h.base, -30) }),
        article(sources[0], "two-days-old", { publishedAt: time(h.base, -60) }),
        article(sources[1], "quiet", { publishedAt: time(h.base, -50) }),
      ],
      sources,
      time(h.base, -1),
    ),
  );
  const flood = Array.from({ length: 5100 }, (_, i) =>
    article(sources[0], `flood-${i}`),
  );
  const pool = await h.store.mergeCollection(collection(flood, sources, time(h.base)));
  assert.equal(pool.articles.length, 1000);
  for (const id of ["one-day-old", "two-days-old", "quiet"])
    assert.ok(pool.articles.some((item) => item.id === id));
  const reopened = await createStore(h.vault).readPool({ at: time(h.base) });
  assert.deepEqual(reopened.articles, pool.articles);
  assert.equal(reopened.observations.length, 5000);
  await h.store.mergeCollection(
    collection([article(sources[0], "one-day-old")], sources, time(h.base, 1)),
  );
  const retained = (await h.store.readPool({ at: time(h.base, 1) })).articles.find(
    (item) => item.id === "one-day-old",
  );
  assert.equal(retained.discoveredAt, time(h.base, -1));
});

test("recipe ownership precedes deduplication and labels and prompts do not invalidate provenance", async (t) => {
  const sources = [source("First"), source("Second")];
  const h = await fixture(t, sources);
  const initialAt = time(h.base, -2);
  await h.store.mergeCollection(
    collection(
      sources.map((owner) => article(owner)),
      sources,
      initialAt,
    ),
  );
  assert.equal((await h.store.readPool()).articles.length, 2);
  const renamed = { ...sources[1], label: "Renamed", prompt: "Important releases" };
  let state = await h.store.read();
  await h.store.writePreferences(state.preferences.revision, {
    ...state.preferences.value,
    sources: [renamed],
  });
  const owned = await h.store.readPool();
  assert.equal(owned.articles.length, 1);
  assert.equal(owned.articles[0].sourceId, renamed.id);
  assert.equal(owned.articles[0].source, renamed.label);
  assert.equal(owned.articles[0].discoveredAt, initialAt);
  const changed = {
    ...renamed,
    kind: "listing",
    selectors: { items: "//article", title: ".//h2", link: ".//a/@href" },
  };
  state = await h.store.read();
  await h.store.writePreferences(state.preferences.revision, {
    ...state.preferences.value,
    sources: [changed],
  });
  assert.deepEqual((await h.store.readPool()).articles, []);
  assert.deepEqual(
    (
      await h.store.mergeCollection(
        collection([article(renamed)], [renamed], time(h.base)),
      )
    ).articles,
    [],
  );
  const replacement = await h.store.mergeCollection(
    collection([article(changed)], [changed], time(h.base)),
  );
  assert.equal(replacement.articles[0].discoveredAt, time(h.base));
  const edited = {
    ...changed,
    selectors: { ...changed.selectors, items: "//main/article" },
  };
  state = await h.store.read();
  await h.store.writePreferences(state.preferences.revision, {
    ...state.preferences.value,
    sources: [edited],
  });
  assert.deepEqual((await h.store.readPool()).articles, []);
  await assert.rejects(
    h.store.mergeCollection(collection([], [edited], time(h.base)), {
      expectedRevision: state.preferences.revision,
    }),
    { code: "CONFLICT" },
  );
});

test("migration uses recorded ownership, known listing observations, and image alternatives without rewriting legacy files", async (t) => {
  const owner = {
    ...source(),
    kind: "listing",
    selectors: { items: "//article", title: ".//h2", link: ".//a/@href" },
  };
  const h = await fixture(t, [owner]);
  const observed = time(h.base, -40);
  const images = [
    "https://example.test/picture.png",
    "https://example.test/alternate.png",
  ];
  const { sourceId, ...unowned } = article(owner, "unowned");
  const stories = [
    article(owner, "listing", { imageUrl: images[0], imageUrls: images }),
    article(owner, "known", { discoveredAt: time(h.base, -50) }),
    unowned,
  ];
  await h.store.observeListings([stories[0]], h.sources, observed);
  await h.store.writeEdition(edition(h.sources, stories, time(h.base, -1)));
  const state = await h.store.read();
  const prefFile = path.join(h.root, "preferences.local.json");
  await writeFile(
    prefFile,
    JSON.stringify({
      value: {
        ...state.preferences.value,
        sources: [{ ...owner, topic: "Legacy" }],
        topics: { Legacy: "hide" },
      },
      revision: "legacy",
    }),
  );
  await h.store.writeArtifact("input", randomUUID(), { evidence: "immutable" });
  const before = new Map(
    await Promise.all(
      (await readdir(h.root)).map(async (name) => [
        name,
        await readFile(path.join(h.root, name)),
      ]),
    ),
  );
  const reopened = createStore(h.vault);
  const pool = await reopened.readPool();
  assert.equal(pool.articles.length, 2);
  assert.equal(
    pool.articles.find((item) => item.id === "listing").discoveredAt,
    observed,
  );
  assert.equal(
    pool.articles.find((item) => item.id === "known").discoveredAt,
    time(h.base, -50),
  );
  assert.deepEqual(
    pool.articles.find((item) => item.id === "listing").imageUrls,
    images,
  );
  assert.deepEqual((await reopened.read()).preferences.value, {
    sources: [owner],
    editionSize: 35,
  });
  assert.deepEqual(new Set(await readdir(h.root)), new Set(before.keys()));
  await reopened.mergeCollection(collection([], h.sources, time(h.base)));
  for (const [name, bytes] of before)
    assert.deepEqual(await readFile(path.join(h.root, name)), bytes);
  assert.equal(
    (await createStore(h.vault).readPool()).articles.find(
      (item) => item.id === "listing",
    ).discoveredAt,
    observed,
  );
});

test("corrupt or unsafe rolling state preserves its bytes and does not disable a saved edition or settings", async (t) => {
  const h = await fixture(t);
  await h.store.writeEdition(edition(h.sources, [article(h.sources[0])], time(h.base)));
  const saved = await h.store.read();
  for (const [name, operation] of [
    [
      "pool.local.json",
      () => h.store.mergeCollection(collection([], h.sources, time(h.base))),
    ],
    ["visits.local.json", () => h.store.beginVisit(randomUUID(), time(h.base))],
  ]) {
    const file = path.join(h.root, name);
    for (const bytes of ["{", "null", '{"version":1}']) {
      await writeFile(file, bytes, { mode: 0o600 });
      await assert.rejects(operation(), { code: "INVALID" });
      assert.equal(await readFile(file, "utf8"), bytes);
      assert.deepEqual((await h.store.read()).edition, saved.edition);
      assert.equal((await h.store.read()).preferenceError, null);
    }
    await chmod(file, 0o644);
    await assert.rejects(operation(), { code: "INVALID" });
    await rm(file);
    const outside = path.join(h.vault, name);
    await writeFile(outside, "outside", { mode: 0o600 });
    await symlink(outside, file);
    await assert.rejects(operation());
    assert.equal(await readFile(outside, "utf8"), "outside");
    assert.deepEqual((await h.store.read()).edition, saved.edition);
    await rm(file);
  }
  await h.store.writePreferences(saved.preferences.revision, {
    ...saved.preferences.value,
    editionSize: 36,
  });
});

test("visits freeze their previous start across retries and exposures never advance the cutoff or preference revision", async (t) => {
  const h = await fixture(t);
  const first = randomUUID(),
    second = randomUUID(),
    third = randomUUID();
  const firstAt = time(h.base, -2),
    secondAt = time(h.base, -1);
  const before = await h.store.read();
  assert.deepEqual(await h.store.beginVisit(first, firstAt), {
    visitId: first,
    previousVisitAt: null,
  });
  await h.store.beginVisit(second, secondAt);
  const reopened = createStore(h.vault);
  assert.deepEqual(await reopened.beginVisit(second, time(h.base)), {
    visitId: second,
    previousVisitAt: firstAt,
  });
  assert.deepEqual(await reopened.beginVisit(first, time(h.base)), {
    visitId: first,
    previousVisitAt: null,
  });
  const published = await reopened.writeEdition(
    edition(h.sources, [article(h.sources[0])], time(h.base)),
  );
  await reopened.recordExposure(
    { visitId: second, editionKey: published.editionKey, articleIds: ["story"] },
    time(h.base),
    { expectedRevision: before.preferences.revision },
  );
  const context = await createStore(h.vault).readVisitContext(second);
  assert.equal(context.previousVisitAt, firstAt);
  assert.deepEqual(context.exposures, [{ articleId: "story", at: time(h.base) }]);
  assert.equal((await reopened.readVisitContext(first)).previousVisitAt, null);
  assert.deepEqual(await reopened.beginVisit(third, time(h.base, 1)), {
    visitId: third,
    previousVisitAt: secondAt,
  });
  assert.equal((await reopened.readVisitContext()).previousVisitAt, secondAt);
  assert.equal(
    (await reopened.read()).preferences.revision,
    before.preferences.revision,
  );
});

test("exposures require known visits, the current edition and eligible unique stories", async (t) => {
  const h = await fixture(t);
  const visitId = randomUUID();
  await h.store.beginVisit(visitId, time(h.base, -1));
  const saved = await h.store.writeEdition(
    edition(h.sources, [article(h.sources[0])], time(h.base)),
  );
  const payload = { visitId, editionKey: saved.editionKey, articleIds: ["story"] };
  for (const changed of [
    { visitId: randomUUID() },
    { articleIds: ["not-in-edition"] },
    { articleIds: ["story", "story"] },
    { articleIds: Array.from({ length: 121 }, (_, i) => `id-${i}`) },
  ])
    await assert.rejects(
      h.store.recordExposure({ ...payload, ...changed }, time(h.base)),
      { code: "INVALID" },
    );
  assert.deepEqual((await h.store.readVisitContext(visitId)).exposures, []);
  const newer = await h.store.writeEdition(
    edition(h.sources, [article(h.sources[0], "replacement")], time(h.base)),
    { expectedEditionKey: saved.editionKey },
  );
  await assert.rejects(h.store.recordExposure(payload, time(h.base)), {
    code: "CONFLICT",
  });
  await assert.rejects(
    h.store.writeEdition(saved.edition, { expectedEditionKey: saved.editionKey }),
    { code: "CONFLICT" },
  );
  assert.equal((await createStore(h.vault).read()).editionKey, newer.editionKey);
  const feedback = await h.store.writeFeedback(
    { dismissedArticleIds: ["replacement"] },
    newer.preferences.revision,
  );
  await assert.rejects(
    h.store.recordExposure(
      { ...payload, editionKey: newer.editionKey, articleIds: ["replacement"] },
      time(h.base),
      { expectedRevision: newer.preferences.revision },
    ),
    { code: "CONFLICT" },
  );
  await assert.rejects(
    h.store.recordExposure(
      { ...payload, editionKey: newer.editionKey, articleIds: ["replacement"] },
      time(h.base),
      { expectedRevision: feedback.preferences.revision },
    ),
    { code: "INVALID" },
  );
});

test("exposures age out while visit retry history retains the latest thirty-two starts", async (t) => {
  const h = await fixture(t);
  const first = randomUUID();
  await h.store.beginVisit(first, time(h.base, -74));
  const published = await h.store.writeEdition(
    edition(h.sources, [article(h.sources[0])], time(h.base, -74)),
  );
  await h.store.recordExposure(
    { visitId: first, editionKey: published.editionKey, articleIds: ["story"] },
    time(h.base, -73),
  );
  assert.deepEqual(
    (await h.store.readVisitContext(first, { at: time(h.base, -72) })).exposures,
    [{ articleId: "story", at: time(h.base, -73) }],
  );
  assert.deepEqual((await h.store.readVisitContext(first)).exposures, []);
  const visits = Array.from({ length: 33 }, () => randomUUID());
  for (let i = 0; i < visits.length; i++)
    await h.store.beginVisit(visits[i], time(h.base, -32 + i));
  const reopened = createStore(h.vault);
  await assert.rejects(reopened.readVisitContext(first), { code: "INVALID" });
  await assert.rejects(reopened.readVisitContext(visits[0]), { code: "INVALID" });
  assert.equal(
    (await reopened.beginVisit(visits[1], time(h.base))).previousVisitAt,
    time(h.base, -32),
  );
  assert.equal(
    (await reopened.readVisitContext(visits.at(-1))).previousVisitAt,
    time(h.base, -1),
  );
});
