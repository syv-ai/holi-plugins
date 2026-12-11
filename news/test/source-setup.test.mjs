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
