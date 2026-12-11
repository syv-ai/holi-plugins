import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { createSourceEditor } from "../web/source-setup.js";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const settle = () => new Promise((resolve) => setImmediate(resolve));
function mount(t, request) {
  const dom = new JSDOM(html, { url: "http://localhost:43127" });
  dom.window.HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  dom.window.HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
  const editor = createSourceEditor(dom.window.document, { request });
  t.after(() => {
    editor.destroy();
    dom.window.close();
  });
  return { editor, doc: dom.window.document };
}
function result(body) {
  return {
    sourceSetup: {
      id: body.id,
      status: "ready",
      source: {
        ...body.source,
        kind: "feed",
        url: "https://example.test/feed",
        label: "Example",
      },
      total: 1,
      items: [
        {
          title: 'A release <img src=x onerror="alert(1)">',
          url: "https://example.test/release",
          excerpt: "Release details",
        },
      ],
    },
  };
}

test("new source setup asks only for a prompt with URL under collapsed parameters", (t) => {
  const h = mount(t, async () =>
    assert.fail("Opening setup must not launch detection"),
  );
  h.editor.open(null, () => {});
  const parameters = h.doc.querySelector("#source-parameters");
  assert.equal(parameters.open, false);
  assert.equal(h.doc.querySelector("#source-url").closest("details"), parameters);
  assert.equal(h.doc.querySelector("#source-topic"), null);
  assert.equal(h.doc.querySelector('#source-kind option[value="page"]'), null);
  assert.equal(h.doc.activeElement, h.doc.querySelector("#source-prompt"));
});

test("Enter detects a source while Shift+Enter and composing text do not submit", async (t) => {
  const requests = [];
  const h = mount(t, async (_operation, body) => {
    requests.push(body);
    return result(body);
  });
  h.editor.open(null, () => {});
  const prompt = h.doc.querySelector("#source-prompt");
  prompt.value = "New Danish models from Hugging Face Hub";
  for (const options of [{ shiftKey: true }, { isComposing: true }]) {
    const event = new h.doc.defaultView.KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      ...options,
    });
    prompt.dispatchEvent(event);
    assert.equal(event.defaultPrevented, false);
  }
  assert.equal(requests.length, 0);
  const enter = new h.doc.defaultView.KeyboardEvent("keydown", {
    key: "Enter",
    bubbles: true,
    cancelable: true,
  });
  prompt.dispatchEvent(enter);
  await settle();
  assert.equal(enter.defaultPrevented, true);
  assert.equal(requests[0].source.prompt, "New Danish models from Hugging Face Hub");
  assert.equal(requests[0].source.url, "");
  assert.equal(h.doc.querySelector("#source-use").disabled, false);
});

test("editing a source discards retired topic metadata", async (t) => {
  const saved = [];
  const h = mount(t, async (_operation, body) => result(body).sourceSetup);
  h.editor.open(
    {
      id: "7137eac5-d99c-4c80-a207-32e56ca42cb5",
      url: "https://example.test/feed",
      kind: "feed",
      label: "Example",
      topic: "Design",
    },
    (source) => saved.push(source),
  );
  await settle();
  assert.equal(h.doc.querySelector("#source-topic"), null);
  h.doc.querySelector("#source-use").click();
  await settle();
  assert.equal(Object.hasOwn(saved[0], "topic"), false);
});

test("reconfiguring a legacy Page source detects a supported type before it can be used", async (t) => {
  const saved = [];
  const h = mount(t, async (_operation, body) => result(body));
  h.editor.open(
    {
      id: "7137eac5-d99c-4c80-a207-32e56ca42cb5",
      url: "https://example.test/old-page",
      kind: "page",
      label: "Existing source",
      topic: "Design",
    },
    (source) => saved.push(source),
  );
  await settle();
  assert.equal(saved.length, 0);
  assert.equal(h.doc.querySelector("#source-kind").value, "feed");
  h.doc.querySelector("#source-use").click();
  await settle();
  assert.equal(saved[0].kind, "feed");
  assert.equal(Object.hasOwn(saved[0], "topic"), false);
});

test("removing a source requires its active detection to stop successfully", async (t) => {
  let removed = 0,
    allowStop = false;
  const h = mount(t, async (operation, body) => {
    if (operation === "source-stop") {
      if (!allowStop) throw Error("Stop unconfirmed");
      return {};
    }
    if (operation === "source-detect")
      return { sourceSetup: { ...result(body).sourceSetup, status: "running" } };
    return result(body).sourceSetup;
  });
  h.editor.open(
    {
      id: "7137eac5-d99c-4c80-a207-32e56ca42cb5",
      url: "https://example.test/feed",
      kind: "feed",
      label: "Example",
      topic: "",
    },
    () => {},
    () => removed++,
  );
  await settle();
  h.doc.querySelector("#source-detect").click();
  await settle();
  h.doc.querySelector("#source-remove").click();
  await settle();
  assert.equal(removed, 0);
  assert.equal(h.doc.querySelector("#source-dialog").open, true);
  allowStop = true;
  h.doc.querySelector("#source-remove").click();
  await settle();
  assert.equal(removed, 1);
  assert.equal(h.doc.querySelector("#source-dialog").open, false);
});

