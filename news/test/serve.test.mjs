import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { once } from "node:events";
import { createNewsServer } from "../lib/serve.mjs";
import { createNews } from "../lib/news.mjs";
import { createStore } from "../lib/store.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

test("the source API accepts description-only detection but requires a URL for manual preview", async (t) => {
  const h = await serve(t);
  const source = {
    id: "7137eac5-d99c-4c80-a207-32e56ca42cb5",
    url: "",
    kind: "auto",
    label: "",
    topic: "",
    prompt: "News from Example Radio",
  };
  const id = "2269bd09-d4d4-4929-b6e8-17a84a788afb";
  h.news.detectSource = async (request, requestId) => ({
    sourceSetup: { id: requestId, status: "running", source: request },
  });
  const detected = await call(h.port, {
    path: "/api/source-detect",
    body: JSON.stringify({ source, id }),
  });
  assert.equal(detected.status, 200);
  const result = detected.json();
  assert.equal(result.ok, true);
  assert.equal(result.value.sourceSetup.status, "running");
  assert.equal(result.value.sourceSetup.source.prompt, source.prompt);
  const preview = await call(h.port, {
    path: "/api/source-preview",
    body: JSON.stringify({ source }),
  });
  assert.equal(preview.json().ok, false);
  assert.equal(preview.json().code, "INVALID");
});

test("source preview exposes download-limit guidance without leaking the underlying error", async (t) => {
  const h = await serve(t);
  h.news.previewSource = async () => {
    throw Object.assign(new Error("/Users/private token=secret"), {
      code: "TOO_LARGE",
    });
  };
  const response = await call(h.port, {
    path: "/api/source-preview",
    body: JSON.stringify({
      source: {
        id: "7137eac5-d99c-4c80-a207-32e56ca42cb5",
        url: "https://example.test/models",
        kind: "auto",
        label: "Models",
        topic: "",
      },
    }),
  });
  assert.equal(response.json().ok, false);
  assert.match(response.json().message, /download limits/i);
  assert.doesNotMatch(response.text, /Users|private|secret/);
});

function newsFixture(sources = []) {
  let snapshot = {
    preferences: {
      revision: "revision",
      value: { sources, editionSize: 6, topics: {} },
    },
    preferenceError: null,
    edition: null,
    run: null,
  };
  const effects = {
    saved: [],
    feedback: [],
    prepared: 0,
    automaticChecks: 0,
    collected: 0,
    visits: [],
    exposures: [],
    preparations: [],
    closed: 0,
    stopped: 0,
  };
  const news = {
    snapshot: async () => structuredClone(snapshot),
    collect: async () => {
      effects.collected++;
      return structuredClone(snapshot);
    },
    savePreferences: async (value) => {
      effects.saved.push(value);
      return structuredClone(snapshot);
    },
    feedback: async (value) => {
      effects.feedback.push(value);
      return structuredClone(snapshot);
    },
    visit: async (value) => {
      effects.visits.push(value);
      return { visitId: value.visitId, previousVisitAt: null };
    },
    expose: async (value) => {
      effects.exposures.push(value);
      return { previousVisitAt: null, exposures: [] };
    },
    prepare: async (value = {}) => {
      effects.preparations.push(value);
      effects.prepared++;
      snapshot.edition = { day: "2026-01-01", stories: [] };
      return structuredClone(snapshot);
    },
    autoPrepare: async () => {
      effects.automaticChecks++;
    },
    stop: async () => {
      effects.stopped++;
      return structuredClone(snapshot);
    },
    close: async () => {
      effects.closed++;
    },
  };
  return {
    news,
    effects,
    update: (value) => {
      snapshot = value;
    },
  };
}
async function serve(t, options = {}) {
  const fixture = newsFixture();
  const server = createNewsServer({ news: fixture.news, ...options });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { ...fixture, server, port: server.address().port };
}
function call(
  port,
  {
    path = "/api/status",
    method = "POST",
    headers = {},
    body = "{}",
    defaults = true,
  } = {},
) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          ...(defaults ? { "x-news": "1", "content-type": "application/json" } : {}),
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json: () => JSON.parse(text),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
async function settle() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

