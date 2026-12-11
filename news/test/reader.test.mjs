import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { deflateSync } from "node:zlib";
import { createReader } from "../lib/reader.mjs";
import { createSourceReader } from "../lib/sources.mjs";

const story = {
  id: "known",
  title: "A readable article",
  source: "Example",
  url: "https://example.test/article",
  publishedAt: null,
  excerpt: "An excerpt.",
};
const paragraph =
  "A reader presents the words of a published article in a consistent layout. It keeps paragraphs and headings readable, without navigation, advertising, scripts or forms. The original source remains available to the reader.";
const html = (head = "", body = "") =>
  "<!doctype html><html><head><title>A readable article</title>" +
  head +
  "</head><body><nav>Navigation to remove</nav><main><article><h1>A readable article</h1><p>" +
  paragraph +
  "</p><h2>More details</h2><p>" +
  paragraph +
  "</p>" +
  body +
  "</article></main></body></html>";

function png(width = 120, height = 80) {
  const chunk = (type, data) => {
    const name = Buffer.from(type),
      input = Buffer.concat([name, data]);
    let crc = 0xffffffff;
    for (const byte of input) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const length = Buffer.alloc(4),
      checksum = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([length, input, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc((width * 4 + 1) * height))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
function fixture(t, routes, options = {}) {
  const requests = [];
  const sources = createSourceReader({
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    request: async (url, addresses, requestOptions) => {
      requests.push({ url: url.href, addresses, options: requestOptions });
      const route = typeof routes === "function" ? routes(url) : routes[url.pathname];
      if (!route) throw Error("Missing fixture response");
      const response = Readable.from([route.body]);
      response.statusCode = route.status ?? 200;
      response.headers = {
        "content-type": route.type ?? "text/html; charset=utf-8",
        ...route.headers,
      };
      return response;
    },
    ...options,
  });
  const reader = createReader({ sources });
  t.after(() => reader.close());
  return { reader, requests, sources };
}

test("extracts uniform text blocks and headings without executing publisher code", async (t) => {
  const { reader } = fixture(t, {
    "/article": {
      body: html(
        '<script>throw Error("must never execute")</script>',
        '<form>Sign in</form><iframe src="https://tracker.test"></iframe><p>&lt;img src=x onerror=alert(1)&gt; is quoted text.</p>',
      ),
    },
  });
  const result = await reader.read(story);
  assert.equal(result.available, true);
  assert.ok(
    result.blocks.some(
      (block) => block.type === "heading" && block.text === "More details",
    ),
  );
  assert.ok(result.blocks.some((block) => block.text.includes("<img src=x")));
  assert.ok(!JSON.stringify(result.blocks).includes("Navigation to remove"));
  assert.ok(!JSON.stringify(result.blocks).includes("must never execute"));
  assert.equal(result.url, story.url);
  assert.equal(result.source, story.source);
});

test("shares article retrieval between raster thumbnails and reader requests", async (t) => {
  const body = png();
  const { reader, requests } = fixture(t, {
    "/article": { body: html('<meta property="og:image" content="/photo.png">') },
    "/photo.png": { body, type: "image/png" },
  });
  const [article, first, second] = await Promise.all([
    reader.read(story),
    reader.image(story),
    reader.image(story),
  ]);
  assert.equal(article.available, true);
  assert.deepEqual(first, { body, type: "image/png" });
  assert.deepEqual(second, first);
  assert.equal(requests.filter((item) => item.url === story.url).length, 1);
  assert.equal(requests.filter((item) => item.url.endsWith("/photo.png")).length, 1);
});

test("uses a valid supplied picture without fetching the publisher article", async (t) => {
  const body = png();
  const { reader, requests } = fixture(t, {
    "/photo.png": { body, type: "image/png" },
  });
  assert.deepEqual(
    await reader.image({ ...story, imageUrl: "https://example.test/photo.png" }),
    {
      body,
      type: "image/png",
    },
  );
  assert.equal(
    requests.some((item) => item.url === story.url),
    false,
  );
});

test("keeps an article header image when Readability drops it, resolving against the final URL", async (t) => {
  const body = png(800, 675);
  const { reader } = fixture(t, {
    "/article": { status: 301, headers: { location: "/news/story" }, body: "" },
    "/news/story": {
      body:
        '<html><head><title>A readable article</title></head><body><header><img src="/logo.png"></header><article><div class="et_post_meta_wrapper"><h1>A readable article</h1><img src="photo.png" width="800" height="675"></div><div class="entry-content">' +
        ("<p>" + paragraph + "</p>").repeat(5) +
        "</div></article></body></html>",
    },
    "/news/photo.png": { body, type: "image/png" },
  });
  assert.deepEqual(await reader.image(story), { body, type: "image/png" });
  assert.equal((await reader.read(story)).available, true);
});

test("tries later article pictures when the first publisher candidate is unavailable", async (t) => {
  const body = png();
  const { reader, requests } = fixture(t, {
    "/article": {
      body: html(
        '<meta property="og:image" content="/missing.png">',
        '<img data-src="/photo.png">',
      ),
    },
    "/photo.png": { body, type: "image/png" },
  });
  assert.deepEqual(await reader.image(story), { body, type: "image/png" });
  assert.ok(requests.some((item) => item.url.endsWith("/missing.png")));
  assert.ok(requests.some((item) => item.url.endsWith("/photo.png")));
});

test("article fallback does not use a site header logo as a thumbnail", async (t) => {
  const { reader } = fixture(t, {
    "/article": {
      body: html().replace("<body>", '<body><header><img src="/logo.png"></header>'),
    },
    "/logo.png": { body: png(), type: "image/png" },
  });
  assert.equal(await reader.image(story), null);
});

test("honors declared publisher restrictions and offers a non-readable fallback", async (t) => {
  const { reader } = fixture(t, {
    "/article": {
      body: html(
        '<script type="application/ld+json">{"@type":"NewsArticle","isAccessibleForFree":false}</script>',
      ),
    },
    "/empty": { body: "<html><title>Subscribe</title><body>Sign in</body></html>" },
  });
  const restricted = await reader.read(story);
  assert.equal(restricted.restricted, true);
  assert.deepEqual(restricted.blocks, []);
  assert.equal(restricted.available, false);
  assert.equal(
    (await reader.read({ ...story, url: "https://example.test/empty" })).available,
    false,
  );
});

test("missing images do not affect a readable article", async (t) => {
  const { reader } = fixture(t, { "/article": { body: html() } });
  assert.equal(await reader.image(story), null);
  assert.equal((await reader.read(story)).available, true);
});

test("unsafe image addresses, SVG, oversized bodies and tiny trackers are not served", async (t) => {
  const scenarios = [
    { url: "https://127.0.0.1/image", image: { body: png(), type: "image/png" } },
    {
      url: "/photo",
      image: {
        body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
        type: "image/svg+xml",
      },
    },
    {
      url: "/photo",
      image: { body: Buffer.alloc(2 * 1024 * 1024 + 1), type: "image/png" },
    },
    { url: "/photo", image: { body: png(1, 1), type: "image/png" } },
    { url: "/photo", image: { body: png(), type: "image/jpeg" } },
  ];
  for (const scenario of scenarios) {
    const { reader } = fixture(t, {
      "/article": {
        body: html('<meta property="og:image" content="' + scenario.url + '">'),
      },
      "/photo": scenario.image,
    });
    assert.equal(await reader.image(story), null);
  }
});

test("article and image fetches reject private DNS and redirects", async (t) => {
  const { sources, requests } = fixture(
    t,
    {},
    { lookup: async () => [{ address: "127.0.0.1", family: 4 }] },
  );
  for (const image of [false, true])
    await assert.rejects(sources.read(story.url, { image }));
  assert.equal(requests.length, 0);
  const redirected = fixture(t, {
    "/article": {
      body: "",
      status: 302,
      headers: { location: "https://127.0.0.1/private" },
    },
  });
  await assert.rejects(redirected.sources.read(story.url));
  assert.equal(redirected.requests.length, 1);
});

test("failed loads can be retried and close cancels owned pending retrieval", async (t) => {
  let failed = true;
  const { reader, requests } = fixture(t, () => {
    if (failed) throw Error("Offline");
    return { body: html() };
  });
  await assert.rejects(reader.read(story), { code: "UNAVAILABLE" });
  failed = false;
  assert.equal((await reader.read(story)).available, true);
  assert.equal(requests.length, 2);
  let started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const pending = fixture(
    t,
    {},
    {
      request: async (_url, _addresses, { signal }) => {
        started();
        return new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(Error("Aborted")), {
            once: true,
          }),
        );
      },
    },
  );
  const reading = pending.reader.read(story);
  await ready;
  pending.reader.close();
  await assert.rejects(reading, { code: "UNAVAILABLE" });
  await assert.rejects(pending.reader.read(story), { code: "UNAVAILABLE" });
});

test("bounds article bodies and concurrent retrievals and cancels queued requests", async (t) => {
  const oversized = fixture(t, { "/article": { body: "x".repeat(1024 * 1024 + 1) } });
  await assert.rejects(oversized.reader.read(story), { code: "UNAVAILABLE" });
  let starts = 0,
    ready;
  const started = new Promise((resolve) => {
    ready = resolve;
  });
  const pending = fixture(
    t,
    {},
    {
      request: async (_url, _addresses, { signal }) => {
        starts++;
        if (starts === 3) ready();
        return new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(Error("Aborted")), {
            once: true,
          }),
        );
      },
    },
  );
  const reads = Array.from({ length: 5 }, (_, index) =>
    pending.reader.read({ ...story, url: story.url + "/" + index }),
  );
  const settled = Promise.allSettled(reads);
  await started;
  assert.equal(starts, 3);
  pending.reader.close();
  const results = await settled;
  assert.ok(
    results.every(
      (result) => result.status === "rejected" && result.reason.code === "UNAVAILABLE",
    ),
  );
  assert.equal(starts, 3);
});
