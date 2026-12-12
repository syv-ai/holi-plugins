import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createStore } from "../lib/store.mjs";
import { createNews } from "../lib/news.mjs";
import { createSourceReader } from "../lib/sources.mjs";
import { Readable } from "node:stream";

const sourceA = {
  id: "67636c3d-52d1-4eb6-995a-aa573061da62",
  url: "https://a.example/feed",
  kind: "feed",
  label: "A",
  topic: "science",
};
const sourceB = {
  id: "ee66a925-8851-4a14-8d75-f82ca9cde557",
  url: "https://b.example/",
  kind: "page",
  label: "B",
  topic: "world",
};
const article = (id, source = sourceA, publishedAt = "2026-12-10T09:00:00.000Z") => ({
  id,
  title: `Title ${id}`,
  url: `https://${source.label.toLowerCase()}.example/${id}`,
  sourceId: source.id,
  source: source.label,
  topic: source.topic,
  publishedAt,
  excerpt: `Reported facts about ${id}. More source detail follows.`,
});

async function readInput(store, id) {
  const input = await store.readArtifact("input", id);
  if (input.version === 2) {
    const chunks = await Promise.all(
      input.chunks.map((chunk) => store.readArtifact("input", chunk.id)),
    );
    Object.defineProperty(input, "articles", {
      value: chunks.flatMap((chunk) => chunk.articles),
      enumerable: false,
    });
  }
  return input;
}

async function fixture(
  t,
  { available = true, articles = [article("a"), article("b", sourceB)] } = {},
) {
  const vault = await mkdtemp(path.join(tmpdir(), "news-outcomes-"));
  const store = createStore(vault);
  await store.writePreferences((await store.read()).preferences.revision, {
    sources: [sourceA, sourceB],
    editionSize: 6,
    topics: {},
  });
  const runs = [];
  let starts = 0,
    stops = 0,
    lostReceipt = false,
    rejectList = false,
    rejectStop = false;
  let clock = new Date(2026, 11, 10, 12);
  let collect = async () => ({ articles, warnings: [] });
  const agent = {
    available,
    async start({ prompt, name }) {
      starts++;
      const record = { id: randomUUID(), provider: "pi", name, state: "running" };
      runs.push({ record, prompt });
      if (lostReceipt) throw Error("Transport lost after launch");
      return structuredClone(record);
    },
    async list() {
      if (rejectList) throw Error("Grant revoked");
      return runs.map((run) => structuredClone(run.record));
    },
    async stop(id) {
      stops++;
      const run = runs.find((item) => item.record.id === id);
      if (!run) throw Error("Unknown run");
      if (rejectStop) {
        run.record.state = "failed";
        run.record.error = "Could not stop session";
        if (rejectStop === "receipt") return structuredClone(run.record);
        throw Error("Could not stop session");
      }
      if (
        ["running", "starting", "failed"].includes(run.record.state) ||
        run.record.error
      ) {
        run.record.state = "stopped";
        delete run.record.error;
      }
      return structuredClone(run.record);
    },
  };
  const instances = [];
  const reopen = (storage = store) => {
    const news = createNews({
      store: storage,
      sources: { collect: (...args) => collect(...args) },
      agent,
      now: () => clock,
    });
    instances.push(news);
    return news;
  };
  const news = reopen();
  t.after(async () => {
    await Promise.all(instances.map((instance) => instance.close()));
    await rm(vault, { recursive: true, force: true });
  });
  return {
    news,
    store,
    runs,
    reopen,
    vault,
    get starts() {
      return starts;
    },
    get stops() {
      return stops;
    },
    loseReceipt() {
      lostReceipt = true;
    },
    rejectList(value = true) {
      rejectList = value;
    },
    rejectStop(value = true) {
      rejectStop = value;
    },
    setAvailable(value) {
      agent.available = value;
    },
    setCollect(fn) {
      collect = fn;
    },
    setClock(value) {
      clock = new Date(value);
    },
    tomorrow() {
      clock = new Date(2026, 11, 11, 12);
    },
    async result(change = (value) => value) {
      const { attempt } = await store.read();
      const input = await readInput(store, attempt.id);
      const result = change(
        {
          version: 1,
          attemptId: attempt.id,
          day: attempt.day,
          inputHash: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
          stories: [
            {
              articleId: input.articles[0].id,
              excerpt: input.articles[0].excerpt.slice(0, 20),
            },
          ],
        },
        input,
      );
      await store.writeArtifact("result", attempt.id, result);
      runs.find((run) => run.record.name === attempt.name).record.state = "completed";
      return { input, attempt, result };
    },
  };
}

async function edit(news, mutate) {
  const state = await news.snapshot();
  const preferences = structuredClone(state.preferences.value);
  mutate(preferences);
  return news.savePreferences({ revision: state.preferences.revision, preferences });
}

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test("legacy topics do not filter stories or reach the agent", async (t) => {
  const f = await fixture(t, { articles: [article("a"), article("b")] });
  await edit(f.news, (preferences) => {
    preferences.topics = { science: "hide" };
  });
  const state = await f.news.prepare();
  assert.deepEqual(
    state.edition.stories.map((story) => story.id),
    ["a", "b"],
  );
  assert.equal(Object.hasOwn(state.preferences.value, "topics"), false);
  assert.ok(
    state.preferences.value.sources.every((source) => !Object.hasOwn(source, "topic")),
  );
  assert.ok(state.edition.stories.every((story) => !Object.hasOwn(story, "topic")));
  const { attempt } = await f.store.read();
  const input = await readInput(f.store, attempt.id);
  assert.equal(Object.hasOwn(input.preferences, "topics"), false);
  assert.ok(input.articles.every((story) => !Object.hasOwn(story, "topic")));
});

test("unapproved collection publishes a finite source edition without launching", async (t) => {
  const f = await fixture(t, { available: false });
  const state = await f.news.prepare();
  assert.equal(state.edition.mode, "source");
  assert.equal(state.edition.day, "2026-12-10");
  assert.deepEqual(
    state.edition.stories.map((story) => story.id),
    ["a", "b"],
  );
  assert.equal(state.agentAvailable, false);
  assert.equal(f.starts, 0);
});

test("agent editorial order survives publication reopen and feedback filtering", async (t) => {
  const articles = [
    article("a"),
    article("b", sourceB, "2026-12-09T09:00:00.000Z"),
    article("c", sourceB, "2026-12-08T09:00:00.000Z"),
  ];
  const f = await fixture(t, { articles });
  await f.news.prepare();
  await f.result((result, input) => ({
    ...result,
    stories: ["c", "b", "a"].map((id) => ({
      articleId: id,
      excerpt: input.articles.find((item) => item.id === id).excerpt.slice(0, 20),
    })),
  }));
  assert.deepEqual(
    (await f.news.snapshot()).edition.stories.map((story) => story.id),
    ["c", "b", "a"],
  );
  const reopened = f.reopen();
  const state = await reopened.snapshot();
  assert.deepEqual(
    state.edition.stories.map((story) => story.id),
    ["c", "b", "a"],
  );
  await reopened.feedback({
    revision: state.preferences.revision,
    articleId: "c",
    action: "not-interested",
  });
  assert.deepEqual(
    (await reopened.snapshot()).edition.stories.map((story) => story.id),
    ["b", "a"],
  );
});

test("curation can select genuine title-only items without inventing excerpt text", async (t) => {
  const f = await fixture(t, { articles: [{ ...article("headline"), excerpt: "" }] });
  await f.news.prepare();
  await f.result();
  const state = await f.news.snapshot();
  assert.equal(state.edition.mode, "agent");
  assert.deepEqual(
    state.edition.stories.map((story) => [story.id, story.excerpt]),
    [["headline", ""]],
  );
  assert.deepEqual(state.warnings, []);
});

test("curation cannot omit an available excerpt or invent one for a title-only item", async (t) => {
  for (const [original, proposed] of [
    ["Real source excerpt", ""],
    ["", "Invented description"],
  ]) {
    const f = await fixture(t, {
      articles: [{ ...article("headline"), excerpt: original }],
    });
    await f.news.prepare();
    await f.result((result) => ({
      ...result,
      stories: [{ articleId: "headline", excerpt: proposed }],
    }));
    const state = await f.news.snapshot();
    assert.equal(state.edition.mode, "source");
    assert.equal(state.edition.stories[0].excerpt, original);
    assert.ok(state.warnings.length > 0);
  }
});

