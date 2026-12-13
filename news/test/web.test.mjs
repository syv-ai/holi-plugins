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
    key: "edition-1",
    day: new Date().toISOString().slice(0, 10),
    mode: "source",
    generatedAt: new Date().toISOString(),
    stories,
  },
  run: null,
  editionPending: false,
  agentAvailable: true,
  warnings: [],
  limits: {
    maxSources: 20,
    minEditionSize: 1,
    sourceKinds: ["auto", "feed", "listing"],
  },
  feedbackActions: ["not-interested", "less-like", "reset-dismissed"],
});

function harness(
  t,
  initial = snapshot(),
  { intersection = true, visibility = "visible" } = {},
) {
  const dom = new JSDOM(html, { url: "http://localhost", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  Object.defineProperty(dom.window.document, "visibilityState", {
    configurable: true,
    value: visibility,
  });
  const observers = new Set();
  if (intersection)
    dom.window.IntersectionObserver = class {
      constructor(callback, { threshold = 0 } = {}) {
        this.callback = callback;
        this.thresholds = (Array.isArray(threshold) ? threshold : [threshold]).sort(
          (a, b) => a - b,
        );
        this.targets = new Map();
        observers.add(this);
      }
      observe(target) {
        if (!this.targets.has(target)) this.targets.set(target, null);
      }
      unobserve(target) {
        this.targets.delete(target);
      }
      disconnect() {
        this.targets.clear();
      }
    };
  const calls = [];
  let current = initial;
  let failure = null;
  let finishPrepare = null;
  let deferPrepare = false;
  const visits = new Map();
  const deferred = new Map();
  const respond = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    const op = url.slice("/api/".length);
    if (op === "prepare" && deferPrepare) {
      current = structuredClone(current);
      current.editionPending = true;
      await new Promise((resolve) => {
        finishPrepare = resolve;
      });
    }
    let visitAck;
    if (op === "visit") {
      const { visitId } = JSON.parse(options.body);
      if (!visits.has(visitId))
        visits.set(visitId, {
          visitId,
          previousVisitAt: visits.size ? "2026-01-01T00:00:00Z" : null,
        });
      visitAck = visits.get(visitId);
    }
    if (failure) {
      const result = failure;
      failure = null;
      return { status: 409, json: async () => result };
    }
    if (op === "visit")
      return { status: 200, json: async () => ({ ok: true, value: visitAck }) };
    if (op === "exposure")
      return {
        status: 200,
        json: async () => ({
          ok: true,
          value: { previousVisitAt: null, exposures: [] },
        }),
      };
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
      current.editionPending = false;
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
    const value = structuredClone(current);
    return { status: 200, json: async () => ({ ok: true, value }) };
  };
  const fetch = async (url, options) => {
    const op = url.slice("/api/".length);
    const pending = deferred.get(op)?.shift();
    if (pending && op === "prepare") {
      current = structuredClone(current);
      current.editionPending = true;
    }
    const response = await respond(url, options);
    if (!pending) return response;
    const replacement = await pending.promise;
    return replacement === undefined
      ? response
      : { status: 200, json: async () => ({ ok: true, value: replacement }) };
  };
  const app = mount(dom.window.document, { fetch });
  t.after(() => app.destroy());
  return {
    dom,
    intersect(selector, visible = true, ratio = visible ? 1 : 0) {
      const target = dom.window.document.querySelector(selector);
      for (const observer of observers)
        if (observer.targets.has(target)) {
          const previous = observer.targets.get(target);
          const index = observer.thresholds.filter(
            (threshold) => threshold <= ratio,
          ).length;
          const next = { index, visible };
          observer.targets.set(target, next);
          if (!previous || previous.index !== index || previous.visible !== visible)
            observer.callback([
              { target, isIntersecting: visible, intersectionRatio: ratio },
            ]);
        }
    },
    visibility(value) {
      Object.defineProperty(dom.window.document, "visibilityState", {
        configurable: true,
        value,
      });
      dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
    },
    calls,
    app,
    fail(value) {
      failure = value;
    },
    update(value) {
      current = value;
    },
    deferNext(operation) {
      let release;
      const promise = new Promise((resolve) => {
        release = resolve;
      });
      if (!deferred.has(operation)) deferred.set(operation, []);
      deferred.get(operation).push({ promise });
      return release;
    },
    deferPrepare() {
      deferPrepare = true;
    },
    finishPrepare() {
      finishPrepare?.();
    },
  };
}

test("configured sources offer preparation while waiting for the first automatic edition", async (t) => {
  const initial = snapshot();
  initial.edition = null;
  const h = harness(t, initial);
  await settle();
  const action = h.dom.window.document.querySelector("#edition button");
  assert.ok(action, "the empty edition offers an action");
  assert.equal(action.textContent, "Refresh edition");
  action.click();
  await settle();
  assert.ok(h.calls.some((call) => call.url === "/api/prepare"));
});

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
    "That’s this edition.",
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
    /That’s this edition\./,
  );
  h.app.destroy();
});

