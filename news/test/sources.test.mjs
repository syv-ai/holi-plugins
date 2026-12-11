import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createSourceReader } from "../lib/sources.mjs";

const source = {
  id: "one",
  url: "https://news.example/blog",
  kind: "feed",
  label: "News",
  topic: "world",
};
const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
function response(body, type = "application/rss+xml") {
  return Object.assign(Readable.from([Buffer.from(body)]), {
    statusCode: 200,
    headers: { "content-type": type },
  });
}
function readerFor(handler, options = {}) {
  return createSourceReader({
    lookup: publicDns,
    request: async (url, addresses, context) => handler(url, addresses, context),
    ...options,
  });
}

test("collects RSS and Atom articles with safe stable links and null missing dates", async () => {
  const feed = `<?xml version="1.0"?><rss><channel><item><title>A &amp; B</title><link>https://news.example/a#part</link><description><![CDATA[<p>Useful <b>story</b></p>]]></description></item></channel></rss>`;
  const rss = await readerFor(() => response(feed)).collect([source]);
  assert.equal(rss.articles[0].title, "A & B");
  assert.equal(rss.articles[0].url, "https://news.example/a");
  assert.equal(rss.articles[0].publishedAt, null);
  assert.match(rss.articles[0].excerpt, /Useful story/);
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Atom</title><link href="/atom"/><updated>2024-01-02T03:04:05Z</updated><content>Text</content></entry></feed>`;
  const result = await readerFor(() => response(atom, "application/atom+xml")).collect([
    source,
  ]);
  assert.equal(result.articles[0].url, "https://news.example/atom");
  assert.equal(result.articles[0].publishedAt, "2024-01-02T03:04:05.000Z");
});

test("feed excerpts skip empty fields and standalone discussion labels without inventing text", async () => {
  const cases = [
    {
      fields:
        '<description><![CDATA[<a href="/discussion">Comments</a>]]></description><content><![CDATA[<p><b>Real article content.</b></p>]]></content>',
      expected: "Real article content.",
    },
    {
      fields:
        "<content:encoded> </content:encoded><description>Genuine description.</description>",
      expected: "Genuine description.",
    },
    {
      fields:
        "<description> cOmMeNtS… </description><summary>Comments!</summary><content> </content>",
      expected: "",
    },
    { fields: "", expected: "" },
    {
      fields:
        "<description>Comments research examines public discussion.</description><content>Lower priority content.</content>",
      expected: "Comments research examines public discussion.",
    },
    {
      fields: "<summary>Readers left comments on the research.</summary>",
      expected: "Readers left comments on the research.",
    },
  ];
  const feed = `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">${cases
    .map(
      ({ fields }, index) =>
        `<entry><title>Story ${index}</title><link href="/story-${index}"/>${fields}</entry>`,
    )
    .join("")}</feed>`;
  const result = await readerFor(() => response(feed, "application/atom+xml")).collect([
    source,
  ]);
  assert.deepEqual(
    result.articles.map((item) => item.excerpt),
    cases.map(({ expected }) => expected),
  );
});

test("auto discovers one feed from HTML and page collection excludes navigation and scripts", async () => {
  const requests = [];
  const reader = readerFor((url) => {
    requests.push(url.href);
    if (url.pathname === "/blog")
      return response(
        '<html><head><link rel="alternate" type="application/rss+xml" href="/feed"></head></html>',
        "text/html",
      );
    return response(
      "<rss><item><title>Discovered</title><link>https://news.example/story</link></item></rss>",
    );
  });
  const found = await reader.collect([{ ...source, kind: "auto" }]);
  assert.equal(found.articles[0].title, "Discovered");
  assert.deepEqual(requests, [
    "https://news.example/blog",
    "https://news.example/feed",
  ]);
  const page = await readerFor(() =>
    response(
      "<html><head><title>Page title</title></head><body><nav>Navigation</nav><script>secret()</script><p>Plain story</p></body></html>",
      "text/html",
    ),
  ).collect([{ ...source, kind: "page" }]);
  assert.match(page.articles[0].excerpt, /Plain story/);
  assert.doesNotMatch(page.articles[0].excerpt, /Navigation|secret/);
  assert.equal(page.articles[0].publishedAt, null);
});

test("rejects unsafe URLs and mixed private DNS, and revalidates redirects", async () => {
  const unsafe = await readerFor(() => assert.fail("must not fetch")).collect([
    { ...source, url: "https://user:pass@news.example/path" },
  ]);
  assert.equal(unsafe.articles.length, 0);
  const mixed = await createSourceReader({
    lookup: async () => [{ address: "93.184.216.34" }, { address: "127.0.0.1" }],
    request: () => assert.fail("must not fetch"),
  }).collect([source]);
  assert.equal(mixed.articles.length, 0);
  const redirect = await readerFor((url) =>
    Object.assign(Readable.from([]), {
      statusCode: 302,
      headers: { location: "http://127.0.0.1/private" },
    }),
  ).collect([source]);
  assert.equal(redirect.articles.length, 0);
});

test("enforces response and candidate limits while retaining partial source failures", async () => {
  const reader = readerFor((url) => {
    if (url.pathname === "/bad") throw new Error("offline");
    return response(
      "<rss><item><title>One</title><link>/story</link></item><item><title>Duplicate</title><link>/story#part</link></item></rss>",
    );
  });
  const result = await reader.collect([
    { ...source, url: "https://news.example/bad" },
    source,
  ]);
  assert.equal(result.articles.length, 1);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /News/);
  const large = await readerFor(() => response("x".repeat(1024 * 1024 + 1))).collect([
    source,
  ]);
  assert.equal(large.articles.length, 0);
  assert.equal(large.warnings.length, 1);
});

test("accepts ten MiB source HTML during preview and collection", async () => {
  const prefix = "<title>Large source</title><script>";
  const suffix = "</script><main><p>Real source text.</p></main>";
  const body =
    prefix + "x".repeat(10 * 1024 * 1024 - prefix.length - suffix.length) + suffix;
  const reader = readerFor(() => response(body, "text/html"));
  const configured = { ...source, kind: "page" };
  const preview = await reader.inspect(configured);
  assert.deepEqual(
    preview.items.map((item) => item.title),
    ["Large source"],
  );
  const collected = await reader.collect([configured]);
  assert.deepEqual(
    collected.articles.map((item) => item.title),
    ["Large source"],
  );
  assert.deepEqual(collected.warnings, []);
});

test("a configured page contributes exactly its own story, never navigation URLs", async () => {
  const result = await readerFor(() =>
    response(
      '<title>A real page</title><nav><a href="/about">About</a></nav><main>Page content <a href="https://other.example/">Reference</a></main>',
      "text/html",
    ),
  ).collect([{ ...source, kind: "page" }]);
  assert.equal(result.articles.length, 1);
  assert.equal(result.articles[0].url, source.url);
  assert.equal(result.articles[0].title, "A real page");
  assert.match(result.articles[0].excerpt, /Page content/);
});

test("CDATA content and Atom alternate HTML links survive feed parsing", async () => {
  const result = await readerFor(() =>
    response(
      '<feed><entry><title><![CDATA[Real title]]></title><link rel="self" href="/api/item"/><link rel="alternate" type="application/json" href="/item.json"/><link rel="alternate" type="text/html" href="/story"/><content><![CDATA[<p>Real <b>content</b></p>]]></content></entry></feed>',
      "application/atom+xml",
    ),
  ).collect([source]);
  assert.equal(result.articles[0].title, "Real title");
  assert.equal(result.articles[0].url, "https://news.example/story");
  assert.equal(result.articles[0].excerpt, "Real content");
});

test("rejects DTDs, entity declarations, unsupported charsets and compressed responses", async () => {
  for (const [body, headers] of [
    ['<!DOCTYPE rss [<!ENTITY x "Unsafe">]><rss/>', {}],
    ['<!ENTITY x "Unsafe"><rss/>', {}],
    ['<?xml version="1.0" encoding="ISO-8859-1"?><rss/>', {}],
    ["<rss/>", { "content-type": "application/rss+xml; charset=iso-8859-1" }],
    ["<rss/>", { "content-encoding": "gzip" }],
  ]) {
    const result = await readerFor(() => {
      const stream = response(body);
      Object.assign(stream.headers, headers);
      return stream;
    }).collect([source]);
    assert.deepEqual(result.articles, []);
    assert.equal(result.warnings.length, 1);
  }
});

test("normalizes IPv6 DNS names and conservatively rejects mapped public IPv4", async () => {
  let hostname;
  const result = await readerFor(
    () => response("<rss><item><title>IPv6</title><link>/story</link></item></rss>"),
    {
      lookup: async (host) => {
        hostname = host;
        return [{ address: "2606:4700:4700::1111", family: 6 }];
      },
    },
  ).collect([{ ...source, url: "https://[2606:4700:4700::1111]/" }]);
  assert.equal(hostname, "2606:4700:4700::1111");
  assert.equal(result.articles.length, 1);
  const mapped = await readerFor(() => assert.fail("must not fetch")).collect([
    { ...source, url: "https://[::ffff:93.184.216.34]/" },
  ]);
  assert.equal(mapped.articles.length, 0);
});

test("destroys redirect responses and revalidates every resolved address before pinning", async () => {
  const resolved = [];
  const redirect = Object.assign(new Readable({ read() {} }), {
    statusCode: 302,
    headers: { location: "https://other.example/feed" },
  });
  const result = await readerFor(
    (url, addresses) => {
      assert.equal(url.hostname, "news.example");
      assert.deepEqual(addresses, [{ address: "93.184.216.34", family: 4 }]);
      return redirect;
    },
    {
      lookup: async (host) => {
        resolved.push(host);
        return host === "news.example"
          ? publicDns()
          : [
              { address: "93.184.216.34", family: 4 },
              { address: "10.0.0.1", family: 4 },
            ];
      },
    },
  ).collect([source]);
  assert.deepEqual(resolved, ["news.example", "other.example"]);
  assert.equal(redirect.destroyed, true);
  assert.equal(result.articles.length, 0);
});

test("cancellation during DNS cannot initiate a late request", async () => {
  const controller = new AbortController();
  let release;
  const pendingDns = new Promise((resolve) => {
    release = resolve;
  });
  const collecting = readerFor(() => assert.fail("request after cancellation"), {
    lookup: () => pendingDns,
  }).collect([source], { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const result = await collecting;
  release(await publicDns());
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(result.articles, []);
});

test("cancellation destroys late owned responses and stalled response bodies", async () => {
  for (const late of [false, true]) {
    const controller = new AbortController();
    const stream = Object.assign(new Readable({ read() {} }), {
      statusCode: 200,
      headers: { "content-type": "application/rss+xml" },
    });
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    let ownedSignal;
    const collecting = readerFor((_url, _addresses, context) => {
      ownedSignal = context.signal;
      return late ? pending : stream;
    }).collect([source], { signal: controller.signal });
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    const result = await collecting;
    if (late) release(stream);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ownedSignal.aborted, true);
    assert.equal(stream.destroyed, true);
    assert.deepEqual(result.articles, []);
  }
});

test("caps configured sources, concurrent requests, and feed candidates", async () => {
  let active = 0,
    peak = 0,
    requested = 0;
  const reader = readerFor(async () => {
    requested++;
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return response(
      "<rss>" +
        Array.from(
          { length: 130 },
          (_, i) => `<item><title>Story ${i}</title><link>/story-${i}</link></item>`,
        ).join("") +
        "</rss>",
    );
  });
  const configured = Array.from({ length: 30 }, (_, index) => ({
    ...source,
    id: `source-${index}`,
    label: `Source ${index}`,
  }));
  const result = await reader.collect(configured);
  assert.equal(requested, 20);
  assert.ok(peak <= 3);
  assert.equal(result.articles.length, 2400);
  for (const owner of configured.slice(0, 20))
    assert.equal(
      result.articles.filter((article) => article.sourceId === owner.id).length,
      120,
    );
  assert.deepEqual(
    result.articles
      .filter((_, index) => index % 120 === 0)
      .map((article) => article.sourceId),
    configured.slice(0, 20).map((owner) => owner.id),
  );
});

test("reads at most twenty configured sources even when feeds have no candidates", async () => {
  let requested = 0;
  const result = await readerFor(() => {
    requested++;
    return response("<rss/>");
  }).collect(Array.from({ length: 25 }, () => source));
  assert.equal(requested, 20);
  assert.deepEqual(result.articles, []);
});

test("stops collecting when the shared response byte budget is exhausted", async () => {
  let requested = 0;
  const page = "<title>Page</title>" + " ".repeat(5 * 1024 * 1024 - 19);
  const result = await readerFor(() => {
    requested++;
    return response(page, "text/html");
  }).collect(
    Array.from({ length: 20 }, (_, i) => ({
      ...source,
      url: `https://news.example/page-${i}`,
      kind: "page",
    })),
  );
  assert.ok(requested <= 6);
  assert.ok(result.articles.length > 0);
  assert.ok(result.articles.length <= 4);
});