test("ordinary file writes can publish agent output without weakening private permissions", async (t) => {
  const f = await fixture(t);
  await f.news.prepare();
  const { attempt } = await f.store.read();
  const input = await readInput(f.store, attempt.id);
  const result = {
    version: 1,
    attemptId: attempt.id,
    day: attempt.day,
    inputHash: attempt.inputHash,
    stories: [
      {
        articleId: input.articles[0].id,
        excerpt: input.articles[0].excerpt.slice(0, 20),
      },
    ],
  };
  await writeFile(
    path.join(f.vault, f.store.artifactPath("result", attempt.id)),
    JSON.stringify(result),
  );
  f.runs[0].record.state = "completed";
  assert.equal((await f.news.snapshot()).edition.mode, "agent");
});

test("fallback precedes curation, exact artifact prompt produces grounded completion, unchanged preparation does not relaunch", async (t) => {
  const f = await fixture(t);
  const initial = await f.news.prepare();
  assert.equal(initial.edition.mode, "source");
  assert.equal(initial.run.canStop, true);
  assert.equal(initial.editionPending, true);
  const { input, attempt, result } = await f.result();
  const prompt = f.runs[0].prompt;
  for (const required of [
    f.store.artifactPath("input", attempt.id),
    f.store.artifactPath("result", attempt.id),
    attempt.id,
    attempt.inputHash,
    attempt.day,
    "articleId",
    "excerpt",
  ])
    assert.ok(prompt.includes(required));
  assert.ok(prompt.length <= 100000);
  assert.equal(prompt.includes(input.articles[0].excerpt), false);
  const state = await f.news.snapshot();
  assert.equal(state.edition.mode, "agent");
  assert.equal(state.editionPending, false);
  assert.equal(state.run, null);
  assert.equal(state.edition.stories[0].url, input.articles[0].url);
  assert.equal(state.edition.stories[0].excerpt, result.stories[0].excerpt);
  const retiredAttempt = (await f.store.read()).attempt;
  f.setClock(new Date(2026, 11, 10, 13));
  const collected = await f.news.collect();
  assert.deepEqual(collected.edition, state.edition);
  assert.deepEqual((await f.store.read()).attempt, retiredAttempt);
  const unchanged = await f.news.prepare();
  assert.equal(f.starts, 1);
  assert.deepEqual(unchanged.edition, state.edition);
  f.setCollect(async () => ({
    articles: [{ ...article("a"), title: "A significant update" }],
    warnings: [],
  }));
  await f.news.prepare();
  assert.equal(f.starts, 2);
});

test("invalid completed artifacts retain fallback, warn, and retire rather than becoming stuck", async (t) => {
  const cases = [
    (value) => ({ ...value, extra: true }),
    (value) => {
      delete value.inputHash;
      return value;
    },
    (value) => ({ ...value, version: 2 }),
    (value) => ({ ...value, day: "2026-12-09" }),
    (value) => ({ ...value, attemptId: randomUUID() }),
    (value) => ({ ...value, inputHash: "0".repeat(64) }),
    (value) => ({ ...value, stories: [] }),
    (value) => ({ ...value, stories: [...value.stories, ...value.stories] }),
    (value) => ({
      ...value,
      stories: [{ articleId: "invented", excerpt: "Reported" }],
    }),
    (value) => ({
      ...value,
      stories: [{ ...value.stories[0], url: "https://invented.example" }],
    }),
    (value) => ({ ...value, stories: [{ articleId: value.stories[0].articleId }] }),
    (value) => ({
      ...value,
      stories: [{ articleId: value.stories[0].articleId, excerpt: "Not in source" }],
    }),
    (value) => ({
      ...value,
      stories: [{ articleId: value.stories[0].articleId, excerpt: "x".repeat(601) }],
    }),
    (value) => ({
      ...value,
      stories: [{ articleId: value.stories[0].articleId, excerpt: "" }],
    }),
    (value) => ({
      ...value,
      stories: Array.from({ length: 7 }, (_, i) => ({
        articleId: `article-${i}`,
        excerpt: "Reported",
      })),
    }),
  ];
  for (const [index, change] of cases.entries())
    await t.test(`invalid result ${index + 1}`, async (t) => {
      const f = await fixture(t);
      await f.news.prepare();
      await f.result(change);
      const state = await f.news.snapshot();
      assert.equal(state.edition.mode, "source");
      assert.equal(state.run, null);
      assert.equal(state.editionPending, false);
      assert.ok(state.warnings.length > 0);
      await f.news.prepare();
      assert.equal(f.starts, 1);
    });
});

test("candidate input tampering invalidates even a self-consistent forged result", async (t) => {
  const f = await fixture(t);
  await f.news.prepare();
  const { input, attempt } = await f.result();
  const chunk = await f.store.readArtifact("input", input.chunks[0].id);
  chunk.articles[0].url = "https://forged.example/";
  await writeFile(
    path.join(f.vault, f.store.artifactPath("input", input.chunks[0].id)),
    JSON.stringify(chunk),
  );
  await f.store.writeArtifact("result", attempt.id, {
    version: 1,
    attemptId: attempt.id,
    day: attempt.day,
    inputHash: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
    stories: [
      {
        articleId: input.articles[0].id,
        excerpt: input.articles[0].excerpt.slice(0, 20),
      },
    ],
  });
  const state = await f.news.snapshot();
  assert.equal(state.edition.mode, "source");
  assert.equal(state.run, null);
  assert.ok(state.warnings.length);
});

test("lost start receipt recovers by unique name after reopen without duplicate launch", async (t) => {
  const f = await fixture(t);
  f.loseReceipt();
  const state = await f.news.prepare();
  assert.equal(state.edition.mode, "source");
  await f.news.close();
  const reopened = f.reopen();
  const recovered = await reopened.snapshot();
  assert.equal(recovered.run.state, "running");
  assert.equal(recovered.run.canStop, true);
  assert.equal((await reopened.prepare()).edition.mode, "source");
  await reopened.stop();
  assert.equal(f.stops, 1);
  assert.equal(f.starts, 1);
});

test("missing owned records and revoked listing block agent replacement but allow source refresh", async (t) => {
  const f = await fixture(t);
  await f.news.prepare();
  const saved = f.runs.pop();
  await f.news.close();
  const reopened = f.reopen();
  assert.equal((await reopened.snapshot()).run.state, "unknown");
  assert.equal((await reopened.prepare()).edition.mode, "source");
  f.runs.push(saved);
  f.rejectList();
  const state = await reopened.snapshot();
  assert.equal(state.edition.mode, "source");
  assert.equal(state.run.canStop, true);
  assert.equal((await reopened.prepare()).edition.mode, "source");
  f.rejectList(false);
  assert.equal((await reopened.snapshot()).run.state, "running");
  assert.equal(f.starts, 1);
});

test("failed stop persists uncertainty through close and later terminal observation until positive stop receipt", async (t) => {
  const f = await fixture(t);
  await f.news.prepare();
  f.rejectStop();
  await assert.rejects(f.news.stop(), { code: "UNAVAILABLE" });
  await f.news.close();
  const reopened = f.reopen();
  assert.equal((await reopened.snapshot()).run.canStop, true);
  f.runs[0].record.state = "completed";
  assert.equal((await reopened.prepare()).edition.mode, "source");
  f.rejectStop(false);
  assert.equal((await reopened.stop()).run, null);
  assert.equal(f.starts, 1);
});

test("close preserves an owned agent and reopening publishes its completed artifact", async (t) => {
  const f = await fixture(t);
  await f.news.prepare();
  await f.news.close();
  assert.equal(f.stops, 0);
  await f.result();
  const state = await f.reopen().snapshot();
  assert.equal(state.edition.mode, "agent");
  assert.equal(state.run, null);
  assert.equal(f.starts, 1);
});

