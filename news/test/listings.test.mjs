import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSourceReader } from "../lib/sources.mjs";
import { createStore } from "../lib/store.mjs";
import { selectEdition } from "../lib/edition.mjs";
import { createNews } from "../lib/news.mjs";

const source = () => ({
  id: randomUUID(),
  url: "https://example.test/models?sort=new",
  kind: "auto",
  label: "Models",
  topic: "",
  prompt: "",
});
function reader(pages) {
  return createSourceReader({
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    request: async (url) => {
      const page = pages[url.pathname] || pages.default;
      const stream = Readable.from([Buffer.from(page.body)]);
      stream.statusCode = 200;
      stream.headers = {
        "content-type": page.type || "text/html; charset=utf-8",
      };
      return stream;
    },
  });
}
const html =
  '<title>Models</title><nav><a href="/account">Account</a></nav><main><article><h2>First model</h2><a href="/org/first">Details</a><p>Small language model</p><time datetime="2026-12-10"></time></article><article><h2>Second model</h2><a href="/org/second">Details</a><p>Another language model</p></article></main><script>throw new Error("must not run")</script>';

test("URL detection discovers a real feed before proposing listing rules", async () => {
  const sources = reader({
    "/models": {
      body: '<link rel="alternate" type="application/atom+xml" href="/feed">',
    },
    "/feed": {
      type: "application/atom+xml",
      body: '<feed><entry><title>A release</title><link href="https://example.test/release"/></entry></feed>',
    },
  });
  const result = await sources.inspect(source(), { detect: true });
  assert.equal(result.source.kind, "feed");
  assert.equal(result.source.url, "https://example.test/feed");
  assert.equal(result.items[0].title, "A release");
});

test("URL detection finds an unadvertised publisher feed before listing extraction", async () => {
  const sources = reader({
    default: { body: html },
    "/models/feed": {
      type: "application/rss+xml",
      body: "<rss><channel><item><title>A published release</title><link>https://example.test/release</link></item></channel></rss>",
    },
  });
  const result = await sources.inspect(
    { ...source(), url: "https://example.test/models" },
    { detect: true },
  );
  assert.equal(result.source.kind, "feed");
  assert.equal(result.source.url, "https://example.test/models/feed");
  assert.deepEqual(
    result.items.map((item) => item.title),
    ["A published release"],
  );
});

test("discovery does not replace a filtered listing with an unfiltered feed", async () => {
  const sources = reader({
    default: { body: html },
    "/models/feed": {
      type: "application/rss+xml",
      body: "<rss><item><title>Unfiltered entry</title><link>https://example.test/other</link></item></rss>",
    },
  });
  const result = await sources.inspect(source(), { detect: true });
  assert.equal(result.source.kind, "listing");
  assert.equal(result.source.url, "https://example.test/models?sort=new");
  assert.deepEqual(
    result.items.map((item) => item.title),
    ["First model", "Second model"],
  );
});

test("listing detection pairs each item title and relative link without executing page code", async () => {
  const result = await reader({ default: { body: html } }).inspect(source(), {
    detect: true,
  });
  assert.equal(result.source.kind, "listing");
  assert.deepEqual(
    result.items.map((item) => [item.title, item.url]),
    [
      ["First model", "https://example.test/org/first"],
      ["Second model", "https://example.test/org/second"],
    ],
  );
  assert.equal(result.items[0].publishedAt, "2026-12-10T00:00:00.000Z");
  assert.equal(result.items[1].publishedAt, null);
});

test("edited XPath rules determine both the preview and collected items", async () => {
  const sources = reader({ default: { body: html } });
  const configured = {
    ...source(),
    kind: "listing",
    selectors: {
      items: "//article[h2='Second model']",
      title: ".//h2",
      link: ".//a/@href",
      description: ".//p",
    },
  };
  const preview = await sources.inspect(configured);
  const collection = await sources.collect([configured]);
  assert.equal(preview.items.length, 1);
  assert.equal(preview.items[0].title, "Second model");
  assert.deepEqual(collection.articles, preview.items);
  assert.deepEqual(collection.warnings, []);
});

test("invalid XPath and empty selections cannot silently look like successful collection", async () => {
  const sources = reader({ default: { body: html } });
  const configured = {
    ...source(),
    kind: "listing",
    selectors: { items: "//*[", title: ".//h2", link: ".//a/@href" },
  };
  await assert.rejects(sources.inspect(configured), { code: "INVALID" });
  configured.selectors.items = "//article[@missing]";
  const result = await sources.collect([configured]);
  assert.equal(result.articles.length, 0);
  assert.equal(result.warnings.length, 1);
});

