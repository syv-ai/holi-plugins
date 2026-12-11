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
        const image = story.imageUrl ?? (await load(story)).image;
        if (!image) return null;
        return schedule(async () => {
          try {
            const response = await sources.read(publicSourceUrl(image).href, {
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
    let image = document.querySelector(
      'meta[property="og:image"], meta[name="twitter:image"], meta[property="twitter:image"]',
    )?.content;
    const restricted = isRestricted(document);
    for (const element of document.querySelectorAll(
      'script,style,template,nav,footer,form,button,input,select,textarea,svg,math,iframe,object,embed,canvas,noscript,[hidden],[aria-hidden="true"]',
    ))
      element.remove();
    const articleImage = document
      .querySelector("article img[src]")
      ?.getAttribute("src");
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
    image ||=
      article?.content?.querySelector("img[src]")?.getAttribute("src") || articleImage;
    try {
      image = image ? publicSourceUrl(image, url).href : null;
    } catch {
      image = null;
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
      image,
      restricted,
      byline: String(article?.byline ?? "").slice(0, 200),
      blocks: length >= 200 ? blocks : [],
    };
  } finally {
    dom.window.close();
  }
}

function isRestricted(document) {
  if (
    /^(premium|paid)$/i.test(
      document.querySelector('meta[property="article:content_tier"]')?.content ?? "",
    )
  )
    return true;
  for (const script of document.querySelectorAll(
    'script[type="application/ld+json"]',
  )) {
    let pending;
    try {
      pending = [JSON.parse(script.textContent)];
    } catch {
      continue;
    }
    let checked = 0;
    while (pending.length && checked++ < 5000) {
      const item = pending.pop();
      if (!item || typeof item !== "object") continue;
      if (item.isAccessibleForFree === false || item.isAccessibleForFree === "false")
        return true;
      for (const value of Object.values(item))
        if (value && typeof value === "object") pending.push(value);
    }
  }
  return false;
}