test("completed result re-applies preferences and feedback edited during curation", async (t) => {
  const f = await fixture(t, {
    articles: [article("a"), article("b", sourceB), article("c", sourceB)],
  });
  await f.news.prepare();
  await edit(f.news, (preferences) => {
    preferences.sources = [sourceB];
    preferences.editionSize = 1;
  });
  await f.result((result, input) => ({
    ...result,
    stories: input.articles.map((item) => ({
      articleId: item.id,
      excerpt: item.excerpt.slice(0, 20),
    })),
  }));
  const state = await f.news.snapshot();
  assert.equal(state.edition.mode, "agent");
  assert.deepEqual(
    state.edition.stories.map((item) => item.id),
    ["b"],
  );
});

test("changing a source URL during collection cannot publish old-source material", async (t) => {
  const f = await fixture(t, { available: false });
  await f.news.prepare();
  f.tomorrow();
  const entered = deferred(),
    release = deferred();
  f.setCollect(async () => {
    entered.resolve();
    await release.promise;
    return { articles: [article("old-source")], warnings: [] };
  });
  const preparation = f.news.prepare();
  await entered.promise;
  await edit(f.news, (preferences) => {
    preferences.sources[0].url = "https://replacement.example/feed";
  });
  release.resolve();
  const state = await preparation;
  assert.equal(state.edition.day, "2026-12-11");
  assert.equal(
    state.edition.stories.some((item) => item.id === "old-source"),
    false,
  );
  assert.deepEqual(
    state.edition.stories.map((item) => item.id),
    ["b"],
  );
});

test("soft moderation keeps stories and survives dismissal reset with revision checks", async (t) => {
  const f = await fixture(t, {
    available: false,
    articles: [article("a"), article("b"), article("c", sourceB)],
  });
  const initial = await f.news.prepare();
  const less = await f.news.feedback({
    revision: initial.preferences.revision,
    articleId: "a",
    action: "less-like",
  });
  assert.deepEqual(less.feedback.dismissedArticleIds, []);
  assert.equal(Object.hasOwn(less.preferences.value, "topics"), false);
  assert.equal(less.edition.stories.length, 3);
  assert.deepEqual(less.feedback.lessLike, [
    { id: "a", title: "Title a", source: "A" },
  ]);
  assert.ok(less.edition.stories.some((story) => story.id === "a"));
  await assert.rejects(
    f.news.feedback({
      revision: initial.preferences.revision,
      articleId: "a",
      action: "not-interested",
    }),
    { code: "CONFLICT" },
  );
  const dismissed = await f.news.feedback({
    revision: less.preferences.revision,
    articleId: "a",
    action: "not-interested",
  });
  assert.equal(
    dismissed.edition.stories.some((story) => story.id === "a"),
    false,
  );
  await assert.rejects(
    f.news.feedback({ revision: less.preferences.revision, action: "reset-dismissed" }),
    { code: "CONFLICT" },
  );
  const reset = await f.news.feedback({
    revision: dismissed.preferences.revision,
    action: "reset-dismissed",
  });
  assert.ok(reset.edition.stories.some((story) => story.id === "a"));
  assert.deepEqual(reset.feedback.lessLike, less.feedback.lessLike);
  assert.deepEqual(
    (await f.reopen().snapshot()).feedback.lessLike,
    less.feedback.lessLike,
  );
});

test("moderation examples reach future curation without hiding stories and can be undone", async (t) => {
  const f = await fixture(t, {
    available: false,
    articles: [article("a"), article("b")],
  });
  const initial = await f.news.prepare();
  const saved = await f.news.feedback({
    revision: initial.preferences.revision,
    articleId: "a",
    action: "less-like",
  });
  assert.deepEqual(saved.feedback.lessLike, [
    { id: "a", title: "Title a", source: "A" },
  ]);
  assert.equal(saved.edition.stories.length, 2);
  f.setAvailable(true);
  const reopened = f.reopen();
  await reopened.prepare();
  const { attempt } = await f.store.read();
  const input = await readInput(f.store, attempt.id);
  assert.deepEqual(input.feedback.lessLike, saved.feedback.lessLike);
  await f.result((result) => ({
    ...result,
    stories: input.articles.map((item) => ({
      articleId: item.id,
      excerpt: item.excerpt.slice(0, 20),
    })),
  }));
  const curated = await reopened.snapshot();
  assert.equal(curated.edition.stories.length, 2);
  const undone = await reopened.feedback({
    revision: curated.preferences.revision,
    articleId: "a",
    action: "less-like",
  });
  assert.deepEqual(undone.feedback.lessLike, []);
  assert.equal(undone.edition.stories.length, 2);
});

test("explicit refresh reuses retained candidates when latest collection fails", async (t) => {
  const f = await fixture(t, { available: false });
  await f.news.prepare();
  f.tomorrow();
  f.setCollect(async () => {
    throw Error("All sources failed");
  });
  const state = await f.news.prepare();
  assert.equal(state.edition.day, "2026-12-11");
  assert.equal(state.edition.stories.length, 2);
  assert.ok(state.warnings.length);
  assert.equal(f.starts, 0);
  const empty = await fixture(t, { articles: [] });
  assert.equal((await empty.news.prepare()).edition, null);
  assert.equal(empty.starts, 0);
});

test("concurrent explicit preparation does not duplicate collection or launch; stop cancels owned collection", async (t) => {
  const f = await fixture(t);
  const entered = deferred(),
    release = deferred();
  f.setCollect(async (_sources, { signal }) => {
    entered.resolve(signal);
    await release.promise;
    return { articles: [article("a")], warnings: [] };
  });
  const preparation = f.news.prepare();
  const signal = await entered.promise;
  assert.equal((await f.news.snapshot()).editionPending, true);
  await assert.rejects(f.news.prepare(), { code: "BUSY" });
  const stopped = f.news.stop();
  assert.equal(signal.aborted, true);
  release.resolve();
  await stopped;
  await assert.rejects(preparation, { code: "UNAVAILABLE" });
  assert.equal(f.starts, 0);
});

test("bounded candidate input handles large UTF-8 collections without embedding content in prompt", async (t) => {
  const imageUrls = ["https://a.example/first.png", "https://a.example/second.png"];
  const articles = Array.from({ length: 360 }, (_, index) => ({
    ...article(`a-${index}`),
    excerpt: "界".repeat(3000),
    imageUrl: imageUrls[0],
    imageUrls,
  }));
  const f = await fixture(t, { articles: articles.slice(0, 120) });
  await f.news.collect();
  f.setCollect(async () => ({ articles: articles.slice(120, 240), warnings: [] }));
  await f.news.collect();
  f.setCollect(async () => ({ articles: articles.slice(240), warnings: [] }));
  await f.news.prepare();
  const { attempt } = await f.store.read();
  const input = await readInput(f.store, attempt.id);
  assert.ok(Buffer.byteLength(JSON.stringify(input)) <= 262144);
  assert.equal(input.articles.length, articles.length);
  assert.ok(input.articles.every((item) => item.excerpt === "界".repeat(3000)));
  assert.ok(f.runs[0].prompt.length <= 100000);
  assert.equal(f.runs[0].prompt.includes("界"), false);
  for (const binding of input.chunks) {
    const chunk = await f.store.readArtifact("input", binding.id);
    assert.ok(Buffer.byteLength(JSON.stringify(chunk)) <= 262144);
    assert.equal(chunk.articles.length, binding.count);
    assert.equal(
      createHash("sha256").update(JSON.stringify(chunk)).digest("hex"),
      binding.hash,
    );
  }
  f.setCollect(async () => ({
    articles: [{ ...articles[359], excerpt: "Later changed evidence" }],
    warnings: [],
  }));
  await f.news.collect();
  const frozen = await readInput(f.store, attempt.id);
  assert.deepEqual(frozen.articles, input.articles);
  await f.result((result) => ({
    ...result,
    stories: [{ articleId: articles[359].id, excerpt: "界".repeat(100) }],
  }));
  await f.news.close();
  const recovered = await f.reopen().snapshot();
  assert.equal(recovered.edition.mode, "agent");
  assert.equal(recovered.edition.stories[0].id, articles[359].id);
  assert.equal(recovered.edition.stories[0].excerpt, "界".repeat(100));
  assert.deepEqual(recovered.edition.stories[0].imageUrls, imageUrls);
});

test("stop racing the initial preparation reservation prevents any later launch", async (t) => {
  const f = await fixture(t);
  const preparation = f.news.prepare();
  const rejected = assert.rejects(preparation, { code: "UNAVAILABLE" });
  await f.news.stop();
  await rejected;
  assert.equal(f.starts, 0);
  assert.equal((await f.news.snapshot()).run, null);
});

