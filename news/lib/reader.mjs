import { JSDOM, VirtualConsole } from "jsdom";
import { Readability } from "@mozilla/readability";
import { imageSize } from "image-size";
import { createSourceReader, publicSourceUrl } from "./sources.mjs";

const TTL = 15 * 60 * 1000;
const unavailable = () =>
  Object.assign(new Error("Article unavailable"), { code: "UNAVAILABLE" });

export function createReader({
  sources = createSourceReader(),
  now = () => Date.now(),
} = {}) {
  const articles = new Map();
  const images = new Map();
  const controller = new AbortController();
  const queue = [];
  let active = 0;

  function pump() {
    while (active < 3 && queue.length && !controller.signal.aborted) {
      const task = queue.shift();
      active++;
      Promise.resolve()
        .then(task.work)
        .then(task.resolve, task.reject)
        .finally(() => {
          active--;
          pump();
        });
    }
  }
  function schedule(work) {
    if (controller.signal.aborted || queue.length >= 24)
      return Promise.reject(unavailable());
    return new Promise((resolve, reject) => {
      queue.push({ work, resolve, reject });
      pump();
    });
  }
  function cached(cache, key, size, work) {
    const existing = cache.get(key);
    if (existing && existing.expires > now()) return existing.value;
    if (controller.signal.aborted) return Promise.reject(unavailable());
    const entry = { expires: now() + TTL, value: null };
    entry.value = Promise.resolve()
      .then(work)
      .catch((error) => {
        if (cache.get(key) === entry) cache.delete(key);
        throw error;
      });
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > size) cache.delete(cache.keys().next().value);
    return entry.value;
  }
  function load(story) {
    const url = publicSourceUrl(story.url).href;
    return cached(articles, url, 24, () =>
      schedule(async () => {
        try {
          const response = await sources.read(url, { signal: controller.signal });
          return extract(response.text, response.url);
        } catch {
          throw unavailable();
        }
      }),
    );
  }
  return {
    async read(story) {
      const article = await load(story);
      return {
        title: story.title,
        source: story.source,
        url: story.url,
        publishedAt: story.publishedAt,
        excerpt: story.excerpt,
        byline: article.byline,
        blocks: article.blocks,
        available: article.blocks.length > 0,
        restricted: article.restricted,
      };
    },
    image(story) {
      const url = publicSourceUrl(story.url).href;
      return cached(images, url, 16, async () => {
        const candidates = imageCandidates(url);
        candidates.add(story.imageUrl);
        for (const candidate of (story.imageUrls ?? []).slice(0, 24))
          candidates.add(candidate);
        const attempt = async (candidate) =>
          schedule(async () => {
            try {
              const response = await sources.read(publicSourceUrl(candidate).href, {
                image: true,
                signal: controller.signal,
              });
              const dimensions = imageSize(response.text);
              const type = {
                jpg: "image/jpeg",
                jpeg: "image/jpeg",
                png: "image/png",
                gif: "image/gif",
                webp: "image/webp",
              }[dimensions.type];
              if (
                !type ||
                response.type.split(";")[0].trim().toLowerCase() !== type ||
                dimensions.width < 80 ||
                dimensions.height < 50 ||
                dimensions.width * dimensions.height > 12_000_000
              )
                return null;
              return { body: response.text, type };
            } catch {
              return null;
            }
          });
        let attempted = 0;
        const tryCandidates = async () => {
          while (attempted < candidates.values.length && attempted < 8) {
            const result = await attempt(candidates.values[attempted++]);
            if (result) return result;
          }
          return null;
        };
        const supplied = await tryCandidates();
        if (supplied) return supplied;
        if (attempted < 8) {
          try {
            for (const candidate of (await load(story)).images)
              candidates.add(candidate);
          } catch {
            return null;
          }
          return tryCandidates();
        }
        return null;
      });
    },
    close() {
      controller.abort();
      for (const task of queue.splice(0)) task.reject(unavailable());
      articles.clear();
      images.clear();
    },
  };
}

