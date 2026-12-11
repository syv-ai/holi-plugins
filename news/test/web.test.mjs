import { test as nodeTest } from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { mount } from "../web/app.js";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const test = (name, body) => nodeTest(name, { timeout: 3000 }, body);
const settle = () => new Promise((resolve) => setImmediate(resolve));

const preferences = {
  sources: [
    {
      id: "ae1ac405-644a-4af4-8eb7-d14b5657ab6c",
      url: "https://example.test/feed",
      kind: "feed",
      label: "Example",
      topic: "Design",
    },
  ],
  editionSize: 6,
  topics: { Design: "normal" },
};
const story = (id, title = `Story ${id}`) => ({
  id: `story-${id}`,
  title,
  url: "https://example.test/article",
  source: "Example",
  topic: "Design",
  publishedAt: null,
  excerpt: "A short excerpt.",
});
const snapshot = (stories = [story(1), story(2), story(3), story(4)]) => ({
  preferences: { value: structuredClone(preferences), revision: "r1" },
  preferenceError: null,
  feedback: { dismissedArticleIds: [] },
  edition: {
    day: new Date().toISOString().slice(0, 10),
    mode: "source",
    generatedAt: new Date().toISOString(),
    stories,
  },
  run: null,
  agentAvailable: true,
  warnings: [],
  limits: {
    maxSources: 20,
    minEditionSize: 1,
    sourceKinds: ["auto", "feed", "listing"],
    topicPreferences: ["normal", "less", "hide"],
  },
  feedbackActions: ["not-interested", "less-topic", "reset-dismissed"],
});