test("missing completed output and day rollover preserve fallback and retire completion", async (t) => {
  const f = await fixture(t);
  await f.news.prepare();
  f.runs[0].record.state = "completed";
  const missing = await f.news.snapshot();
  assert.equal(missing.edition.mode, "source");
  assert.equal(missing.run, null);
  assert.ok(missing.warnings.length);
  const rollover = await fixture(t);
  await rollover.news.prepare();
  await rollover.result();
  rollover.tomorrow();
  const state = await rollover.news.snapshot();
  assert.equal(state.edition.day, "2026-12-10");
  assert.equal(state.edition.mode, "source");
  assert.equal(state.run, null);
  assert.ok(state.warnings.length);
});

test("a failed list record needs positive stop confirmation because Holi also uses failed for teardown errors", async (t) => {
  const f = await fixture(t);
  await f.news.prepare();
  f.runs[0].record.state = "failed";
  const state = await f.news.snapshot();
  assert.equal(state.run.state, "failed");
  assert.equal(state.run.canStop, true);
  assert.equal((await f.news.prepare()).edition.mode, "source");
  assert.equal(f.starts, 1);
  assert.equal((await f.news.stop()).run, null);
  assert.equal(f.stops, 1);
});

test("feedback during curation cannot be undone by a later agent completion", async (t) => {
  const f = await fixture(t);
  const initial = await f.news.prepare();
  await f.news.feedback({
    revision: initial.preferences.revision,
    articleId: "a",
    action: "not-interested",
  });
  await f.result((result, input) => ({
    ...result,
    stories: input.articles.map((item) => ({
      articleId: item.id,
      excerpt: item.excerpt.slice(0, 20),
    })),
  }));
  const state = await f.news.snapshot();
  assert.equal(state.edition.mode, "agent");
  assert.deepEqual(
    state.edition.stories.map((item) => item.id),
    ["b"],
  );
});

test("unknown mutation fields and invalid schemas are rejected without changing preferences or feedback", async (t) => {
  const f = await fixture(t, { available: false });
  const state = await f.news.prepare();
  await assert.rejects(
    f.news.savePreferences({
      revision: state.preferences.revision,
      preferences: state.preferences.value,
      extra: true,
    }),
    { code: "INVALID" },
  );
  await assert.rejects(
    f.news.savePreferences({ revision: 1, preferences: state.preferences.value }),
    { code: "INVALID" },
  );
  await assert.rejects(
    f.news.feedback({
      revision: state.preferences.revision,
      action: "not-interested",
      articleId: "a",
      extra: true,
    }),
    { code: "INVALID" },
  );
  await assert.rejects(
    f.news.feedback({
      revision: state.preferences.revision,
      action: "reset-dismissed",
      articleId: 1,
    }),
    { code: "INVALID" },
  );
  await assert.rejects(
    f.news.feedback({
      revision: state.preferences.revision,
      action: "less-like",
      articleId: "invented",
    }),
    { code: "INVALID" },
  );
  const unchanged = await f.news.snapshot();
  assert.deepEqual(unchanged.preferences, state.preferences);
  assert.deepEqual(unchanged.feedback, state.feedback);
});

test("revoked route after reopen preserves ownership while fresh collection and preferences stay usable", async (t) => {
  const f = await fixture(t);
  await f.news.prepare();
  await f.news.close();
  f.rejectList();
  f.setAvailable(false);
  f.runs.pop();
  f.tomorrow();
  f.setCollect(async () => ({
    articles: [article("fresh", sourceA, "2026-12-11T09:00:00.000Z")],
    warnings: [],
  }));
  const reopened = f.reopen();
  const unknown = await reopened.snapshot();
  assert.equal(unknown.run.state, "unknown");
  assert.equal(unknown.run.canStop, true);
  assert.ok(unknown.run.error);
  await edit(reopened, (preferences) => {
    preferences.editionSize = 1;
  });
  const refreshed = await reopened.prepare();
  assert.equal(refreshed.edition.day, "2026-12-11");
  assert.equal(refreshed.edition.mode, "source");
  assert.deepEqual(
    refreshed.edition.stories.map((story) => story.id),
    ["fresh"],
  );
  assert.equal(refreshed.run.state, "unknown");
  assert.equal(f.starts, 1);
  await assert.rejects(reopened.stop(), { code: "UNAVAILABLE" });
  assert.equal((await reopened.snapshot()).run.canStop, true);
  await reopened.close();
  const retained = await f.reopen().prepare();
  assert.equal(retained.run.state, "unknown");
  assert.equal(f.starts, 1);
});

test("lost launch identity with unavailable listing never guesses a run to stop or launches a replacement", async (t) => {
  const f = await fixture(t);
  f.loseReceipt();
  await f.news.prepare();
  await f.news.close();
  f.rejectList();
  const reopened = f.reopen();
  const state = await reopened.prepare();
  assert.equal(state.edition.mode, "source");
  assert.equal(state.run.canStop, false);
  await assert.rejects(reopened.stop(), { code: "UNAVAILABLE" });
  assert.equal(f.stops, 0);
  assert.equal(f.starts, 1);
  f.rejectList(false);
  assert.equal((await reopened.snapshot()).run.canStop, true);
  assert.equal((await reopened.stop()).run, null);
});

test("distinct feeds with the same label and topic survive collection, persistence and reselection", async (t) => {
  const f = await fixture(t);
  await edit(f.news, (preferences) => {
    preferences.sources = [
      sourceA,
      { ...sourceB, label: sourceA.label, topic: sourceA.topic, kind: "feed" },
    ];
  });
  const reader = createSourceReader({
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    request: async (url) =>
      Object.assign(
        Readable.from([
          `<rss><item><title>${url.hostname}</title><link>https://${url.hostname}/story</link><description>Real source facts from ${url.hostname}.</description></item></rss>`,
        ]),
        { statusCode: 200, headers: { "content-type": "application/rss+xml" } },
      ),
  });
  f.setCollect((...args) => reader.collect(...args));
  const state = await f.news.prepare();
  assert.deepEqual(
    new Set(state.edition.stories.map((story) => story.url)),
    new Set(["https://a.example/story", "https://b.example/story"]),
  );
  await f.result((result, input) => ({
    ...result,
    stories: input.articles.map((item) => ({
      articleId: item.id,
      excerpt: item.excerpt,
    })),
  }));
  await f.news.close();
  const reopened = f.reopen();
  assert.equal((await reopened.snapshot()).edition.mode, "agent");
  assert.equal((await reopened.snapshot()).edition.stories.length, 2);
  const changed = await edit(reopened, (preferences) => {
    preferences.sources[0].url = "https://replacement.example/feed";
  });
  assert.deepEqual(
    changed.edition.stories.map((story) => story.url),
    ["https://b.example/story"],
  );
});

test("changed URL or source UUID cannot inherit material from an earlier agent input", async (t) => {
  for (const change of [
    (preferences) => {
      preferences.sources[0].url = "https://replacement.example/feed";
    },
    (preferences) => {
      preferences.sources[0].id = randomUUID();
    },
  ]) {
    const f = await fixture(t);
    await f.news.prepare();
    await edit(f.news, change);
    await f.result((result, input) => ({
      ...result,
      stories: input.articles.map((item) => ({
        articleId: item.id,
        excerpt: item.excerpt,
      })),
    }));
    const state = await f.news.snapshot();
    assert.equal(state.edition.mode, "agent");
    assert.deepEqual(
      state.edition.stories.map((story) => story.id),
      ["b"],
    );
  }
});

test("unambiguous legacy candidates remain usable but ambiguous labels cannot establish ownership", async (t) => {
  const legacy = article("legacy");
  delete legacy.sourceId;
  const f = await fixture(t, { available: false, articles: [legacy] });
  assert.deepEqual(
    (await f.news.prepare()).edition.stories.map((story) => story.id),
    ["legacy"],
  );
  await edit(f.news, (preferences) => {
    preferences.sources[1].label = sourceA.label;
    preferences.sources[1].topic = sourceA.topic;
  });
  f.tomorrow();
  const state = await f.news.prepare();
  assert.equal(state.edition.day, "2026-12-11");
  assert.deepEqual(
    state.edition.stories.map((item) => item.id),
    ["legacy"],
  );
  assert.equal(
    (await f.store.readPool({ at: "2026-12-11T12:00:00.000Z" })).observations.length,
    1,
  );
});