test("accepts assigned ephemeral Host and exactly matching origin", async (t) => {
  const { port } = await serve(t);
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`]) {
    const response = await call(port, {
      headers: { host, origin: `http://${host}` },
    });
    assert.equal(response.status, 200);
    assert.equal(response.json().ok, true);
  }
});

test("host, origin, preflight and browser request protections prevent all mutations", async (t) => {
  const { port, effects } = await serve(t);
  for (const options of [
    { headers: { host: "evil.example" } },
    { headers: { host: "localhost:0" } },
    { headers: { origin: "null" } },
    { headers: { origin: "https://evil.example" } },
    {
      headers: {
        host: `127.0.0.1:${port}`,
        origin: `http://localhost:${port}`,
      },
    },
    { headers: { "sec-fetch-site": "cross-site" } },
    {
      method: "OPTIONS",
      headers: { origin: "null", "access-control-request-method": "POST" },
    },
    { defaults: false },
    { headers: { "content-type": "application/json-evil" } },
    { headers: { "content-type": "text/plain" } },
  ]) {
    const response = await call(port, { path: "/api/prepare", ...options });
    assert.ok(response.status >= 400);
    assert.equal(response.headers["access-control-allow-origin"], undefined);
  }
  assert.equal(effects.prepared, 0);
  assert.equal(effects.stopped, 0);
  assert.deepEqual(effects.saved, []);
});

test("validates exact fields for every operation before invoking news", async (t) => {
  const { port, effects } = await serve(t);
  for (const [operation, body] of [
    ["preferences", { preferences: {} }],
    ["preferences", { revision: "revision", preferences: {}, extra: true }],
    ["preferences", { revision: 1, preferences: {} }],
    ["feedback", { revision: "revision", action: "not-interested" }],
    [
      "feedback",
      {
        revision: "revision",
        action: "less-topic",
        articleId: "story",
        extra: 1,
      },
    ],
    ["feedback", { revision: "revision", action: "invented" }],
    ["status", { extra: 1 }],
    ["prepare", { extra: 1 }],
    ["stop", { extra: 1 }],
  ]) {
    const response = await call(port, {
      path: `/api/${operation}`,
      body: JSON.stringify(body),
    });
    assert.equal(response.json().code, "INVALID");
  }
  assert.equal(effects.prepared, 0);
  assert.equal(effects.stopped, 0);
  assert.deepEqual(effects.saved, []);
  assert.deepEqual(effects.feedback, []);
  const preferences = { sources: [], editionSize: 6, topics: {} };
  assert.equal(
    (
      await call(port, {
        path: "/api/preferences",
        body: JSON.stringify({ revision: "revision", preferences }),
      })
    ).json().ok,
    true,
  );
  assert.equal(
    (
      await call(port, {
        path: "/api/feedback",
        body: JSON.stringify({
          revision: "revision",
          action: "reset-dismissed",
        }),
      })
    ).json().ok,
    true,
  );
  assert.equal(effects.saved.length, 1);
  assert.equal(effects.feedback.length, 1);
});

test("rejects malformed, non-object and oversized JSON with bounded failures", async (t) => {
  const { port, effects } = await serve(t);
  for (const body of [
    "{",
    "null",
    "[]",
    "1",
    JSON.stringify({ payload: "x".repeat(65536) }),
  ]) {
    const response = await call(port, { path: "/api/prepare", body });
    assert.equal(response.status, 400);
    assert.equal(response.json().code, "INVALID");
  }
  assert.equal(effects.prepared, 0);
});

test("serves self-only assets with production file iframe compatibility", async (t) => {
  const { port } = await serve(t);
  const response = await call(port, { path: "/", method: "GET", body: "" });
  assert.equal(response.status, 200);
  const csp = response.headers["content-security-policy"];
  assert.match(csp, /frame-ancestors file:/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /connect-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline|https?:|\*/);
  for (const path of ["/app.js", "/source-setup.js", "/icons.js"]) {
    const asset = await call(port, { path, method: "GET", body: "" });
    assert.equal(asset.status, 200);
    assert.match(asset.headers["content-type"], /javascript/);
  }
  const unknown = await call(port, {
    path: "/lib/agent.mjs",
    method: "GET",
    body: "",
  });
  assert.equal(unknown.status, 404);
});