test("same-label feeds retain their configured UUIDs independently of article URLs", async () => {
  const sources = [
    { ...source, id: "67636c3d-52d1-4eb6-995a-aa573061da62" },
    {
      ...source,
      id: "ee66a925-8851-4a14-8d75-f82ca9cde557",
      url: "https://other.example/feed",
    },
  ];
  const reader = readerFor((url) =>
    response(
      `<rss><item><title>${url.hostname}</title><link>https://articles.example/${url.hostname}</link></item></rss>`,
    ),
  );
  const result = await reader.collect(sources);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(
    new Map(result.articles.map((article) => [article.sourceId, article.url])),
    new Map([
      [sources[0].id, "https://articles.example/news.example"],
      [sources[1].id, "https://articles.example/other.example"],
    ]),
  );
});

test("preserves ordered RSS media-group thumbnails and Atom image enclosures, not audio", async () => {
  for (const feed of [
    '<rss><item><title>Pictures</title><link>/story</link><enclosure type="audio/mpeg" url="/audio.mp3"/><media:group><media:thumbnail url="/first.png"/><media:content type="image/jpeg" url="/second.jpg"/><media:thumbnail url="/first.png"/></media:group></item></rss>',
    '<feed><entry><title>Pictures</title><link href="/story"/><link rel="enclosure" type="audio/mpeg" href="/audio.mp3"/><link rel="enclosure" type="image/png" href="/first.png"/><link rel="enclosure" type="image/jpeg" href="/second.jpg"/></entry></feed>',
  ]) {
    const { articles } = await readerFor(() => response(feed)).collect([source]);
    assert.equal(articles[0].imageUrl, "https://news.example/first.png");
    assert.deepEqual(articles[0].imageUrls, [
      "https://news.example/first.png",
      "https://news.example/second.jpg",
    ]);
  }
});

test("slow configured sources keep their position and shared stories retain each owner", async () => {
  let release;
  const ready = new Promise((resolve) => {
    release = resolve;
  });
  const finished = [];
  const reader = readerFor(async (url) => {
    if (url.pathname === "/slow") await ready;
    const stream = response(
      "<rss><item><title>A shared story</title><link>https://articles.example/shared</link></item></rss>",
    );
    stream.on("end", () => {
      finished.push(url.pathname);
      if (url.pathname === "/fast") setImmediate(release);
    });
    return stream;
  });
  const configured = [
    {
      ...source,
      id: "67636c3d-52d1-4eb6-995a-aa573061da62",
      url: "https://news.example/slow",
    },
    {
      ...source,
      id: "ee66a925-8851-4a14-8d75-f82ca9cde557",
      url: "https://news.example/fast",
    },
  ];
  const result = await reader.collect(configured);
  assert.deepEqual(finished, ["/fast", "/slow"]);
  assert.deepEqual(
    result.articles.map((item) => item.sourceId),
    configured.map((owner) => owner.id),
  );
  assert.equal(result.articles[0].id, result.articles[1].id);
  assert.deepEqual(result.warnings, []);
});