test("cached discussion labels render no excerpt while genuine prose remains", async (t) => {
  const excerpts = [
    "Comments",
    " cOmMeNtS… ",
    "",
    "Comments research examines public discussion.",
    "Readers left comments on the research.",
  ];
  const initial = snapshot(
    excerpts.map((excerpt, index) => ({ ...story(index), excerpt })),
  );
  const h = harness(t, initial);
  await settle();
  const cards = [...h.dom.window.document.querySelectorAll(".story")];
  assert.equal(cards.length, excerpts.length);
  assert.deepEqual(
    cards.map((card) => [...card.querySelectorAll("p")].map((p) => p.textContent)),
    [[], [], [], [excerpts[3]], [excerpts[4]]],
  );
  assert.deepEqual(
    initial.edition.stories.map((item) => item.excerpt),
    excerpts,
  );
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
    /That’s this edition\./,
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

test("last updated describes the saved edition age and advances with status polls", async (t) => {
  const now = new Date("2026-12-13T12:00:00Z");
  t.mock.method(Date, "now", () => now.getTime());
  const value = snapshot();
  const h = harness(t, value);
  await settle();
  const updated = h.dom.window.document.querySelector("#last-updated");
  for (const [age, label] of [
    [0, "just now"],
    [45_000, "just now"],
    [300_000, "5 minutes ago"],
    [7_200_000, "2 hours ago"],
    [86_400_000, "yesterday"],
    [259_200_000, "3 days ago"],
    [-60_000, "just now"],
  ]) {
    value.edition.generatedAt = new Date(now.getTime() - age).toISOString();
    h.update(structuredClone(value));
    h.visibility("visible");
    await settle();
    assert.equal(updated.hidden, false);
    assert.equal(updated.textContent, "Last updated " + label);
  }
  now.setTime(now.getTime() + 86_400_000);
  h.visibility("visible");
  await settle();
  assert.equal(updated.textContent, "Last updated yesterday");
  for (const generatedAt of [null, "invalid", undefined]) {
    value.edition.generatedAt = generatedAt;
    h.update(structuredClone(value));
    h.visibility("visible");
    await settle();
    assert.equal(updated.hidden, true);
  }
  value.edition = null;
  h.update(value);
  h.visibility("visible");
  await settle();
  assert.equal(updated.hidden, true);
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
  assert.equal(doc.querySelector("#last-updated").hidden, true);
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
    assert.equal(doc.querySelector("#last-updated").hidden, busy);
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

test("only visible activations visit, retry the same UUID, and refresh uses its acknowledgment", async (t) => {
  const h = harness(t);
  await settle();
  const visits = () => h.calls.filter((call) => call.url === "/api/visit");
  assert.equal(visits().length, 0);
  h.visibility("hidden");
  h.intersect(".page");
  h.intersect(".lead");
  await settle();
  assert.equal(visits().length, 0);
  assert.equal(
    h.calls.some((call) => call.url === "/api/exposure"),
    false,
  );
  h.fail({ ok: false, code: "UNAVAILABLE", message: "lost acknowledgment" });
  h.visibility("visible");
  await settle();
  assert.equal(visits().length, 1);
  const visitId = visits()[0].body.visitId;
  assert.match(visitId, /^[0-9a-f-]{36}$/i);
  h.dom.window.document.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  assert.equal(visits().length, 2);
  assert.equal(visits()[1].body.visitId, visitId);
  h.intersect(".lead");
  h.dom.window.dispatchEvent(new h.dom.window.Event("focus"));
  h.dom.window.document.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  assert.equal(visits().length, 2);
  await h.app.refresh();
  assert.deepEqual(h.calls.find((call) => call.url === "/api/prepare").body, {
    visitId,
  });
  h.intersect(".page", false);
  h.intersect(".page", true);
  await settle();
  assert.equal(visits().length, 3);
  assert.notEqual(visits()[2].body.visitId, visitId);
  h.app.destroy();
  h.intersect(".page", false);
  h.intersect(".page", true);
  await settle();
  assert.equal(visits().length, 3);
});

test("exposures batch only intersecting cards, remain in the visit across editions, and leave the DOM stable", async (t) => {
  const h = harness(t);
  await settle();
  const doc = h.dom.window.document;
  const lead = doc.querySelector(".lead");
  const picture = lead.querySelector("img");
  const exposures = () => h.calls.filter((call) => call.url === "/api/exposure");
  h.intersect(".page");
  await settle();
  assert.equal(exposures().length, 0);
  h.intersect(".lead");
  h.intersect(".supporting .story");
  await settle();
  const visitId = h.calls.find((call) => call.url === "/api/visit").body.visitId;
  assert.deepEqual(exposures()[0].body, {
    visitId,
    editionKey: "edition-1",
    articleIds: ["story-1", "story-2"],
  });
  assert.equal(doc.querySelector(".lead"), lead);
  assert.equal(doc.querySelector(".lead img"), picture);
  const updated = snapshot();
  updated.edition.key = "edition-2";
  updated.edition.generatedAt = "2026-01-02T00:00:00Z";
  updated.collection = { at: "2026-01-02T00:00:00Z" };
  h.update(updated);
  h.fail({ ok: false, code: "CONFLICT", message: "stale edition" });
  h.intersect(".rest .story");
  await settle();
  doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  assert.equal(doc.querySelector(".lead"), lead);
  assert.equal(doc.querySelector(".lead img"), picture);
  const latest = exposures().at(-1).body;
  assert.equal(latest.visitId, visitId);
  assert.equal(latest.editionKey, "edition-2");
  assert.deepEqual(
    new Set(latest.articleIds),
    new Set(["story-1", "story-2", "story-4"]),
  );
  assert.equal(h.calls.filter((call) => call.url === "/api/visit").length, 1);
  h.visibility("hidden");
  const count = exposures().length;
  h.intersect(".supporting .story:nth-child(2)");
  await settle();
  assert.equal(exposures().length, count);
});

test("refresh does not curate with an unacknowledged visible visit", async (t) => {
  const h = harness(t);
  await settle();
  h.fail({ ok: false, code: "UNAVAILABLE", message: "acknowledgment lost" });
  h.intersect(".page");
  await settle();
  h.fail({ ok: false, code: "UNAVAILABLE", message: "still offline" });
  await h.app.refresh();
  assert.equal(
    h.calls.some((call) => call.url === "/api/prepare"),
    false,
  );
  await h.app.refresh();
  const visits = h.calls.filter((call) => call.url === "/api/visit");
  assert.equal(visits.length, 3);
  assert.equal(new Set(visits.map((call) => call.body.visitId)).size, 1);
  assert.deepEqual(
    h.calls.find((call) => call.url === "/api/prepare").body,
    visits[0].body,
  );
});

test("without intersection support hidden documents do not visit or expose entire editions", async (t) => {
  const h = harness(t, snapshot(), { intersection: false, visibility: "hidden" });
  await settle();
  assert.equal(
    h.calls.some((call) => call.url === "/api/visit"),
    false,
  );
  h.visibility("visible");
  await settle();
  assert.equal(h.calls.filter((call) => call.url === "/api/visit").length, 1);
  h.dom.window.document.dispatchEvent(new h.dom.window.Event("scroll"));
  h.dom.window.document.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  assert.equal(h.calls.filter((call) => call.url === "/api/visit").length, 1);
  assert.equal(
    h.calls.some((call) => call.url === "/api/exposure"),
    false,
  );
});

test("edge-only intersections become visits and exposures when positive visibility crosses into view", async (t) => {
  const h = harness(t);
  await settle();
  const visits = () => h.calls.filter((call) => call.url === "/api/visit");
  const exposures = () => h.calls.filter((call) => call.url === "/api/exposure");
  h.intersect(".page", true, 0);
  h.intersect(".lead", true, 0);
  await settle();
  assert.equal(visits().length, 0);
  assert.equal(exposures().length, 0);
  h.intersect(".page", true, 0.5);
  await settle();
  assert.equal(visits().length, 1);
  assert.equal(exposures().length, 0);
  h.intersect(".lead", true, 0.5);
  await settle();
  assert.deepEqual(
    exposures().map((call) => call.body.articleIds),
    [["story-1"]],
  );
  h.intersect(".page", true, 0.75);
  h.intersect(".lead", true, 0.75);
  await settle();
  assert.equal(visits().length, 1);
  assert.equal(exposures().length, 1);
});

test("refresh hides existing and provisional stories until the final edition is ready", async (t) => {
  const h = harness(t);
  await settle();
  const doc = h.dom.window.document;
  h.intersect(".page");
  await settle();
  h.deferPrepare();
  doc.querySelector("#refresh").click();
  assert.equal(doc.querySelector("#edition").getAttribute("aria-busy"), "true");
  assert.equal(doc.querySelector(".story-link"), null);
  await settle();
  const pending = snapshot([story("provisional", "Preliminary headline")]);
  pending.editionPending = true;
  pending.run = { state: "running", canStop: true };
  h.update(pending);
  h.finishPrepare();
  await settle();
  const placeholder = doc.querySelector("#edition .edition");
  assert.ok(placeholder);
  assert.equal(doc.querySelector("#edition img, #edition a, #edition button"), null);
  h.dom.window.document.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  assert.equal(doc.querySelector("#edition .edition"), placeholder);
  assert.doesNotMatch(
    doc.querySelector("#edition").textContent,
    /Preliminary headline/,
  );
  assert.equal(h.calls.filter((call) => call.url === "/api/exposure").length, 0);
  const ready = snapshot([story("final", "Final editorial headline")]);
  ready.edition.mode = "agent";
  ready.editionPending = false;
  h.update(ready);
  h.dom.window.document.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  assert.deepEqual(
    [...doc.querySelectorAll(".story-link")].map((link) => link.textContent),
    ["Final editorial headline"],
  );
  assert.equal(doc.querySelector("#edition").getAttribute("aria-busy"), "false");
});

test("reopened pending curation unblocks on terminal outcomes and disconnection", async (t) => {
  for (const outcome of ["ready", "stopped", "failed", "unknown", "disconnected"]) {
    const pending = snapshot();
    pending.editionPending = true;
    pending.run = { state: "running", canStop: true };
    const h = harness(t, pending);
    await settle();
    const doc = h.dom.window.document;
    assert.equal(doc.querySelector(".story-link"), null);
    if (outcome === "disconnected") h.fail({ ok: false, code: "UNAVAILABLE" });
    else {
      const final = snapshot();
      final.editionPending = false;
      if (["failed", "unknown"].includes(outcome))
        final.run = { state: outcome, canStop: true, error: "Retry Stop" };
      h.update(final);
    }
    h.dom.window.document.dispatchEvent(new h.dom.window.Event("visibilitychange"));
    await settle();
    assert.ok(doc.querySelector(".story-link"));
    assert.equal(doc.querySelector("#edition").getAttribute("aria-busy"), "false");
  }
});

test("source-only refresh and failed requests release the immediate placeholder", async (t) => {
  const h = harness(t);
  await settle();
  const doc = h.dom.window.document;
  const ready = snapshot([story("source", "Source-only final headline")]);
  h.update(ready);
  const refresh = h.app.refresh();
  assert.equal(doc.querySelector(".story-link"), null);
  await refresh;
  assert.equal(
    doc.querySelector(".story-link").textContent,
    "Source-only final headline",
  );
  h.fail({ ok: false, code: "UNAVAILABLE", message: "Collection unavailable" });
  await h.app.refresh();
  assert.equal(
    doc.querySelector(".story-link").textContent,
    "Source-only final headline",
  );
  assert.equal(doc.querySelector("#edition").getAttribute("aria-busy"), "false");
  assert.ok(doc.querySelector("#notices .error"));
});

test("Stop releases a pending gallery even when cancellation fails", async (t) => {
  for (const fail of [false, true]) {
    const pending = snapshot();
    pending.editionPending = true;
    pending.run = { state: "running", canStop: true };
    const h = harness(t, pending);
    await settle();
    if (fail) h.fail({ ok: false, code: "BUSY", message: "Retry Stop" });
    await h.app.stop();
    const doc = h.dom.window.document;
    assert.ok(doc.querySelector(".story-link"));
    assert.equal(doc.querySelector("#edition").getAttribute("aria-busy"), "false");
    if (fail) assert.equal(doc.querySelector("#stop").disabled, false);
  }
});

test("immediate Stop cannot launch preparation after the visit acknowledgment", async (t) => {
  const h = harness(t);
  await settle();
  h.intersect(".page");
  await settle();
  const refreshing = h.app.refresh();
  await h.app.stop();
  await refreshing;
  assert.equal(
    h.calls.some((call) => call.url === "/api/prepare"),
    false,
  );
  assert.ok(h.dom.window.document.querySelector(".story-link"));
});

test("settings conflict during curation preserves the pending gallery and draft", async (t) => {
  const pending = snapshot([story("fallback", "Interim fallback")]);
  pending.editionPending = true;
  pending.run = { state: "running", canStop: true };
  const h = harness(t, pending);
  await settle();
  const doc = h.dom.window.document;
  const placeholder = doc.querySelector(".edition-placeholder");
  doc.querySelector("#settings").click();
  doc.querySelector("#edition-size").value = "35";
  const updated = structuredClone(pending);
  updated.preferences.revision = "r2";
  h.update(updated);
  const releaseStatus = h.deferNext("status");
  doc
    .querySelector("#preferences-form")
    .dispatchEvent(
      new h.dom.window.Event("submit", { bubbles: true, cancelable: true }),
    );
  await settle();
  assert.equal(doc.querySelector("#draft-error").hidden, false);
  assert.equal(doc.querySelector("#edition-size").value, "35");
  assert.equal(doc.querySelector(".story-link"), null);
  assert.equal(doc.querySelector(".edition-placeholder"), placeholder);
  assert.equal(
    h.calls.some((call) => call.url === "/api/exposure"),
    false,
  );
  releaseStatus();
  await settle();
  assert.equal(doc.querySelector(".edition-placeholder"), placeholder);
  doc.querySelector("#close-settings").click();
  doc.querySelector("#settings").click();
  doc.querySelector("#edition-size").value = "35";
  doc
    .querySelector("#preferences-form")
    .dispatchEvent(
      new h.dom.window.Event("submit", { bubbles: true, cancelable: true }),
    );
  await settle();
  assert.equal(doc.querySelector("#settings-dialog").open, false);
  assert.equal(doc.querySelector(".edition-placeholder"), placeholder);
  doc.querySelector("#settings").click();
  assert.equal(doc.querySelector("#edition-size").value, "35");
});

test("Stop releases preparation waiting for a visit and prevents a late launch", async (t) => {
  const h = harness(t);
  await settle();
  const releaseVisit = h.deferNext("visit");
  h.intersect(".page");
  await settle();
  const doc = h.dom.window.document;
  doc.querySelector("#refresh").click();
  assert.equal(doc.querySelector(".story-link"), null);
  assert.equal(doc.querySelector("#stop").disabled, false);
  doc.querySelector("#stop").click();
  await settle();
  assert.ok(doc.querySelector(".story-link"));
  assert.equal(doc.querySelector("#refresh").disabled, false);
  releaseVisit();
  await settle();
  assert.equal(
    h.calls.some((call) => call.url === "/api/prepare"),
    false,
  );
  assert.equal(h.calls.filter((call) => call.url === "/api/stop").length, 1);
});

test("status disconnection releases local preparation and invalidates its delayed visit", async (t) => {
  const h = harness(t);
  await settle();
  const releaseVisit = h.deferNext("visit");
  h.intersect(".page");
  await settle();
  const refreshing = h.app.refresh();
  h.fail({ ok: false, code: "UNAVAILABLE", message: "offline" });
  h.dom.window.document.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  const doc = h.dom.window.document;
  assert.ok(doc.querySelector(".story-link"));
  assert.equal(doc.querySelector("#refresh").disabled, false);
  releaseVisit();
  await refreshing;
  assert.equal(
    h.calls.some((call) => call.url === "/api/prepare"),
    false,
  );
});

test("an old status response cannot unmask a newly prepared curation", async (t) => {
  const h = harness(t);
  await settle();
  const doc = h.dom.window.document;
  const releaseStatus = h.deferNext("status");
  doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  const pending = snapshot([story("fallback", "Interim fallback")]);
  pending.editionPending = true;
  pending.run = { state: "running", canStop: true };
  h.update(pending);
  await h.app.refresh();
  const placeholder = doc.querySelector(".edition-placeholder");
  releaseStatus();
  await settle();
  assert.equal(doc.querySelector(".story-link"), null);
  assert.equal(doc.querySelector(".edition-placeholder"), placeholder);
});

test("a delayed prepare response cannot restore loading after Stop", async (t) => {
  const h = harness(t);
  await settle();
  const releasePrepare = h.deferNext("prepare");
  const refreshing = h.app.refresh();
  await settle();
  await h.app.stop();
  const doc = h.dom.window.document;
  assert.ok(doc.querySelector(".story-link"));
  releasePrepare();
  await refreshing;
  assert.ok(doc.querySelector(".story-link"));
  assert.equal(doc.querySelector("#edition").getAttribute("aria-busy"), "false");
  assert.equal(doc.querySelector("#stop").hidden, true);
});

test("an obsolete refresh finally cannot release a newer refresh placeholder", async (t) => {
  const h = harness(t);
  await settle();
  const releaseOld = h.deferNext("prepare");
  const oldRefresh = h.app.refresh();
  await settle();
  await h.app.stop();
  const releaseNew = h.deferNext("prepare");
  const newRefresh = h.app.refresh();
  await settle();
  releaseOld();
  await oldRefresh;
  const doc = h.dom.window.document;
  assert.equal(doc.querySelector("#refresh").disabled, true);
  assert.equal(doc.querySelector(".story-link"), null);
  assert.equal(doc.querySelector("#stop").disabled, false);
  releaseNew(snapshot([story("new", "Fresh final edition")]));
  await newRefresh;
  assert.equal(doc.querySelector(".story-link").textContent, "Fresh final edition");
  assert.equal(doc.querySelector("#refresh").disabled, false);
});

test("out-of-order polls and pre-mutation responses cannot replace newer snapshots", async (t) => {
  const h = harness(t);
  await settle();
  const doc = h.dom.window.document;
  const releaseStatus = h.deferNext("status");
  doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  doc.querySelector('.lead button[aria-label="Not interested"]').click();
  await settle();
  assert.equal(doc.querySelector(".story-link").textContent, "Story 2");
  releaseStatus();
  await settle();
  assert.equal(doc.querySelector(".story-link").textContent, "Story 2");
  const releaseOlder = h.deferNext("status");
  doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  h.update(snapshot([story("latest", "Latest edition")]));
  doc.dispatchEvent(new h.dom.window.Event("visibilitychange"));
  await settle();
  releaseOlder();
  await settle();
  assert.equal(doc.querySelector(".story-link").textContent, "Latest edition");
});