test("never discloses paths or credentials in failures, including tagged errors", async (t) => {
  const fixture = newsFixture();
  fixture.news.prepare = async () => {
    throw new Error("/Users/person/private token=secret");
  };
  fixture.news.stop = async () => {
    throw Object.assign(new Error("/Users/person/private token=secret"), {
      code: "UNAVAILABLE",
    });
  };
  const { port } = await serve(t, { news: fixture.news });
  for (const operation of ["prepare", "stop"]) {
    const response = await call(port, { path: `/api/${operation}` });
    assert.equal(response.json().ok, false);
    assert.doesNotMatch(response.text, /Users|private|secret/);
  }
});

test("collects on listening and thirty minutes after completion without preparing", async (t) => {
  let tick;
  let delay;
  let release;
  let collections = 0;
  let cleared = 0;
  let scheduled = 0;
  const fixture = newsFixture();
  fixture.news.collect = async () => {
    collections++;
    await new Promise((resolve) => {
      release = resolve;
    });
    if (collections === 2) throw Error("collection failed");
  };
  const { server, port } = await serve(t, {
    news: fixture.news,
    setTimer: (callback, ms) => {
      scheduled++;
      if (ms === 60 * 1000) return 43;
      tick = callback;
      delay = ms;
      return 42;
    },
    clearTimer: () => {
      cleared++;
    },
  });
  assert.equal(collections, 1);
  assert.equal(tick, undefined);
  await call(port);
  await call(port);
  assert.equal(collections, 1);
  release();
  await settle();
  assert.equal(delay, 30 * 60 * 1000);
  const run = tick();
  await tick();
  assert.equal(collections, 2);
  release();
  await run;
  assert.equal(delay, 30 * 60 * 1000);
  assert.equal(fixture.effects.prepared, 0);
  const closingRun = tick();
  await new Promise((resolve) => server.close(resolve));
  const schedulesBeforeClose = scheduled;
  release();
  await closingRun;
  assert.equal(scheduled, schedulesBeforeClose);
  await tick();
  assert.equal(collections, 3);
  assert.ok(cleared > 0);
  assert.equal(fixture.effects.closed, 1);
});