test("a failed stop receipt retains ownership and a usable Stop action across source refresh", async (t) => {
  const f = await fixture(t);
  await f.news.prepare();
  f.rejectStop("receipt");
  await assert.rejects(f.news.stop(), { code: "UNAVAILABLE" });
  const state = await f.news.prepare();
  assert.equal(state.run.canStop, true);
  assert.equal(state.run.state, "failed");
  assert.ok(state.run.error);
  assert.equal(state.edition.mode, "source");
  assert.equal(f.starts, 1);
  await f.news.close();
  const reopened = f.reopen();
  assert.equal((await reopened.snapshot()).run.canStop, true);
  f.rejectStop(false);
  assert.equal((await reopened.stop()).run, null);
});

test("image alternatives survive candidate artifacts, publication and reopening", async (t) => {
  const imageUrls = ["https://a.example/first.png", "https://a.example/second.png"];
  const f = await fixture(t, {
    articles: [{ ...article("pictures"), imageUrl: imageUrls[0], imageUrls }],
  });
  const initial = await f.news.prepare();
  assert.deepEqual(initial.edition.stories[0].imageUrls, imageUrls);
  const { input } = await f.result();
  assert.deepEqual(input.articles[0].imageUrls, imageUrls);
  const published = await f.news.snapshot();
  assert.equal(published.edition.mode, "agent");
  assert.deepEqual(published.edition.stories[0].imageUrls, imageUrls);
  assert.deepEqual((await f.store.read()).edition.stories[0].imageUrls, imageUrls);
  assert.deepEqual(
    (await f.reopen().snapshot()).edition.stories[0].imageUrls,
    imageUrls,
  );
});

test("background collection retains edition identity and never launches curation", async (t) => {
  const f = await fixture(t);
  f.setAvailable(false);
  const first = await f.news.prepare();
  f.setAvailable(true);
  assert.equal(f.starts, 0);
  f.tomorrow();
  f.setCollect(async () => ({
    articles: [article("new", sourceA, "2026-12-11T09:00:00.000Z")],
    warnings: [],
  }));
  const next = await f.news.collect();
  assert.deepEqual(next.edition, first.edition);
  assert.equal(f.starts, 0);
  assert.ok(
    (await f.store.readPool({ at: "2026-12-11T12:00:00.000Z" })).articles.some(
      (item) => item.id === "new",
    ),
  );
});

test("explicit refresh can curate an important retained story after more than 120 newer arrivals", async (t) => {
  const f = await fixture(t, {
    articles: [article("important", sourceA, "2026-12-09T09:00:00.000Z")],
  });
  await f.news.collect();
  f.tomorrow();
  for (const batch of ["first", "second"]) {
    f.setCollect(async () => ({
      articles: Array.from({ length: 100 }, (_, i) =>
        article(`${batch}-${i}`, sourceA, "2026-12-11T10:00:00.000Z"),
      ),
      warnings: [],
    }));
    if (batch === "first") await f.news.collect();
    else await f.news.prepare();
  }
  await f.result((result, input) => ({
    ...result,
    stories: [
      {
        articleId: "important",
        excerpt: input.articles.find((item) => item.id === "important").excerpt,
      },
    ],
  }));
  const published = await f.news.snapshot();
  assert.equal(published.edition.stories[0].id, "important");
  await f.news.close();
  const reopened = f.reopen();
  assert.deepEqual((await reopened.snapshot()).edition, published.edition);
  const moderated = await reopened.feedback({
    revision: published.preferences.revision,
    articleId: "important",
    action: "less-like",
  });
  assert.deepEqual(moderated.edition, published.edition);
});

test("visible visits retry idempotently and curation freezes only relevant exposure context", async (t) => {
  const f = await fixture(t);
  const firstId = randomUUID(),
    nextId = randomUUID();
  const first = await f.news.visit({ visitId: firstId });
  assert.deepEqual(first, { visitId: firstId, previousVisitAt: null });
  f.setAvailable(false);
  const initial = await f.news.prepare();
  f.setAvailable(true);
  assert.deepEqual(
    await f.news.expose({
      visitId: firstId,
      editionKey: initial.edition.key,
      articleIds: ["a"],
    }),
    { ok: true },
  );
  f.tomorrow();
  const second = await f.news.visit({ visitId: nextId });
  assert.equal(second.previousVisitAt, new Date(2026, 11, 10, 12).toISOString());
  assert.deepEqual(await f.news.visit({ visitId: nextId }), second);
  await f.news.prepare({ visitId: nextId });
  const { attempt } = await f.store.read();
  const input = await readInput(f.store, attempt.id);
  assert.equal(input.previousVisitAt, second.previousVisitAt);
  assert.equal(input.asOf, new Date(2026, 11, 11, 12).toISOString());
  assert.equal(input.yesterdayStart, new Date(2026, 11, 10).toISOString());
  assert.equal(
    input.articles.find((item) => item.id === "a").previousExposureAt,
    new Date(2026, 11, 10, 12).toISOString(),
  );
  assert.equal(
    Object.hasOwn(
      input.articles.find((item) => item.id === "b"),
      "previousExposureAt",
    ),
    false,
  );
  assert.equal(Object.hasOwn(input, "exposures"), false);
  await assert.rejects(
    f.news.expose({
      visitId: nextId,
      editionKey: initial.edition.key,
      articleIds: ["a"],
    }),
    { code: "CONFLICT" },
  );
  await assert.rejects(f.news.prepare({ visitId: randomUUID() }), { code: "INVALID" });
});

test("an earlier pending result cannot replace a newer explicit edition", async (t) => {
  const f = await fixture(t);
  await f.news.prepare();
  const firstAttempt = (await f.store.read()).attempt;
  f.setCollect(async () => ({
    articles: [article("new", sourceA, "2026-12-10T11:00:00.000Z")],
    warnings: [],
  }));
  const refreshed = await f.news.prepare();
  assert.equal(refreshed.editionPending, false);
  assert.equal(f.starts, 1);
  await f.result();
  const completed = await f.news.snapshot();
  assert.deepEqual(completed.edition, refreshed.edition);
  assert.equal((await f.store.read()).attempt.id, firstAttempt.id);
  assert.equal(completed.run, null);
});

test("restart retires a publication without reissuing its edition identity", async (t) => {
  const f = await fixture(t);
  await f.news.prepare();
  await f.result();
  const published = await f.news.snapshot();
  const saved = await f.store.read();
  assert.equal(saved.edition.curationAttemptId, saved.attempt.id);
  await f.store.writeAttempt({ ...saved.attempt, retired: false });
  await f.news.close();
  f.rejectList();
  const recovered = await f.reopen().snapshot();
  assert.deepEqual(recovered.edition, published.edition);
  assert.equal(recovered.run, null);
  assert.equal(f.starts, 1);
});

test("collection and explicit preparation share one in-flight fetch without blocking preference edits", async (t) => {
  const f = await fixture(t);
  const entered = deferred(),
    release = deferred();
  let collections = 0;
  f.setCollect(async () => {
    collections++;
    entered.resolve();
    await release.promise;
    return { articles: [article("shared")], warnings: [] };
  });
  const collecting = f.news.collect();
  await entered.promise;
  assert.equal((await f.news.snapshot()).editionPending, false);
  const preparing = f.news.prepare();
  assert.equal((await f.news.snapshot()).editionPending, true);
  await edit(f.news, (preferences) => {
    preferences.sources[0].label = "Renamed";
  });
  release.resolve();
  await collecting;
  const prepared = await preparing;
  assert.equal(collections, 1);
  assert.equal(prepared.edition.stories[0].source, "Renamed");
  assert.equal(f.starts, 1);
});

test("close joins a cancelled collection and rejects late material without publishing", async (t) => {
  const f = await fixture(t);
  const entered = deferred(),
    release = deferred();
  f.setCollect(async (_sources, { signal }) => {
    entered.resolve(signal);
    await release.promise;
    return { articles: [article("late")], warnings: [] };
  });
  const collecting = f.news.collect();
  const signal = await entered.promise;
  const rejected = assert.rejects(collecting, { code: "UNAVAILABLE" });
  const closing = f.news.close();
  assert.equal(signal.aborted, true);
  release.resolve();
  await closing;
  await rejected;
  assert.equal((await f.store.read()).edition, null);
  assert.equal(
    (await f.store.readPool({ at: new Date(2026, 11, 10, 12).toISOString() })).articles
      .length,
    0,
  );
  assert.equal(f.starts, 0);
});

