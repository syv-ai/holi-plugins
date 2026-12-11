import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { once } from "node:events";
import { createNewsServer } from "../lib/serve.mjs";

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
    closed: 0,
    stopped: 0,
  };
  const news = {
    snapshot: async () => structuredClone(snapshot),
    savePreferences: async (value) => {
      effects.saved.push(value);
      return structuredClone(snapshot);
    },
    feedback: async (value) => {
      effects.feedback.push(value);
      return structuredClone(snapshot);
    },
    prepare: async () => {
      effects.prepared++;
      snapshot.edition = { day: "2026-01-01", stories: [] };
      return structuredClone(snapshot);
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

test("prepares once on startup and local day rollover, never on status polling", async (t) => {
  let date = new Date(2026, 0, 1, 23, 59);
  let tick;
  let cleared = 0;
  const fixture = newsFixture([{ id: "configured" }]);
  const { server, port } = await serve(t, {
    news: fixture.news,
    now: () => date,
    setTimer: (callback) => {
      tick = callback;
      return 42;
    },
    clearTimer: () => {
      cleared++;
    },
  });
  await settle();
  assert.equal(fixture.effects.prepared, 1);
  await call(port);
  await call(port);
  assert.equal(fixture.effects.prepared, 1);
  date = new Date(2026, 0, 2, 0, 0);
  await tick();
  assert.equal(fixture.effects.prepared, 2);
  await tick();
  assert.equal(fixture.effects.prepared, 2);
  await new Promise((resolve) => server.close(resolve));
  assert.ok(cleared > 0);
  assert.equal(fixture.effects.closed, 1);
  assert.equal(fixture.effects.stopped, 0);
});

test("does not auto-prepare existing daily editions or empty source lists", async (t) => {
  for (const existing of [false, true]) {
    const fixture = newsFixture(existing ? [{ id: "configured" }] : []);
    if (existing)
      fixture.update({
        preferences: { value: { sources: [{ id: "configured" }] } },
        edition: { day: "2026-01-01", stories: [] },
      });
    let tick;
    await serve(t, {
      news: fixture.news,
      now: () => new Date(2026, 0, 1, 12),
      setTimer: (callback) => {
        tick = callback;
      },
      clearTimer: () => {},
    });
    await settle();
    await tick();
    assert.equal(fixture.effects.prepared, 0);
  }
});

test("does not automatically relaunch a pending owned run after startup", async (t) => {
  const fixture = newsFixture();
  fixture.update({
    preferences: { value: { sources: [{ id: "configured" }] } },
    edition: null,
    run: { state: "unknown", canStop: false },
  });
  let tick;
  await serve(t, {
    news: fixture.news,
    setTimer: (callback) => {
      tick = callback;
    },
    clearTimer: () => {},
  });
  await settle();
  await tick();
  assert.equal(fixture.effects.prepared, 0);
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