function extract(html, url) {
  const dom = new JSDOM(html, {
    url: String(url),
    virtualConsole: new VirtualConsole(),
  });
  try {
    const document = dom.window.document;
    const images = imageCandidates(url);
    for (const meta of document.querySelectorAll(
      'meta[property="og:image"], meta[name="twitter:image"], meta[property="twitter:image"]',
    ))
      images.add(meta.content);
    let restricted = /^(premium|paid)$/i.test(
      document.querySelector('meta[property="article:content_tier"]')?.content ?? "",
    );
    const roots = [];
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    if (scripts.length > 32) restricted = true;
    for (const script of Array.from(scripts).slice(0, 32)) {
      try {
        roots.push(JSON.parse(script.textContent));
      } catch {}
    }
    const complete = walkJson(roots, (value) => {
      if (value.isAccessibleForFree === false || value.isAccessibleForFree === "false")
        restricted = true;
      const types = (
        Array.isArray(value["@type"]) ? value["@type"].slice(0, 24) : [value["@type"]]
      ).filter((type) => typeof type === "string");
      if (
        !types.some((type) =>
          ["Article", "NewsArticle", "BlogPosting"].includes(type.split("/").at(-1)),
        )
      )
        return;
      const association = value.mainEntityOfPage ?? value.url ?? value["@id"];
      if (association) {
        const address =
          typeof association === "string"
            ? association
            : (association["@id"] ?? association.url);
        try {
          if (publicSourceUrl(address, url).href !== publicSourceUrl(url).href) return;
        } catch {
          return;
        }
      }
      for (const image of Array.isArray(value.image)
        ? value.image.slice(0, 24)
        : [value.image]) {
        if (typeof image === "string") images.add(image);
        else if (image && typeof image === "object") {
          const types = Array.isArray(image["@type"])
            ? image["@type"].slice(0, 24)
            : [image["@type"]];
          if (
            image["@type"] !== undefined &&
            !types.some(
              (type) =>
                typeof type === "string" && type.split("/").at(-1) === "ImageObject",
            )
          )
            continue;
          images.add(image.contentUrl);
          images.add(image.url);
        }
      }
    });
    if (!complete) restricted = true;
    for (const element of document.querySelectorAll(
      'script,style,template,nav,footer,aside,form,button,input,select,textarea,svg,math,iframe,object,embed,canvas,noscript,[hidden],[aria-hidden="true"],[role="navigation"],[role="complementary"]',
    ))
      element.remove();
    for (const element of document.querySelectorAll("[class],[id]")) {
      if (
        /(?:^|[\s_-])(?:related|recommended|recommendations|advertisement|advertising|ads?|promo|social|share|masthead|logo)(?:$|[\s_-])/i.test(
          `${element.id} ${element.className}`,
        )
      )
        element.remove();
    }
    const regionSelector =
      "article, [itemprop='articleBody'], .article-content, .entry-content, .post-content, .article-body";
    const primaryRegion = document.querySelector("h1")?.closest(regionSelector);
    const regions = Array.from(document.querySelectorAll(regionSelector)).filter(
      (region) => !region.parentElement?.closest(regionSelector),
    );
    const region = primaryRegion ?? (regions.length === 1 ? regions[0] : null);
    for (const image of region?.querySelectorAll("img") ?? []) {
      if (image.closest("article") !== region.closest("article")) continue;
      for (const attribute of ["srcset", "data-srcset"])
        for (const candidate of srcsetCandidates(image.getAttribute(attribute)))
          images.add(candidate);
      if (image.parentElement?.tagName === "PICTURE")
        for (const source of image.parentElement.querySelectorAll("source[srcset]"))
          for (const candidate of srcsetCandidates(source.getAttribute("srcset")))
            images.add(candidate);
      for (const attribute of ["src", "data-src", "data-lazy-src", "data-original"])
        images.add(image.getAttribute(attribute));
    }
    let article;
    if (!restricted) {
      try {
        article = new Readability(document, {
          charThreshold: 200,
          maxElemsToParse: 20000,
          serializer: (element) => element,
        }).parse();
      } catch {}
    }
    const blocks = [];
    let length = 0;
    const selector = "p,h2,h3,blockquote,li,pre";
    for (const element of article?.content?.querySelectorAll(selector) ?? []) {
      if (element.parentElement?.closest(selector)) continue;
      const text = (element.textContent ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 8000);
      if (!text) continue;
      if (blocks.length >= 300 || length + text.length > 120000) break;
      const type =
        {
          H2: "heading",
          H3: "heading",
          BLOCKQUOTE: "quote",
          LI: "list-item",
          PRE: "code",
        }[element.tagName] ?? "paragraph";
      blocks.push({ type, text });
      length += text.length;
    }
    return {
      images: images.values,
      restricted,
      byline: String(article?.byline ?? "").slice(0, 200),
      blocks: length >= 200 ? blocks : [],
    };
  } finally {
    dom.window.close();
  }
}

function imageCandidates(base) {
  const values = [];
  const seen = new Set();
  return {
    values,
    add(value) {
      if (
        values.length >= 24 ||
        typeof value !== "string" ||
        !value.trim() ||
        value.length > 2048
      )
        return;
      try {
        const candidate = publicSourceUrl(value, base);
        if (
          ["dr.dk", "www.dr.dk"].includes(new URL(base).hostname) &&
          candidate.hostname === "asset.dr.dk" &&
          candidate.pathname === "/drdk/umbraco-images/oujpen2a/317.png"
        )
          return;
        const url = candidate.href;
        if (url.length > 2048 || seen.has(url)) return;
        seen.add(url);
        values.push(url);
      } catch {}
    },
  };
}

function srcsetCandidates(value) {
  if (!value) return [];
  const candidates = [];
  let offset = 0;
  while (offset < value.length && candidates.length < 24) {
    while (/[\s,]/.test(value[offset] ?? "") && offset < value.length) offset++;
    const start = offset;
    const data = value.slice(offset, offset + 5).toLowerCase() === "data:";
    while (
      offset < value.length &&
      !/\s/.test(value[offset]) &&
      (data || value[offset] !== ",")
    )
      offset++;
    const url = value.slice(start, offset);
    if (!url) break;
    const descriptorStart = offset;
    while (offset < value.length && value[offset] !== ",") offset++;
    const descriptor = value.slice(descriptorStart, offset).trim();
    if (!descriptor || /^(?:\d+w|(?:\d+(?:\.\d+)?|\.\d+)x)$/.test(descriptor))
      candidates.push({ url, size: parseFloat(descriptor) || 1 });
  }
  return candidates.sort((a, b) => b.size - a.size).map(({ url }) => url);
}

function walkJson(roots, visit) {
  const pending = [...roots];
  let nodes = 0;
  let edges = 0;
  let complete = true;
  while (pending.length && nodes++ < 2000 && edges < 4000) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    visit(value);
    for (const key in value) {
      if (++edges > 4000) {
        complete = false;
        break;
      }
      if (value[key] && typeof value[key] === "object") {
        if (pending.length < 256) pending.push(value[key]);
        else complete = false;
      }
    }
  }
  return complete && pending.length === 0;
}