test("listing observations persist across reopen and new arrivals rank ahead without invented publish dates", async (t) => {
  const vault = await mkdtemp(path.join(tmpdir(), "news-observations-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const configured = {
    ...source(),
    kind: "listing",
    selectors: { items: "//article", title: ".//h2", link: ".//a/@href" },
  };
  const store = createStore(vault);
  const initial = await store.read();
  const preferences = { ...initial.preferences.value, sources: [configured] };
  await store.writePreferences(initial.preferences.revision, preferences);
  const item = {
    id: "a".repeat(24),
    sourceId: configured.id,
    source: configured.label,
    topic: "",
    url: "https://example.test/first",
    title: "First",
    excerpt: "",
    publishedAt: null,
  };
  const before = "2026-12-10T10:00:00.000Z",
    after = "2026-12-10T11:00:00.000Z";
  await store.observeListings([item], [configured], before);
  const reopened = createStore(vault);
  const items = await reopened.observeListings(
    [
      item,
      {
        ...item,
        id: "b".repeat(24),
        url: "https://example.test/second",
        title: "Second",
      },
    ],
    [configured],
    after,
  );
  assert.equal(items[0].discoveredAt, before);
  assert.equal(items[1].discoveredAt, after);
  assert.equal(items[1].publishedAt, null);
  assert.equal(
    selectEdition(items, { ...preferences, editionSize: 1 })[0].title,
    "Second",
  );
});

async function setupJob(t, { available = true, body = html } = {}) {
  const vault = await mkdtemp(path.join(tmpdir(), "news-source-job-"));
  const store = createStore(vault);
  const runs = [];
  let starts = 0;
  const agent = {
    available,
    start: async ({ name }) => {
      starts++;
      const run = { id: randomUUID(), provider: "pi", name, state: "running" };
      runs.push(run);
      return { ...run };
    },
    list: async () => runs.map((run) => ({ ...run })),
    stop: async (id) => {
      const run = runs.find((run) => run.id === id);
      run.state = "stopped";
      return { ...run };
    },
  };
  const sources = reader({ default: { body } });
  let news = createNews({ store, sources, agent });
  t.after(async () => {
    await news.close();
    await rm(vault, { recursive: true, force: true });
  });
  const configured = { ...source(), prompt: "Follow the second model" };
  const id = randomUUID();
  return {
    store,
    id,
    configured,
    news,
    runs,
    starts: () => starts,
    reopen: async () => {
      await news.close();
      news = createNews({ store: createStore(vault), sources, agent });
      return news;
    },
    complete: async (recipe) => {
      const input = await store.readArtifact("input", id);
      const attempt = (await store.read()).attempt;
      await store.writeArtifact("result", id, {
        version: 1,
        attemptId: id,
        inputHash: attempt.inputHash,
        source: recipe || {
          url: input.source.url,
          kind: "listing",
          label: input.source.label,
          selectors: {
            items: "//article[h2='Second model']",
            title: ".//h2",
            link: ".//a/@href",
          },
        },
      });
      runs[0].state = "completed";
    },
  };
}

test("approved source setup validates actual extraction before offering the agent configuration", async (t) => {
  const h = await setupJob(t);
  const starting = await h.news.detectSource(h.configured, h.id);
  assert.equal(starting.sourceSetup.status, "running");
  const input = await h.store.readArtifact("input", h.id);
  await h.complete({
    url: input.source.url,
    kind: "listing",
    label: "Models",
    selectors: {
      items: "//article[h2='Second model']",
      title: ".//h2",
      link: ".//a/@href",
    },
  });
  const result = await h.news.snapshot();
  assert.equal(result.sourceSetup.status, "ready");
  assert.deepEqual(
    result.sourceSetup.items.map((item) => item.title),
    ["Second model"],
  );
  assert.equal(result.preferences.value.sources.length, 0);
});

test("source setup previews server-rendered listings above one MiB for each discovery input form", async (t) => {
  const url = "https://huggingface.co/models?language=da&sort=created";
  const prompt = "New Danish models from Hugging Face Hub";
  const body =
    '<script type="application/json">"' +
    "x".repeat(1154506) +
    '"</script><main><article class="overview-card-wrapper"><a href="/org/danish-one"><h4>Danish model one</h4></a></article><article class="overview-card-wrapper"><a href="/org/danish-two"><h4>Danish model two</h4></a></article></main>';
  for (const [name, draft] of [
    ["description only", { url: "", prompt }],
    ["URL in description", { url: "", prompt: prompt + ", using " + url }],
    ["separate URL", { url, prompt }],
  ]) {
    await t.test(name, async (t) => {
      const h = await setupJob(t, { body });
      await h.news.detectSource({ ...h.configured, ...draft }, h.id);
      await h.complete({
        url,
        kind: "listing",
        label: "Hugging Face · Danish models",
        selectors: {
          items:
            "//article[contains(concat(' ', normalize-space(@class), ' '), ' overview-card-wrapper ')][.//h4]",
          title: ".//h4",
          link: "./a/@href",
        },
      });
      const result = await h.news.snapshot();
      assert.equal(result.sourceSetup.status, "ready");
      assert.equal(result.sourceSetup.source.url, url);
      assert.deepEqual(
        result.sourceSetup.items.map(({ title, url }) => [title, url]),
        [
          ["Danish model one", "https://huggingface.co/org/danish-one"],
          ["Danish model two", "https://huggingface.co/org/danish-two"],
        ],
      );
      assert.equal(result.preferences.value.sources.length, 0);
      const collected = await reader({ default: { body } }).collect([
        result.sourceSetup.source,
      ]);
      assert.deepEqual(
        collected.articles.map((item) => item.title),
        ["Danish model one", "Danish model two"],
      );
      assert.deepEqual(collected.warnings, []);
    });
  }
});

test("source setup explains download limits rather than blaming valid listing rules", async (t) => {
  const h = await setupJob(t, { body: " ".repeat(10 * 1024 * 1024) + html });
  await h.news.detectSource(
    { ...h.configured, url: "", prompt: "New models from this publisher" },
    h.id,
  );
  await h.complete({
    url: "https://example.test/models?sort=new",
    kind: "listing",
    label: "Models",
    selectors: { items: "//article", title: ".//h2", link: ".//a/@href" },
  });
  const result = await h.news.snapshot();
  assert.equal(result.sourceSetup.status, "error");
  assert.match(result.sourceSetup.message, /download limits/i);
  assert.equal(result.preferences.value.sources.length, 0);
  await assert.rejects(
    h.news.detectSource(h.configured, randomUUID()),
    /download limits/i,
  );
});

test("prompt-only discovery without agent approval explains the URL fallback without launching", async (t) => {
  const h = await setupJob(t, { available: false });
  const result = await h.news.detectSource(
    { ...h.configured, url: "", prompt: "News from Example Radio" },
    h.id,
  );
  assert.equal(result.sourceSetup.status, "error");
  assert.match(result.sourceSetup.message, /approved agent/);
  assert.equal(h.starts(), 0);
  assert.deepEqual(result.sourceSetup.items, []);
});

test("prompt-only setup resolves a publisher and previews real items without saving it automatically", async (t) => {
  const h = await setupJob(t);
  const starting = await h.news.detectSource(
    { ...h.configured, url: "", prompt: "Follow releases from Example Models" },
    h.id,
  );
  assert.equal(starting.sourceSetup.status, "running");
  const reopened = await h.reopen();
  assert.equal((await reopened.snapshot()).sourceSetup.source.url, "");
  assert.equal(h.starts(), 1);
  await h.complete({
    url: "https://publisher.test/releases",
    kind: "listing",
    label: "Example Models",
    selectors: { items: "//article", title: ".//h2", link: ".//a/@href" },
  });
  const result = await reopened.snapshot();
  assert.equal(result.sourceSetup.status, "ready");
  assert.equal(result.sourceSetup.source.url, "https://publisher.test/releases");
  assert.deepEqual(
    result.sourceSetup.items.map((item) => item.title),
    ["First model", "Second model"],
  );
  assert.equal(result.preferences.value.sources.length, 0);
});

test("source setup rejects a single-page proposal instead of offering it as a new source", async (t) => {
  const h = await setupJob(t);
  await h.news.detectSource({ ...h.configured, url: "" }, h.id);
  await h.complete({
    url: "https://example.test/models",
    kind: "page",
    label: "Models",
  });
  const result = await h.news.snapshot();
  assert.equal(result.sourceSetup.status, "error");
  assert.equal(result.preferences.value.sources.length, 0);
});

test("prompt-only discovery cannot turn a private endpoint into a source", async (t) => {
  const h = await setupJob(t);
  await h.news.detectSource(
    { ...h.configured, url: "", prompt: "Find the publisher" },
    h.id,
  );
  await h.complete({
    url: "https://127.0.0.1/private",
    kind: "feed",
    label: "Private",
  });
  const result = await h.news.snapshot();
  assert.equal(result.sourceSetup.status, "error");
  assert.equal(result.preferences.value.sources.length, 0);
});

test("agent setup cannot replace the selected origin and pending runs recover without duplicate launches", async (t) => {
  const h = await setupJob(t);
  await h.news.detectSource(h.configured, h.id);
  const reopened = await h.reopen();
  assert.equal((await reopened.snapshot()).sourceSetup.id, h.id);
  assert.equal(h.starts(), 1);
  await h.complete({
    url: "https://other.example.test/",
    kind: "listing",
    label: "Other",
    selectors: { items: "//article", title: ".//h2", link: ".//a/@href" },
  });
  assert.equal((await reopened.snapshot()).sourceSetup.status, "error");
});

test("source cancellation only stops the matching owned configuration run", async (t) => {
  const h = await setupJob(t);
  await h.news.detectSource(h.configured, h.id);
  await h.news.stop(randomUUID());
  assert.equal(h.runs[0].state, "running");
  await h.news.stop(h.id);
  assert.equal(h.runs[0].state, "stopped");
  assert.equal((await h.news.snapshot()).sourceSetup.status, "stopped");
});
