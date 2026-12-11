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
    },
  ],
  editionSize: 6,
};
const story = (id, title = `Story ${id}`) => ({
  id: `story-${id}`,
  title,
  url: "https://example.test/article",
  source: "Example",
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
  },
  feedbackActions: ["not-interested", "less-like", "reset-dismissed"],
});

function harness(t, initial = snapshot()) {
  const dom = new JSDOM(html, { url: "http://localhost", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const calls = [];
  let current = initial;
  let failure = null;
  let finishPrepare = null;
  let deferPrepare = false;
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
  };
}

test("edition chrome uses named icons without promotional copy or story counts", async (t) => {
  const h = harness(t);
  await settle();
  const doc = h.dom.window.document;
  for (const [id, name] of [
    ["refresh", "Refresh edition"],
    ["stop", "Stop refresh"],
    ["settings", "Sources & settings"],
  ]) {
    const control = doc.getElementById(id);
    assert.equal(control.getAttribute("aria-label"), name);
    assert.equal(control.textContent.trim(), "");
  }
  assert.doesNotMatch(
    doc.querySelector("#edition").textContent,
    /YOUR DAILY EDITION|A few things worth your time|A finite selection from sources you chose|\b4 stories\b/,
  );
  assert.equal(
    doc.querySelector(".edition-end span").textContent,
    "You’re all caught up.",
  );
});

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
    /You’re all caught up\./,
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
    /You’re all caught up\./,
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

test("source-name-only diagnostics do not add a settings warning box", async (t) => {
  const initial = snapshot();
  initial.warnings = ["Example", "Example:"];
  const h = harness(t, initial);
  await settle();
  h.dom.window.document.querySelector("#settings").click();
  assert.equal(h.dom.window.document.querySelector("#settings-issues").hidden, true);
});

test("preference conflict preserves the draft until settings are reopened", async (t) => {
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
  assert.equal(h.dom.window.document.querySelector("#reload-preferences"), null);
  h.dom.window.document.querySelector("#close-settings").click();
  h.dom.window.document.querySelector("#settings").click();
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

test("refresh activity follows collection and curation without spinning for unresolved ownership", async (t) => {
  const h = harness(t);
  await settle();
  const doc = h.dom.window.document;
  const refresh = doc.querySelector("#refresh");
  assert.equal(refresh.getAttribute("aria-busy"), "false");
  h.deferPrepare();
  refresh.click();
  assert.equal(refresh.getAttribute("aria-busy"), "true");
  await settle();
  doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  doc.querySelector("#stop").click();
  await settle();
  assert.equal(refresh.getAttribute("aria-busy"), "false");
  for (const [state, busy] of [
    ["starting", true],
    ["running", true],
    ["failed", false],
    ["unknown", false],
  ]) {
    const value = snapshot();
    value.run = { state, canStop: true };
    h.update(value);
    doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
    await settle();
    assert.equal(refresh.getAttribute("aria-busy"), String(busy));
    assert.equal(doc.querySelector("#stop").hidden, false);
  }
  h.update(snapshot());
  doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  assert.equal(refresh.getAttribute("aria-busy"), "false");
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
  assert.equal(doc.querySelectorAll(".story-actions button")[1].disabled, false);
  doc.querySelector("#settings").click();
  const row = doc.querySelector("#sources button");
  assert.equal(row.textContent, "Example");
  assert.equal(doc.querySelector("#sources input, #sources select"), null);
  assert.equal(doc.querySelector("#topics"), null);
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

test("story thumbnails are same-origin and failures show a meaningful editorial cover", async (t) => {
  const h = harness(t);
  await settle();
  const picture = h.dom.window.document.querySelector(".lead img");
  assert.equal(picture.getAttribute("src"), "/media/story-1");
  picture.dispatchEvent(new h.dom.window.Event("error"));
  assert.equal(h.dom.window.document.querySelector(".lead img"), null);
  const cover = h.dom.window.document.querySelector(".lead .art");
  assert.match(cover.textContent, /Story 1/);
  assert.ok(cover.classList.contains("editorial-cover"));
  assert.equal(cover.querySelector("img"), null);
});

test("headlines and images link to originals without an extracted reader", async (t) => {
  const h = harness(t);
  await settle();
  const doc = h.dom.window.document;
  for (const link of doc.querySelectorAll(".story-link, .art")) {
    assert.equal(link.href, "https://example.test/article");
    assert.equal(link.target, "_self");
  }
  assert.equal(doc.querySelector("#reader"), null);
  assert.equal(doc.querySelector(".original-link"), null);
  assert.equal(
    h.calls.some((call) => call.url === "/api/article"),
    false,
  );
});

test("feedback icons stay available without topics and retain accessible names", async (t) => {
  const h = harness(t);
  await settle();
  const doc = h.dom.window.document;
  const less = doc.querySelector('.lead button[aria-label="Too much of this"]');
  const dismiss = doc.querySelector('.lead button[aria-label="Not interested"]');
  assert.equal(less.disabled, false);
  assert.equal(less.textContent.trim(), "");
  assert.equal(dismiss.textContent.trim(), "");
  less.click();
  await settle();
  assert.deepEqual(h.calls.find((call) => call.url === "/api/feedback").body, {
    revision: "r1",
    articleId: "story-1",
    action: "less-like",
  });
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

test("settings omit retired topics while retaining legacy Page sources", async (t) => {
  const initial = snapshot();
  initial.preferences.value.sources[0].kind = "page";
  initial.preferences.value.sources[0].topic = "Design";
  initial.preferences.value.topics = { Design: "less" };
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
  assert.equal(doc.querySelector("#topics"), null);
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

test("unchanged status polls leave the hint-observed document stable but real runs update controls", async (t) => {
  const h = harness(t);
  await settle();
  const doc = h.dom.window.document;
  const changes = [];
  const observer = new h.dom.window.MutationObserver((records) =>
    changes.push(...records),
  );
  observer.observe(doc.body, { childList: true, subtree: true, attributes: true });
  t.after(() => observer.disconnect());
  doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  assert.equal(
    changes.length,
    0,
    "an unchanged poll must not invalidate an active host hint session",
  );
  const running = snapshot();
  running.run = { state: "running", canStop: true };
  h.update(running);
  doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  assert.equal(doc.querySelector("#stop").hidden, false);
  assert.equal(doc.querySelector("#stop").disabled, false);
});