test("a hidden persisted edition is not replaced by background collection", async (t) => {
  const f = await fixture(t, { available: false, articles: [article("a")] });
  const first = await f.news.prepare();
  const hidden = await f.news.feedback({
    revision: first.preferences.revision,
    articleId: "a",
    action: "not-interested",
  });
  assert.deepEqual(hidden.edition.stories, []);
  f.setCollect(async () => ({ articles: [article("new")], warnings: [] }));
  const collected = await f.news.collect();
  assert.deepEqual(collected.edition, hidden.edition);
});

test("invalid pool data cannot overwrite an existing valid edition", async (t) => {
  const f = await fixture(t, { available: false });
  const before = await f.news.prepare();
  await writeFile(path.join(f.vault, ".holi/news/pool.local.json"), "{}");
  await assert.rejects(f.news.prepare(), { code: "INVALID" });
  assert.deepEqual((await f.news.snapshot()).edition, before.edition);
});

test("version one pending artifacts still recover without being rewritten", async (t) => {
  const f = await fixture(t);
  const id = randomUUID(),
    day = "2026-12-10";
  const input = {
    version: 1,
    attemptId: id,
    day,
    preferences: (await f.store.read()).preferences.value,
    feedback: { dismissedArticleIds: [] },
    articles: [article("legacy")],
  };
  const inputHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const attempt = {
    id,
    day,
    inputHash,
    inputRevision: (await f.store.read()).preferences.revision,
    name: `news-${day}-${id}`,
    launchState: "running",
    runId: randomUUID(),
    retired: false,
  };
  await f.store.writeArtifact("input", id, input);
  await f.store.writeArtifact("result", id, {
    version: 1,
    attemptId: id,
    day,
    inputHash,
    stories: [{ articleId: "legacy", excerpt: "Reported facts" }],
  });
  await f.store.writeAttempt(attempt);
  f.runs.push({
    record: { id: attempt.runId, name: attempt.name, state: "completed" },
  });
  const state = await f.news.snapshot();
  assert.equal(state.edition.stories[0].id, "legacy");
  assert.equal(state.edition.mode, "agent");
  assert.deepEqual(await f.store.readArtifact("input", id), input);
  assert.equal(f.starts, 0);
});

test("curation exposure context follows the supplied clock rather than wall time", async (t) => {
  const f = await fixture(t, { articles: [article("a", sourceA, null)] });
  f.setClock("2020-01-02T12:00:00.000Z");
  const visitId = randomUUID();
  await f.news.visit({ visitId });
  f.setAvailable(false);
  const initial = await f.news.prepare();
  f.setAvailable(true);
  await f.news.expose({ visitId, editionKey: initial.edition.key, articleIds: ["a"] });
  f.setClock("2020-01-03T12:00:00.000Z");
  await f.news.prepare({ visitId });
  const { attempt } = await f.store.read();
  const input = await readInput(f.store, attempt.id);
  assert.equal(input.articles[0].previousExposureAt, "2020-01-02T12:00:00.000Z");
});

test("recovery validates even unselected chunks before publishing a completed result", async (t) => {
  const articles = Array.from({ length: 80 }, (_, i) => ({
    ...article(`large-${i}`),
    excerpt: "界".repeat(3000),
  }));
  const f = await fixture(t, { articles });
  const fallback = await f.news.prepare();
  const { input } = await f.result();
  const last = input.chunks.at(-1);
  const chunk = await f.store.readArtifact("input", last.id);
  assert.equal(
    chunk.articles.some((item) => item.id === input.articles[0].id),
    false,
  );
  chunk.articles[0].excerpt = "Tampered evidence";
  await writeFile(
    path.join(f.vault, f.store.artifactPath("input", last.id)),
    JSON.stringify(chunk),
  );
  await f.news.close();
  const recovered = await f.reopen().snapshot();
  assert.deepEqual(recovered.edition, fallback.edition);
  assert.equal(recovered.run, null);
  assert.ok(recovered.warnings.length);
  assert.equal(f.starts, 1);
});

test("invalid visit state preserves the readable edition and original corrupt bytes", async (t) => {
  const f = await fixture(t);
  f.setAvailable(false);
  const fallback = await f.news.prepare();
  f.setAvailable(true);
  const filename = path.join(f.vault, ".holi/news/visits.local.json");
  await writeFile(filename, "{");
  await assert.rejects(f.news.prepare(), { code: "INVALID" });
  assert.deepEqual((await f.news.snapshot()).edition, fallback.edition);
  assert.equal(await readFile(filename, "utf8"), "{");
  assert.equal(f.starts, 0);
});

for (const cancellation of ["stop", "close"]) {
  for (const stage of ["pool", "initial edition", "fallback"]) {
    test(`${cancellation} cancels a pending ${stage} commit without changing saved evidence`, async (t) => {
      const f = await fixture(t);
      if (stage === "fallback") {
        f.setAvailable(false);
        await f.news.prepare();
        f.setAvailable(true);
      }
      const before = await f.store.read();
      const editionPath = path.join(f.vault, ".holi/news/edition.local.json");
      const poolPath = path.join(f.vault, ".holi/news/pool.local.json");
      const bytes = async (file) =>
        readFile(file).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
      const priorEdition = await bytes(editionPath);
      const priorPool = await bytes(poolPath);
      const entered = deferred(),
        release = deferred();
      const method = stage === "pool" ? "mergeCollection" : "writeEdition";
      const write = f.store[method];
      f.store[method] = async (...args) => {
        entered.resolve();
        await release.promise;
        return write(...args);
      };
      f.setCollect(async () => ({ articles: [article("late")], warnings: [] }));
      const work = stage === "pool" ? f.news.collect() : f.news.prepare();
      const rejected = assert.rejects(work, { code: "UNAVAILABLE" });
      await entered.promise;
      const cancelled = f.news[cancellation]();
      release.resolve();
      await Promise.all([cancelled, rejected]);
      const after = await f.store.read();
      assert.deepEqual(await bytes(editionPath), priorEdition);
      assert.equal(after.editionKey, before.editionKey);
      if (stage === "pool") assert.deepEqual(await bytes(poolPath), priorPool);
      assert.equal(f.starts, 0);
    });
  }
}

for (const cancellation of ["stop", "close"]) {
  test(`${cancellation} prevents a pending agent publication from replacing the fallback`, async (t) => {
    const f = await fixture(t);
    await f.news.prepare();
    await f.result();
    const before = await f.store.read();
    const file = path.join(f.vault, ".holi/news/edition.local.json");
    const bytes = await readFile(file);
    const entered = deferred(),
      release = deferred();
    const write = f.store.writeEdition;
    f.store.writeEdition = async (...args) => {
      entered.resolve();
      await release.promise;
      return write(...args);
    };
    const publishing = f.news.snapshot();
    await entered.promise;
    const cancelled = f.news[cancellation]();
    release.resolve();
    await Promise.all([publishing, cancelled]);
    assert.deepEqual(await readFile(file), bytes);
    assert.equal((await f.store.read()).editionKey, before.editionKey);
    assert.equal(f.starts, 1);
  });
}

test("edition readiness follows only the current active curation, not retained ownership", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.news.collect()).editionPending, false);
  assert.equal((await f.news.prepare()).editionPending, true);
  await f.news.close();
  const reopened = f.reopen();
  assert.equal((await reopened.snapshot()).editionPending, true);
  f.rejectList();
  assert.equal((await reopened.snapshot()).editionPending, false);
  f.rejectList(false);
  f.runs[0].record.state = "failed";
  assert.equal((await reopened.snapshot()).editionPending, false);
  assert.equal((await reopened.stop()).editionPending, false);
  const sourceOnly = await fixture(t, { available: false });
  assert.equal((await sourceOnly.news.prepare()).editionPending, false);
});