function harness(t, initial = snapshot()) {
  const dom = new JSDOM(html, { url: "http://localhost", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const calls = [];
  let current = initial;
  let failure = null;
  let finishPrepare = null;
  let deferPrepare = false;
  let articleResult = {
    available: true,
    byline: "An author",
    blocks: [
      { type: "heading", text: "Article details" },
      { type: "paragraph", text: "Publisher text in a uniform reader." },
    ],
  };
  let articleWait = null;
  const fetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    const op = url.slice("/api/".length);
    if (op === "prepare" && deferPrepare) {
      current = structuredClone(current);
      current.run = { state: "starting", canStop: true };
      await new Promise((resolve) => {
        finishPrepare = resolve;
      });
    }
    if (failure) {
      const result = failure;
      failure = null;
      return { status: 409, json: async () => result };
    }
    if (op === "source-preview")
      return {
        status: 200,
        json: async () => ({
          ok: true,
          value: {
            source: JSON.parse(options.body).source,
            items: [story(1)],
            total: 1,
          },
        }),
      };
    if (op === "article") {
      if (articleWait) await articleWait;
      return { status: 200, json: async () => ({ ok: true, value: articleResult }) };
    }
    if (op === "stop") {
      current = structuredClone(current);
      current.run = null;
      finishPrepare?.();
    }
    if (op === "feedback" && options.body.includes("not-interested")) {
      current = structuredClone(current);
      current.feedback.dismissedArticleIds.push(JSON.parse(options.body).articleId);
    }
    if (
      op === "preferences" &&
      JSON.parse(options.body).revision !== current.preferences.revision
    )
      return {
        status: 409,
        json: async () => ({
          ok: false,
          code: "CONFLICT",
          message: "revision changed",
        }),
      };
    if (op === "preferences") {
      current = structuredClone(current);
      current.preferences.value = JSON.parse(options.body).preferences;
      current.preferences.revision = "r2";
    }
    return { status: 200, json: async () => ({ ok: true, value: current }) };
  };
  const app = mount(dom.window.document, { fetch });
  t.after(() => app.destroy());
  return {
    dom,
    calls,
    app,
    fail(value) {
      failure = value;
    },
    update(value) {
      current = value;
    },
    deferPrepare() {
      deferPrepare = true;
    },
    article(value) {
      articleResult = value;
    },
    deferArticle() {
      let release;
      articleWait = new Promise((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}

test("unresolved agent ownership does not block requesting a source-only refresh", async (t) => {
  const initial = snapshot();
  initial.run = {
    state: "unknown",
    canStop: true,
    error: "Agent approval is unavailable",
  };
  const h = harness(t, initial);
  await settle();
  const refresh = h.dom.window.document.querySelector("#refresh");
  assert.equal(refresh.disabled, false);
  refresh.click();
  await settle();
  assert.equal(h.calls.filter((call) => call.url === "/api/prepare").length, 1);
});

test("finite edition shows a lead, two supporting stories and remaining stories", async (t) => {
  const h = harness(t);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.dom.window.document.querySelectorAll(".story").length, 4);
  assert.equal(h.dom.window.document.querySelector(".lead h2").textContent, "Story 1");
  assert.equal(h.dom.window.document.querySelectorAll(".rest .story").length, 1);
  assert.match(
    h.dom.window.document.querySelector(".edition-end").textContent,
    /4 stories/,
  );
  h.app.destroy();
});

test("zero and one story editions have useful end states", async (t) => {
  const zero = harness(t, snapshot([]));
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(
    zero.dom.window.document.querySelector(".edition-end-state").textContent,
    /No stories remain/,
  );
  zero.app.destroy();
  const one = harness(t, snapshot([story(1)]));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(one.dom.window.document.querySelectorAll(".story").length, 1);
  assert.match(
    one.dom.window.document.querySelector(".edition-end").textContent,
    /1 story/,
  );
  one.app.destroy();
});

test("article text stays inert and article links reject unsafe schemes", async (t) => {
  const malicious = story(1, "<img src=x onerror=alert(1)>");
  malicious.url = "javascript:alert(1)";
  const h = harness(t, snapshot([malicious]));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.dom.window.document.querySelector("img"), null);
  assert.equal(
    h.dom.window.document.querySelector(".lead h2 a").getAttribute("href"),
    null,
  );
  assert.match(h.dom.window.document.querySelector(".lead h2").textContent, /<img/);
  h.app.destroy();
});

test("dismissal uses the revision contract and immediately removes the story", async (t) => {
  const h = harness(t);
  await new Promise((resolve) => setImmediate(resolve));
  h.dom.window.document.querySelector(".lead .story-actions button").click();
  await new Promise((resolve) => setImmediate(resolve));
  const call = h.calls.find((entry) => entry.url.endsWith("/feedback"));
  assert.deepEqual(call.body, {
    revision: "r1",
    articleId: "story-1",
    action: "not-interested",
  });
  assert.equal(h.dom.window.document.querySelector(".lead h2").textContent, "Story 2");
  h.app.destroy();
});

test("reconnect polls status without launching a run, and failed cancellation stays visible", async (t) => {
  const running = snapshot();
  running.run = { state: "running", canStop: true };
  const h = harness(t, running);
  await new Promise((resolve) => setImmediate(resolve));
  h.fail({ ok: false, code: "UNAVAILABLE", message: "offline" });
  h.dom.window.document.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  const before = h.calls.length;
  h.dom.window.dispatchEvent(new h.dom.window.Event("online"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.calls.length, before + 1);
  assert.equal(h.calls.at(-1).url, "/api/status");
  assert.doesNotMatch(
    h.dom.window.document.querySelector("#edition").textContent,
    /being refreshed/,
  );
  h.fail({ ok: false, code: "BUSY", message: "run still stopping" });
  h.dom.window.document.querySelector("#stop").click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(
    h.dom.window.document.querySelector("#notices").textContent,
    /Could not stop/,
  );
  h.app.destroy();
});

test("preference conflict preserves the draft and offers a reload", async (t) => {
  const h = harness(t);
  await new Promise((resolve) => setImmediate(resolve));
  h.dom.window.document.querySelector("#settings").click();
  h.dom.window.document.querySelector("#edition-size").value = "35";
  h.dom.window.document
    .querySelector("#edition-size")
    .dispatchEvent(new h.dom.window.Event("input"));
  const updated = snapshot();
  updated.preferences.revision = "r2";
  updated.preferences.value.editionSize = 7;
  h.update(updated);
  h.dom.window.document.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  h.dom.window.document
    .querySelector("#preferences-form")
    .dispatchEvent(
      new h.dom.window.Event("submit", { bubbles: true, cancelable: true }),
    );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.dom.window.document.querySelector("#edition-size").value, "35");
  assert.equal(
    h.calls.find((call) => call.url === "/api/preferences").body.revision,
    "r1",
  );
  assert.equal(h.dom.window.document.querySelector("#draft-error").hidden, false);
  assert.equal(
    h.dom.window.document.querySelector("#reload-preferences").hidden,
    false,
  );
  h.dom.window.document.querySelector("#reload-preferences").click();
  await settle();
  assert.equal(h.dom.window.document.querySelector("#edition-size").value, "7");
  h.app.destroy();
});

test("collection can be stopped while prepare is pending without a relaunch", async (t) => {
  const h = harness(t);
  await settle();
  h.deferPrepare();
  const doc = h.dom.window.document;
  doc.querySelector("#refresh").click();
  await settle();
  doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  assert.equal(doc.querySelector("#stop").hidden, false);
  assert.equal(doc.querySelector("#stop").disabled, false);
  doc.querySelector("#stop").click();
  await settle();
  assert.equal(h.calls.filter((call) => call.url === "/api/stop").length, 1);
  assert.equal(doc.querySelector("#stop").hidden, true);
  doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  h.dom.window.dispatchEvent(new h.dom.window.Event("online"));
  await settle();
  assert.equal(h.calls.filter((call) => call.url === "/api/prepare").length, 1);
});

test("unknown and failed owned runs expose their error and retry Stop", async (t) => {
  for (const state of ["unknown", "failed"]) {
    const value = snapshot();
    value.run = { state, canStop: true, error: "Cancellation receipt missing" };
    const h = harness(t, value);
    await settle();
    const doc = h.dom.window.document;
    assert.equal(doc.querySelector("#stop").hidden, false);
    assert.match(
      doc.querySelector("#edition").textContent,
      /Cancellation receipt missing/,
    );
    assert.match(doc.querySelector("#edition").textContent, /Retry Stop/);
    h.fail({ ok: false, code: "UNAVAILABLE", message: "offline" });
    doc.querySelector("#stop").click();
    await settle();
    assert.equal(doc.querySelector("#stop").disabled, false);
    assert.match(
      doc.querySelector("#edition").textContent,
      /Cancellation receipt missing/,
    );
    doc.querySelector("#stop").click();
    await settle();
    assert.equal(doc.querySelector("#stop").hidden, true);
  }
});

test("routine refresh status and collection diagnostics do not appear above the edition", async (t) => {
  const initial = snapshot();
  initial.warnings = [
    "Agent result rejected: Agent result does not match the edition contract",
  ];
  const h = harness(t, initial);
  await settle();
  const doc = h.dom.window.document;
  doc.querySelector("#refresh").click();
  await settle();
  assert.doesNotMatch(doc.querySelector("#notices").textContent, /up to date/i);
  assert.doesNotMatch(
    doc.querySelector("#edition").textContent,
    /Agent result rejected/,
  );
  doc.querySelector("#settings").click();
  assert.match(
    doc.querySelector("#settings-issues").textContent,
    /Agent result rejected/,
  );
});

test("source names open editable parameters without exposing inline fields", async (t) => {
  const value = snapshot([{ ...story(1), topic: "" }]);
  value.preferences.value.sources[0].topic = "";
  value.preferences.value.topics = {};
  const h = harness(t, value);
  await settle();
  const doc = h.dom.window.document;
  assert.equal(doc.querySelectorAll(".story-actions button")[1].disabled, true);
  doc.querySelector("#settings").click();
  const row = doc.querySelector("#sources button");
  assert.equal(row.textContent, "Example");
  assert.equal(doc.querySelector("#sources input, #sources select"), null);
  assert.equal(doc.querySelector("#topics").closest("fieldset").hidden, true);
  row.click();
  await settle();
  assert.equal(doc.querySelector("#source-dialog").open, true);
  assert.equal(doc.querySelector("#source-url").value, "https://example.test/feed");
  assert.equal(doc.querySelector("#source-parameters").open, true);
  doc.querySelector("#source-remove").click();
  await settle();
  assert.equal(doc.querySelector("#source-dialog").open, false);
  assert.equal(doc.querySelectorAll("#sources button").length, 0);
  doc
    .querySelector("#preferences-form")
    .dispatchEvent(
      new h.dom.window.Event("submit", { bubbles: true, cancelable: true }),
    );
  await settle();
  assert.equal(
    h.calls.find((call) => call.url === "/api/preferences").body.preferences.sources
      .length,
    0,
  );
});

test("story thumbnails are same-origin and failures show an empty image state", async (t) => {
  const h = harness(t);
  await settle();
  const picture = h.dom.window.document.querySelector(".lead img");
  assert.equal(picture.getAttribute("src"), "/media/story-1");
  picture.dispatchEvent(new h.dom.window.Event("error"));
  assert.equal(h.dom.window.document.querySelector(".lead img"), null);
  assert.match(
    h.dom.window.document.querySelector(".lead .art").textContent,
    /No image available/,
  );
  assert.equal(h.dom.window.document.querySelector(".lead .art-mark"), null);
});

test("headline opens a uniform reader, preserves inert content and returns to the edition", async (t) => {
  const h = harness(t);
  await settle();
  h.article({
    available: true,
    byline: "An author",
    blocks: [
      { type: "heading", text: "Article details" },
      { type: "paragraph", text: '<img src=x onerror="alert(1)">' },
    ],
  });
  const document = h.dom.window.document;
  document.querySelector(".lead h2 a").click();
  await settle();
  const reader = document.querySelector("#reader");
  assert.equal(reader.hidden, false);
  assert.equal(document.querySelector("#edition").hidden, true);
  assert.equal(reader.querySelector("h1").textContent, "Story 1");
  assert.equal(reader.querySelector("h2").textContent, "Article details");
  assert.equal(
    reader.querySelector(".reader-content p").textContent,
    '<img src=x onerror="alert(1)">',
  );
  assert.equal(reader.querySelector(".reader-content img"), null);
  assert.equal(
    reader.querySelector(".original-link").href,
    "https://example.test/article",
  );
  assert.equal(reader.querySelector(".original-link").rel, "noopener noreferrer");
  assert.deepEqual(h.calls.find((call) => call.url === "/api/article").body, {
    articleId: "story-1",
  });
  reader.querySelector("button").click();
  assert.equal(reader.hidden, true);
  assert.equal(document.querySelector("#edition").hidden, false);
  assert.equal(document.querySelectorAll(".story").length, 4);
});

test("reader offers original and retry on failure, and late content cannot reopen it", async (t) => {
  const h = harness(t);
  await settle();
  const document = h.dom.window.document;
  h.fail({ ok: false, code: "UNAVAILABLE", message: "Offline" });
  document.querySelector(".lead h2 a").click();
  await settle();
  const reader = document.querySelector("#reader");
  assert.match(reader.textContent, /Could not load/);
  assert.ok(reader.querySelector("a[href]"));
  const release = h.deferArticle();
  [...reader.querySelectorAll("button")]
    .find((button) => button.textContent === "Retry")
    .click();
  await settle();
  assert.equal(reader.querySelector("article").getAttribute("aria-busy"), "true");
  reader.querySelector("button").click();
  release();
  await settle();
  assert.equal(reader.hidden, true);
  assert.equal(reader.children.length, 0);
});

test("restricted articles keep the original link and show only the saved excerpt", async (t) => {
  const h = harness(t);
  await settle();
  h.article({ available: false, restricted: true, blocks: [] });
  const document = h.dom.window.document;
  document.querySelector(".lead .art").click();
  await settle();
  const reader = document.querySelector("#reader");
  assert.match(reader.textContent, /requires publisher access/);
  assert.match(reader.textContent, /A short excerpt/);
  assert.equal(
    reader.querySelector(".original-link").href,
    "https://example.test/article",
  );
});

test("pictures expose loading until ready and unchanged status polls do not restart it", async (t) => {
  const h = harness(t);
  await settle();
  const doc = h.dom.window.document;
  const art = doc.querySelector(".lead .art");
  assert.equal(art.getAttribute("aria-busy"), "true");
  const picture = art.querySelector("img");
  assert.equal(picture.hidden, false);
  picture.dispatchEvent(new h.dom.window.Event("load"));
  await settle();
  assert.equal(art.getAttribute("aria-busy"), "false");
  assert.equal(picture.hidden, false);
  doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  assert.equal(doc.querySelector(".lead .art").getAttribute("aria-busy"), "false");
  assert.equal(doc.querySelector(".lead img").hidden, false);
});

test("reader picture failures end loading without collapsing its image region", async (t) => {
  const h = harness(t);
  await settle();
  const doc = h.dom.window.document;
  doc.querySelector(".lead h2 a").click();
  await settle();
  const hero = doc.querySelector(".reader-image");
  assert.equal(hero.getAttribute("aria-busy"), "true");
  hero.querySelector("img").dispatchEvent(new h.dom.window.Event("error"));
  assert.equal(hero.getAttribute("aria-busy"), "false");
  assert.equal(hero.hidden, false);
  assert.match(hero.textContent, /No image available/);
});

test("settings omit Topic and Page choices without erasing legacy source metadata", async (t) => {
  const initial = snapshot();
  initial.preferences.value.sources[0].kind = "page";
  const h = harness(t, initial);
  await settle();
  const doc = h.dom.window.document;
  doc.querySelector("#settings").click();
  assert.equal(doc.querySelector('#sources option[value="page"]'), null);
  assert.equal(
    Array.from(doc.querySelectorAll("#sources label")).some(
      (label) => label.textContent.trim() === "Topic",
    ),
    false,
  );
  const count = doc.querySelector("#edition-size");
  count.value = "35";
  count.dispatchEvent(new h.dom.window.Event("input"));
  doc
    .querySelector("#preferences-form")
    .dispatchEvent(
      new h.dom.window.Event("submit", { bubbles: true, cancelable: true }),
    );
  await settle();
  const saved = h.calls.find((call) => call.url === "/api/preferences");
  assert.equal(saved.body.preferences.editionSize, 35);
  assert.equal(saved.body.preferences.sources[0].kind, "page");
  assert.equal(saved.body.preferences.sources[0].topic, "Design");
});

test("changing a source type opens validation without mutating the settings draft", async (t) => {
  const h = harness(t);
  await settle();
  const doc = h.dom.window.document;
  doc.querySelector("#settings").click();
  doc.querySelector("#sources button").click();
  await settle();
  const kind = doc.querySelector("#source-kind");
  kind.value = "listing";
  kind.dispatchEvent(new h.dom.window.Event("input"));
  doc.querySelector("#source-close").click();
  await settle();
  doc
    .querySelector("#preferences-form")
    .dispatchEvent(
      new h.dom.window.Event("submit", { bubbles: true, cancelable: true }),
    );
  await settle();
  const saved = h.calls.find((call) => call.url === "/api/preferences");
  assert.equal(saved.body.preferences.sources[0].kind, "feed");
});