test("oversized URL detection explains the download limit and can be retried", async (t) => {
  let oversized = true;
  const h = mount(t, async (_operation, body) => {
    if (oversized) {
      oversized = false;
      throw Object.assign(new Error("/Users/private token=secret"), {
        code: "TOO_LARGE",
      });
    }
    return result(body);
  });
  h.editor.open(null, () => {});
  h.doc.querySelector("#source-url").value = "https://example.test/models";
  h.doc.querySelector("#source-detect").click();
  await settle();
  assert.match(h.doc.querySelector("#source-status").textContent, /download limits/i);
  assert.doesNotMatch(
    h.doc.querySelector("#source-status").textContent,
    /private|secret/,
  );
  assert.equal(h.doc.querySelector("#source-detect").disabled, false);
  assert.equal(h.doc.querySelector("#source-use").disabled, true);
  h.doc.querySelector("#source-retry").click();
  await settle();
  assert.equal(h.doc.querySelector("#source-use").disabled, false);
});

test("URL-first setup fills detected parameters and previews inert real item data before use", async (t) => {
  const saved = [];
  const h = mount(t, async (operation, body) => {
    assert.equal(operation, "source-detect");
    assert.equal(body.source.url, "https://example.test/blog");
    assert.equal(body.source.prompt, "Follow new releases");
    return result(body);
  });
  h.editor.open(null, (value) => saved.push(value));
  h.doc.querySelector("#source-url").value = "https://example.test/blog";
  h.doc.querySelector("#source-prompt").value = "Follow new releases";
  h.doc.querySelector("#source-detect").click();
  await settle();
  assert.equal(h.doc.querySelector("#source-kind").value, "feed");
  assert.equal(h.doc.querySelector("#source-url").value, "https://example.test/feed");
  assert.equal(h.doc.querySelector("#source-use").disabled, false);
  assert.match(
    h.doc.querySelector("#source-preview-items").textContent,
    /A release <img/,
  );
  assert.equal(h.doc.querySelector("#source-preview-items img"), null);
  h.doc.querySelector("#source-form").dispatchEvent(
    new h.doc.defaultView.Event("submit", {
      bubbles: true,
      cancelable: true,
    }),
  );
  await settle();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].url, "https://example.test/feed");
});

test("a source description alone can produce an editable real-item preview before use", async (t) => {
  const saved = [];
  const h = mount(t, async (operation, body) => {
    assert.equal(operation, "source-detect");
    assert.equal(body.source.url, "");
    assert.equal(body.source.prompt, "News from Example Radio");
    return result(body);
  });
  h.editor.open(null, (value) => saved.push(value));
  h.doc.querySelector("#source-prompt").value = "News from Example Radio";
  h.doc.querySelector("#source-detect").click();
  await settle();
  assert.equal(h.doc.querySelector("#source-url").value, "https://example.test/feed");
  assert.equal(h.doc.querySelector("#source-use").disabled, false);
  assert.equal(saved.length, 0);
  h.doc.querySelector("#source-form").dispatchEvent(
    new h.doc.defaultView.Event("submit", {
      bubbles: true,
      cancelable: true,
    }),
  );
  await settle();
  assert.equal(saved[0].url, "https://example.test/feed");
});

test("cancel targets the setup request and a late detection response cannot reopen the modal", async (t) => {
  let release, detection;
  const stops = [];
  const h = mount(t, (operation, body) => {
    if (operation === "source-detect") {
      detection = body;
      return new Promise((resolve) => {
        release = resolve;
      });
    }
    if (operation === "source-stop") {
      stops.push(body.id);
      return Promise.resolve({ run: null });
    }
    throw Error("Unexpected request");
  });
  h.editor.open(null, () => assert.fail("Cancelled setup must not be used"));
  h.doc.querySelector("#source-url").value = "https://example.test/blog";
  h.doc.querySelector("#source-detect").click();
  h.doc.querySelector("#source-close").click();
  await settle();
  assert.deepEqual(stops, [detection.id]);
  assert.equal(h.doc.querySelector("#source-dialog").open, false);
  release(result(detection));
  await settle();
  assert.equal(h.doc.querySelector("#source-dialog").open, false);
});