test("source discovery does not hide an existing edition", async (t) => {
  const f = await fixture(t);
  f.setAvailable(false);
  const before = await f.news.prepare();
  f.setAvailable(true);
  const detected = await f.news.detectSource(
    {
      id: randomUUID(),
      url: "",
      kind: "auto",
      label: "New source",
      prompt: "Find news from a publisher",
    },
    randomUUID(),
  );
  assert.equal(detected.run.state, "running");
  assert.equal(detected.editionPending, false);
  assert.deepEqual(detected.edition, before.edition);
  assert.equal((await f.news.snapshot()).editionPending, false);
});

test("automatic editions wait for local six, persist daily admission and do not fetch", async (t) => {
  const h = await fixture(t, { available: false });
  let collections = 0;
  h.setCollect(async () => {
    collections++;
    return { articles: [article("a")], warnings: [] };
  });
  h.setClock(new Date(2026, 11, 10, 5, 59));
  await h.news.collect();
  assert.equal((await h.news.snapshot()).edition, null);
  await h.news.autoPrepare();
  assert.equal((await h.news.snapshot()).edition, null);
  h.setClock(new Date(2026, 11, 10, 6));
  await h.news.autoPrepare();
  const first = (await h.news.snapshot()).edition;
  assert.equal(first.day, "2026-12-10");
  assert.equal(collections, 1);
  await h.news.close();
  const reopened = h.reopen(createStore(h.vault));
  await reopened.autoPrepare();
  assert.equal((await reopened.snapshot()).edition.key, first.key);
  h.tomorrow();
  await reopened.autoPrepare();
  assert.equal((await reopened.snapshot()).edition.day, "2026-12-11");
  assert.equal(collections, 1);
});

test("manual refresh never consumes automatic admission, and missed days have no backlog", async (t) => {
  const h = await fixture(t, {
    available: false,
    articles: [article("undated", sourceA, null)],
  });
  h.setClock(new Date(2026, 11, 10, 3));
  const manual = await h.news.prepare();
  assert.equal((await h.store.readAutomatic()).key, null);
  h.setClock(new Date(2026, 11, 13, 5, 59));
  await h.news.autoPrepare();
  assert.equal((await h.news.snapshot()).edition.key, manual.edition.key);
  h.setClock(new Date(2026, 11, 13, 6));
  h.setCollect(async () => ({
    articles: [article("fresh", sourceA, null)],
    warnings: [],
  }));
  await h.news.collect();
  await h.news.autoPrepare();
  const state = await h.store.readAutomatic();
  assert.equal(state.value.lastGeneratedDay, "2026-12-13");
  const autoKey = (await h.news.snapshot()).edition.key;
  assert.notEqual(autoKey, manual.edition.key);
  await h.news.prepare();
  assert.deepEqual(await h.store.readAutomatic(), state);
  await h.news.autoPrepare();
  assert.deepEqual(await h.store.readAutomatic(), state);
});

test("manual refresh after six leaves a distinct automatic curation opportunity", async (t) => {
  const h = await fixture(t);
  await h.news.prepare();
  await h.result();
  await h.news.snapshot();
  assert.equal((await h.store.readAutomatic()).key, null);
  await h.news.autoPrepare();
  assert.equal(h.starts, 2);
  assert.equal((await h.store.read()).attempt.purpose, "automatic-edition");
});

test("automatic curation reserves before launch and stamps only the final edition with latest real visit", async (t) => {
  const h = await fixture(t);
  const first = randomUUID(),
    latest = randomUUID();
  h.setClock(new Date(2026, 11, 10, 7));
  await h.news.visit({ visitId: first });
  h.setClock(new Date(2026, 11, 10, 8));
  const receipt = await h.news.visit({ visitId: latest });
  const visits = await readFile(path.join(h.vault, ".holi/news/visits.local.json"));
  await h.news.collect();
  const pending = await h.news.autoPrepare();
  assert.equal(pending.editionPending, true);
  const state = await h.store.readAutomatic();
  const data = await h.store.read();
  assert.equal(state.value.reservation.id, data.attempt.id);
  assert.equal(state.value.lastGeneratedAt, null);
  assert.equal(data.edition.automaticAttemptId, undefined);
  assert.equal(
    (await readInput(h.store, data.attempt.id)).previousVisitAt,
    new Date(2026, 11, 10, 8).toISOString(),
  );
  assert.deepEqual(await h.news.visit({ visitId: latest }), receipt);
  assert.deepEqual(
    await readFile(path.join(h.vault, ".holi/news/visits.local.json")),
    visits,
  );
  await h.result();
  const ready = await h.news.snapshot();
  assert.equal(ready.editionPending, false);
  assert.equal(ready.edition.mode, "agent");
  assert.equal((await h.store.read()).edition.automaticAttemptId, data.attempt.id);
  assert.equal(
    (await h.store.readAutomatic()).value.lastGeneratedAt,
    ready.edition.generatedAt,
  );
});

test("empty sources, empty pool and busy preparation defer without a reservation or extra collection", async (t) => {
  const h = await fixture(t, { available: false });
  await h.news.autoPrepare();
  assert.equal((await h.store.readAutomatic()).key, null);
  await edit(h.news, (value) => {
    value.sources = [];
  });
  await h.news.autoPrepare();
  assert.equal((await h.store.readAutomatic()).key, null);
  await edit(h.news, (value) => {
    value.sources = [sourceA];
  });
  const entered = deferred(),
    release = deferred();
  let collections = 0;
  h.setCollect(async () => {
    collections++;
    entered.resolve();
    await release.promise;
    return { articles: [article("a")], warnings: [] };
  });
  const manual = h.news.prepare();
  await entered.promise;
  await h.news.autoPrepare();
  assert.equal((await h.store.readAutomatic()).key, null);
  release.resolve();
  await manual;
  await h.news.autoPrepare();
  assert.equal(collections, 1);
  assert.equal((await h.store.readAutomatic()).value.lastGeneratedDay, "2026-12-10");
});

test("automatic preparation joins background collection and uses retained evidence after network failure", async (t) => {
  const h = await fixture(t, { available: false });
  const entered = deferred(),
    release = deferred();
  let collections = 0;
  h.setCollect(async () => {
    collections++;
    entered.resolve();
    await release.promise;
    return { articles: [article("a")], warnings: [] };
  });
  const collect = h.news.collect();
  await entered.promise;
  const auto = h.news.autoPrepare();
  await h.news.autoPrepare();
  release.resolve();
  await Promise.all([collect, auto]);
  assert.equal(collections, 1);
  assert.equal((await h.news.snapshot()).edition.mode, "source");
  h.tomorrow();
  h.setCollect(async () => {
    collections++;
    throw Error("Offline");
  });
  const failed = h.news.collect();
  await h.news.autoPrepare();
  await failed;
  assert.equal((await h.news.snapshot()).edition.day, "2026-12-11");
  assert.equal(collections, 2);
});

for (const outcome of ["rejected", "stopped", "lost-receipt"]) {
  test(`automatic ${outcome} spends the day without claiming success or blocking explicit retry`, async (t) => {
    const h = await fixture(t);
    if (outcome === "lost-receipt") h.loseReceipt();
    await h.news.collect();
    await h.news.autoPrepare();
    if (outcome === "rejected") {
      await h.result((result) => ({
        ...result,
        stories: [{ articleId: "invented", excerpt: "" }],
      }));
      await h.news.snapshot();
    } else await h.news.stop();
    const marker = await h.store.readAutomatic();
    assert.equal(marker.value.lastGeneratedDay, null);
    await h.news.close();
    const reopened = h.reopen();
    await reopened.autoPrepare();
    assert.equal(h.starts, 1);
    await reopened.prepare();
    assert.equal(h.starts, 2);
    assert.deepEqual(await h.store.readAutomatic(), marker);
  });
}

test("a lost automatic launch receipt retains ownership and cannot launch another run", async (t) => {
  const h = await fixture(t);
  h.loseReceipt();
  await h.news.collect();
  await h.news.autoPrepare();
  await h.news.close();
  const reopened = h.reopen();
  await reopened.autoPrepare();
  const state = await reopened.snapshot();
  assert.equal(state.run.state, "running");
  h.tomorrow();
  await reopened.autoPrepare();
  assert.equal(h.starts, 1);
  assert.equal((await h.store.readAutomatic()).value.lastGeneratedDay, null);
});