test("startup and minute checks catch local six and waking days without changing collection cadence", async (t) => {
  const vault = await mkdtemp(path.join(tmpdir(), "news-daily-server-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const store = createStore(vault);
  const source = {
    id: "7137eac5-d99c-4c80-a207-32e56ca42cb5",
    url: "https://example.test/feed",
    kind: "feed",
    label: "Example",
  };
  await store.writePreferences((await store.read()).preferences.revision, {
    sources: [source],
    editionSize: 20,
  });
  let clock = new Date(2026, 11, 10, 5, 59),
    collections = 0;
  const news = createNews({
    store,
    agent: { available: false },
    now: () => clock,
    sources: {
      collect: async () => {
        collections++;
        return {
          articles: [
            {
              id: `item-${collections}`,
              title: "Actual source item",
              url: "https://example.test/item",
              sourceId: source.id,
              source: source.label,
              publishedAt: null,
              excerpt: "",
            },
          ],
          warnings: [],
        };
      },
    },
  });
  const timers = new Map(),
    cleared = new Set();
  const { server, port } = await serve(t, {
    news,
    setTimer(callback, ms) {
      timers.set(ms, callback);
      return callback;
    },
    clearTimer(callback) {
      cleared.add(callback);
    },
  });
  const waitFor = async (condition) => {
    for (let n = 0; n < 1000; n++) {
      if (await condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.fail("Timed out waiting for observable News outcome");
  };
  await waitFor(() => timers.has(30 * 60 * 1000));
  assert.equal((await news.snapshot()).edition, null);
  const minute = timers.get(60 * 1000);
  clock = new Date(2026, 11, 10, 6);
  minute();
  await waitFor(
    async () => (await store.readAutomatic()).value.lastGeneratedDay === "2026-12-10",
  );
  const first = (await news.snapshot()).edition;
  await call(port);
  minute();
  await settle();
  assert.equal((await news.snapshot()).edition.key, first.key);
  assert.equal(collections, 1);
  clock = new Date(2026, 11, 12, 12);
  minute();
  await waitFor(
    async () => (await store.readAutomatic()).value.lastGeneratedDay === "2026-12-12",
  );
  assert.equal(collections, 1);
  await timers.get(30 * 60 * 1000)();
  assert.equal(collections, 2);
  const marker = await store.readAutomatic();
  await new Promise((resolve) => server.close(resolve));
  assert.ok(cleared.has(minute));
  assert.ok(cleared.has(timers.get(30 * 60 * 1000)));
  const schedules = [...timers];
  clock = new Date(2026, 11, 13, 12);
  minute();
  assert.deepEqual([...timers], schedules);
  assert.deepEqual(await store.readAutomatic(), marker);
});

test("slow or failed automatic work never stalls collection, overlaps, or rearms after close", async (t) => {
  const fixture = newsFixture();
  let release,
    reject,
    checks = 0;
  fixture.news.autoPrepare = () => {
    checks++;
    return new Promise((resolve, refuse) => {
      release = resolve;
      reject = refuse;
    });
  };
  const timers = new Map();
  const { server } = await serve(t, {
    news: fixture.news,
    setTimer(callback, ms) {
      timers.set(ms, callback);
      return callback;
    },
    clearTimer() {},
  });
  await settle();
  const minute = timers.get(60 * 1000);
  minute();
  await settle();
  assert.equal(checks, 1);
  await timers.get(30 * 60 * 1000)();
  assert.equal(fixture.effects.collected, 2);
  reject(Error("Automatic work failed"));
  await settle();
  minute();
  await settle();
  assert.equal(checks, 2);
  await new Promise((resolve) => server.close(resolve));
  release();
  await settle();
  minute();
  assert.equal(checks, 2);
});

test("reader and media accept only current non-dismissed edition IDs", async (t) => {
  const reads = [];
  const reader = {
    read: async (story) => {
      reads.push(story.id);
      return {
        title: story.title,
        blocks: [{ type: "paragraph", text: "Readable article" }],
        available: true,
      };
    },
    image: async (story) => {
      reads.push(story.id);
      return { type: "image/png", body: Buffer.from([137, 80, 78, 71]) };
    },
    close() {},
  };
  const fixture = await serve(t, { reader });
  fixture.update({
    edition: {
      stories: [
        {
          id: "known",
          title: "A real story",
          url: "https://example.test/article",
        },
        { id: "dismissed", title: "Dismissed" },
      ],
    },
    feedback: { dismissedArticleIds: ["dismissed"] },
  });
  const result = await call(fixture.port, {
    path: "/api/article",
    body: JSON.stringify({ articleId: "known" }),
  });
  assert.equal(result.json().value.title, "A real story");
  for (const body of [
    { articleId: "unknown" },
    { articleId: "dismissed" },
    { articleId: "known", url: "https://example.test/arbitrary" },
    { url: "https://example.test/arbitrary" },
  ]) {
    assert.equal(
      (
        await call(fixture.port, {
          path: "/api/article",
          body: JSON.stringify(body),
        })
      ).json().ok,
      false,
    );
  }
  assert.equal(
    (
      await call(fixture.port, {
        path: "/api/article",
        defaults: false,
        body: JSON.stringify({ articleId: "known" }),
      })
    ).status,
    403,
  );
  const picture = await call(fixture.port, {
    path: "/media/known",
    method: "GET",
    body: "",
  });
  assert.equal(picture.status, 200);
  assert.equal(picture.headers["content-type"], "image/png");
  assert.equal(picture.headers["x-content-type-options"], "nosniff");
  assert.match(picture.headers["content-security-policy"], /img-src 'self'/);
  for (const id of ["unknown", "dismissed"])
    assert.equal(
      (
        await call(fixture.port, {
          path: "/media/" + id,
          method: "GET",
          body: "",
        })
      ).status,
      404,
    );
  assert.equal(
    (
      await call(fixture.port, {
        path: "/media/known",
        method: "GET",
        body: "",
        headers: { "sec-fetch-site": "cross-site" },
      })
    ).status,
    403,
  );
  assert.deepEqual(reads, ["known", "known"]);
});

test("reader failures remain bounded and do not reveal publisher or local diagnostics", async (t) => {
  const reader = {
    read: async () => {
      throw Error("token=secret /Users/private/path");
    },
    image: async () => {
      throw Error("token=secret");
    },
    close() {},
  };
  const fixture = await serve(t, { reader });
  fixture.update({ edition: { stories: [{ id: "known", title: "A story" }] } });
  const article = await call(fixture.port, {
    path: "/api/article",
    body: JSON.stringify({ articleId: "known" }),
  });
  assert.equal(article.json().ok, false);
  assert.doesNotMatch(article.text, /secret|Users/);
  const picture = await call(fixture.port, {
    path: "/media/known",
    method: "GET",
    body: "",
  });
  assert.equal(picture.status, 404);
  assert.doesNotMatch(picture.text, /secret/);
});

test("file-backed sidebar navigation can load the shell without opening cross-site API or media access", async (t) => {
  const { port, effects } = await serve(t);
  const headers = {
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "iframe",
  };
  const shell = await call(port, {
    path: "/",
    method: "GET",
    headers,
    defaults: false,
    body: "",
  });
  assert.equal(shell.status, 200);
  assert.ok(shell.headers["content-type"].startsWith("text/html"));
  assert.match(shell.headers["content-security-policy"], /frame-ancestors file:/);
  for (const options of [
    { path: "/api/status", method: "POST" },
    { path: "/api/prepare", method: "POST" },
    { path: "/media/story", method: "GET" },
    { path: "/app.js", method: "GET" },
    {
      path: "/",
      method: "GET",
      headers: {
        ...headers,
        "sec-fetch-mode": "no-cors",
        "sec-fetch-dest": "image",
      },
    },
    { path: "/", method: "GET", headers: { ...headers, origin: "null" } },
  ]) {
    const response = await call(port, { headers, ...options });
    assert.equal(response.status, 403);
  }
  assert.equal(effects.prepared, 0);
});

test("host-provided Vim hints load as a self-only asset without an iframe capability bridge", async (t) => {
  const script = "globalThis.newsHintFixture = true;";
  const h = await serve(t, { hintBridge: script });
  const shell = await call(h.port, { path: "/", method: "GET", body: "" });
  assert.match(shell.text, /<script src="holi-hints.js"><\/script>/);
  assert.doesNotMatch(
    shell.headers["content-security-policy"],
    /unsafe-inline|unsafe-eval/,
  );
  const asset = await call(h.port, { path: "/holi-hints.js", method: "GET", body: "" });
  assert.equal(asset.status, 200);
  assert.match(asset.headers["content-type"], /javascript/);
  assert.equal(asset.text, script);
  const standalone = await serve(t);
  const withoutHost = await call(standalone.port, {
    path: "/",
    method: "GET",
    body: "",
  });
  assert.doesNotMatch(withoutHost.text, /holi-hints\.js/);
  assert.equal(
    (await call(standalone.port, { path: "/holi-hints.js", method: "GET", body: "" }))
      .status,
    404,
  );
});

test("visit, exposure and contextual preparation have strict bounded HTTP contracts", async (t) => {
  const h = await serve(t);
  const visitId = "2269bd09-d4d4-4929-b6e8-17a84a788afb";
  const exposure = {
    visitId,
    editionKey: "opaque-edition",
    articleIds: ["story-1", "story-2"],
  };
  const post = (operation, body) =>
    call(h.port, { path: `/api/${operation}`, body: JSON.stringify(body) });
  for (const [operation, body] of [
    ["visit", {}],
    ["visit", { visitId: "not-a-uuid" }],
    ["visit", { visitId, at: "2026-01-01T00:00:00Z" }],
    ["prepare", { visitId: null }],
    ["prepare", { visitId: "bad" }],
    ["exposure", { ...exposure, articleIds: ["a", "a"] }],
    [
      "exposure",
      { ...exposure, articleIds: Array.from({ length: 121 }, (_, i) => String(i)) },
    ],
    ["exposure", { ...exposure, articleIds: [""] }],
    ["exposure", { ...exposure, articleIds: ["x".repeat(257)] }],
    ["exposure", { ...exposure, editionKey: "" }],
    ["exposure", { ...exposure, editionKey: "x".repeat(257) }],
    ["exposure", { ...exposure, visitId: "bad" }],
    ["exposure", { ...exposure, at: "2026-01-01T00:00:00Z" }],
  ])
    assert.equal((await post(operation, body)).json().code, "INVALID");
  assert.deepEqual(h.effects.visits, []);
  assert.deepEqual(h.effects.exposures, []);
  assert.equal(h.effects.prepared, 0);
  await call(h.port);
  assert.deepEqual(h.effects.visits, []);
  const visited = (await post("visit", { visitId })).json();
  assert.deepEqual(visited, { ok: true, value: { visitId, previousVisitAt: null } });
  assert.equal((await post("exposure", exposure)).json().ok, true);
  assert.equal((await post("prepare", { visitId })).json().ok, true);
  assert.deepEqual(h.effects.visits, [{ visitId }]);
  assert.deepEqual(h.effects.exposures, [exposure]);
  assert.deepEqual(h.effects.preparations, [{ visitId }]);
  h.news.expose = async () => {
    throw Object.assign(Error("/private/secret"), { code: "CONFLICT" });
  };
  const stale = await post("exposure", exposure);
  assert.equal(stale.json().code, "CONFLICT");
  assert.doesNotMatch(stale.text, /private|secret/);
});

test("HTTP visit retries preserve the previous visible cutoff and stale editions cannot record exposure in a native vault", async (t) => {
  const vault = await mkdtemp(path.join(tmpdir(), "news-http-visits-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const store = createStore(vault);
  const source = {
    id: "7137eac5-d99c-4c80-a207-32e56ca42cb5",
    url: "https://example.test/feed",
    kind: "feed",
    label: "Example",
  };
  const initial = await store.read();
  await store.writePreferences(initial.preferences.revision, {
    sources: [source],
    editionSize: 6,
  });
  const article = {
    id: "story-1",
    title: "A development",
    url: "https://example.test/story",
    source: "Example",
    sourceId: source.id,
    publishedAt: "2026-01-01T10:00:00Z",
    excerpt: "Reported evidence.",
  };
  const edition = {
    day: "2026-01-01",
    mode: "source",
    generatedAt: "2026-01-01T12:00:00Z",
    sources: [source],
    stories: [article],
  };
  await store.writeEdition(edition);
  const firstAt = new Date(Date.now() - 24 * 3600000).toISOString();
  let at = firstAt;
  const snapshot = async () => {
    const data = await store.read();
    return {
      ...data,
      edition: data.edition && { ...data.edition, key: data.editionKey },
    };
  };
  const news = {
    snapshot,
    collect: snapshot,
    visit: ({ visitId }) => store.beginVisit(visitId, at),
    expose: (value) => store.recordExposure(value, at),
    close: async () => {},
  };
  const h = await serve(t, { news, reader: { image: async () => null, close() {} } });
  const post = async (operation, body) =>
    (
      await call(h.port, { path: `/api/${operation}`, body: JSON.stringify(body) })
    ).json();
  const visitId = "2269bd09-d4d4-4929-b6e8-17a84a788afb";
  const first = await post("visit", { visitId });
  assert.deepEqual(first.value, { visitId, previousVisitAt: null });
  const current = (await call(h.port)).json().value;
  await call(h.port, { path: "/media/story-1", method: "GET", body: "" });
  at = new Date().toISOString();
  assert.deepEqual((await post("visit", { visitId })).value, first.value);
  const nextId = "1467279f-7a8a-4bad-bffd-3e2be481c7f5";
  assert.deepEqual((await post("visit", { visitId: nextId })).value, {
    visitId: nextId,
    previousVisitAt: firstAt,
  });
  assert.equal(
    (
      await post("exposure", {
        visitId: nextId,
        editionKey: current.edition.key,
        articleIds: [article.id],
      })
    ).ok,
    true,
  );
  await store.writeEdition({ ...edition, stories: [{ ...article, id: "story-2" }] });
  assert.equal(
    (
      await post("exposure", {
        visitId: nextId,
        editionKey: current.edition.key,
        articleIds: [article.id],
      })
    ).code,
    "CONFLICT",
  );
  const context = await store.readVisitContext(nextId);
  assert.deepEqual(context.exposures, [{ articleId: article.id, at }]);
});