test("published automatic editions repair a failed marker without reissue or lost ownership", async (t) => {
  const h = await fixture(t);
  await h.news.collect();
  await h.news.autoPrepare();
  const original = h.store.writeAutomatic;
  let broken = true;
  h.store.writeAutomatic = (value, options) => {
    if (broken && value.lastGeneratedDay) throw Error("Disk unavailable");
    return original(value, options);
  };
  await h.result();
  const published = await h.news.snapshot();
  assert.equal(published.edition.mode, "agent");
  assert.equal((await h.store.read()).attempt.retired, false);
  assert.equal((await h.store.readAutomatic()).value.lastGeneratedDay, null);
  await h.news.autoPrepare();
  assert.equal(h.starts, 1);
  broken = false;
  await h.news.close();
  const reopened = h.reopen();
  assert.deepEqual((await reopened.snapshot()).edition, published.edition);
  assert.equal((await h.store.read()).attempt.retired, true);
  assert.equal(
    (await h.store.readAutomatic()).value.lastGeneratedAt,
    published.edition.generatedAt,
  );
  assert.equal(h.starts, 1);
});

for (const invalid of ["corrupt", "unsafe"]) {
  test(`${invalid} automatic state fails closed without blocking manual editions`, async (t) => {
    const h = await fixture(t, { available: false });
    const filename = path.join(h.vault, ".holi/news/auto.local.json");
    await writeFile(filename, "{", { mode: invalid === "unsafe" ? 0o644 : 0o600 });
    await h.news.collect();
    await assert.rejects(h.news.autoPrepare(), { code: "INVALID" });
    assert.equal((await h.news.prepare()).edition.mode, "source");
    assert.equal(await readFile(filename, "utf8"), "{");
  });
}

test("local calendar highwater prevents clock rollback and repeated DST dates", async (t) => {
  const h = await fixture(t, {
    available: false,
    articles: [article("a", sourceA, null)],
  });
  h.setClock(new Date(2026, 9, 25, 6));
  await h.news.collect();
  await h.news.autoPrepare();
  const first = await h.store.readAutomatic();
  h.setClock(new Date(2026, 9, 24, 23));
  await h.news.autoPrepare();
  h.setClock(new Date(2026, 9, 25, 5, 59));
  await h.news.autoPrepare();
  h.setClock(new Date(2026, 9, 25, 7));
  await h.news.autoPrepare();
  assert.deepEqual(await h.store.readAutomatic(), first);
  h.setClock(new Date(2026, 10, 1, 5, 59));
  h.setCollect(async () => ({
    articles: [article("new", sourceA, null)],
    warnings: [],
  }));
  await h.news.collect();
  await h.news.autoPrepare();
  assert.deepEqual(await h.store.readAutomatic(), first);
  h.setClock(new Date(2026, 10, 1, 6));
  await h.news.autoPrepare();
  assert.equal((await h.store.readAutomatic()).value.lastGeneratedDay, "2026-11-01");
  h.setClock(new Date(2026, 10, 2, 6));
  await h.news.autoPrepare();
  assert.equal((await h.store.readAutomatic()).value.lastGeneratedDay, "2026-11-02");
});

test("source setup and unretired owned runs defer automatic admission", async (t) => {
  const h = await fixture(t);
  await h.news.collect();
  await h.news.detectSource(
    { id: randomUUID(), url: "", kind: "auto", label: "New", prompt: "Follow Example" },
    randomUUID(),
  );
  await h.news.autoPrepare();
  assert.equal((await h.store.readAutomatic()).key, null);
  assert.equal(h.starts, 1);
  await h.news.stop();
  await h.news.autoPrepare();
  assert.equal(h.starts, 2);
});

test("source-only publication repairs a lost success marker across a fresh store", async (t) => {
  const h = await fixture(t, { available: false });
  await h.news.collect();
  const write = h.store.writeAutomatic;
  h.store.writeAutomatic = (value, options) => {
    if (value.lastGeneratedDay) throw Error("No marker receipt");
    return write(value, options);
  };
  await assert.rejects(h.news.autoPrepare());
  const published = (await h.news.snapshot()).edition;
  assert.ok(published);
  assert.equal((await h.store.readAutomatic()).value.lastGeneratedDay, null);
  await h.news.close();
  const reopened = h.reopen(createStore(h.vault));
  assert.deepEqual((await reopened.snapshot()).edition, published);
  await reopened.autoPrepare();
  assert.deepEqual((await reopened.snapshot()).edition, published);
  assert.equal(
    (await h.store.readAutomatic()).value.lastGeneratedAt,
    published.generatedAt,
  );
});

test("persistent marker failure after publication cannot block manual refresh", async (t) => {
  const h = await fixture(t);
  await h.news.collect();
  await h.news.autoPrepare();
  const write = h.store.writeAutomatic;
  h.store.writeAutomatic = (value, options) => {
    if (value.lastGeneratedDay) throw Error("Marker remains unavailable");
    return write(value, options);
  };
  await h.result();
  await h.news.snapshot();
  h.setCollect(async () => ({ articles: [article("new")], warnings: [] }));
  const manual = await h.news.prepare();
  assert.equal(manual.edition.mode, "source");
  assert.ok(manual.edition.stories.some((story) => story.id === "new"));
  assert.equal(h.starts, 1);
});

for (const cancellation of ["stop", "close"]) {
  for (const stage of ["reservation", "edition", "marker"]) {
    test(`${cancellation} fences late automatic ${stage} commits`, async (t) => {
      const h = await fixture(t, { available: false });
      await h.news.collect();
      const entered = deferred(),
        release = deferred();
      const method = stage === "edition" ? "writeEdition" : "writeAutomatic";
      const write = h.store[method];
      h.store[method] = async (...args) => {
        if (stage !== "marker" || args[0].lastGeneratedDay) {
          entered.resolve();
          await release.promise;
        }
        return write(...args);
      };
      const work = h.news.autoPrepare();
      const rejected = assert.rejects(work, { code: "UNAVAILABLE" });
      await entered.promise;
      const before = await h.store.read();
      const marker = await h.store.readAutomatic();
      const cancelling = h.news[cancellation]();
      release.resolve();
      await Promise.all([cancelling, rejected]);
      assert.equal((await h.store.read()).editionKey, before.editionKey);
      assert.deepEqual(await h.store.readAutomatic(), marker);
      assert.equal(h.starts, 0);
    });
  }
}

for (const stage of ["completed result", "final success marker"]) {
  test(`Stop reconciles automatic ownership without publishing the ${stage}`, async (t) => {
    const h = await fixture(t);
    await h.news.collect();
    await h.news.autoPrepare();
    await h.result();
    const entered = deferred(),
      release = deferred();
    const write = h.store.writeAutomatic;
    h.store.writeAutomatic = async (...args) => {
      if (stage === "final success marker" && args[0].lastGeneratedDay) {
        entered.resolve();
        await release.promise;
      }
      return write(...args);
    };
    let publishing;
    if (stage === "final success marker") {
      publishing = h.news.snapshot();
      await entered.promise;
    }
    const before = await h.store.read();
    const marker = await h.store.readAutomatic();
    const editionFile = path.join(h.vault, ".holi/news/edition.local.json");
    const editionBytes = await readFile(editionFile);
    const stopping = h.news.stop();
    release.resolve();
    await Promise.all([stopping, publishing]);
    assert.deepEqual(await h.store.readAutomatic(), marker);
    assert.deepEqual(await readFile(editionFile), editionBytes);
    assert.equal((await h.store.read()).editionKey, before.editionKey);
    assert.equal((await h.store.read()).attempt.retired, true);
    assert.equal((await h.store.read()).attempt.stopConfirmed, true);
    assert.equal(h.stops, 1);
    await h.news.autoPrepare();
    assert.equal(h.starts, 1);
    assert.deepEqual(await h.store.readAutomatic(), marker);
    await h.news.snapshot();
    const afterRecovery = await h.store.readAutomatic();
    if (stage === "final success marker")
      assert.equal(afterRecovery.value.lastGeneratedAt, before.edition.generatedAt);
    else assert.deepEqual(afterRecovery, marker);
    const manual = await h.news.prepare();
    assert.equal(manual.edition.mode, "source");
    assert.equal(h.starts, 2);
    assert.deepEqual(await h.store.readAutomatic(), afterRecovery);
  });
}
