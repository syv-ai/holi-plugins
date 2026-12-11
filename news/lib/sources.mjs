import { createHash } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { parseDocument } from "htmlparser2";
import ipaddr from "ipaddr.js";
import { runListing, validSelectors } from "./listings.mjs";

const MAX_SOURCES = 20;
const MAX_CANDIDATES = 120;
const MAX_RESPONSE = 1024 * 1024;
const MAX_SOURCE_HTML = 10 * 1024 * 1024;
const MAX_TOTAL = 20 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const SOURCE_MS = 10_000;
const TOTAL_MS = 60_000;
const CONCURRENCY = 3;
const ACCEPT =
  "application/rss+xml, application/atom+xml, application/xml, text/xml, text/html";

export function createSourceReader({
  lookup = (host) => dnsLookup(host, { all: true }),
  request = requestPinned,
  now = () => Date.now(),
} = {}) {
  return {
    collect: (sources, options = {}) => collect(sources, options),
    read,
    inspect,
  };

  async function inspect(
    source,
    { detect = false, signal, budget = { bytes: 0 } } = {},
  ) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const timer = setTimeout(cancel, TOTAL_MS);
    try {
      const deadline = now() + TOTAL_MS;
      const initial = publicSourceUrl(source.url);
      let first = await fetchText(
        initial,
        controller.signal,
        deadline,
        deadline,
        budget,
      );
      let kind = source.kind;
      let inspectedItems;
      if (detect) {
        if (/html/i.test(first.type)) {
          const advertised = discoverFeed(first.url, first.text);
          const candidates = advertised ? [advertised] : [];
          if (!first.url.search) {
            for (const name of [
              "feed",
              "rss",
              "rss.xml",
              "feed.xml",
              "atom.xml",
              "index.xml",
            ]) {
              const candidate = new URL(first.url);
              candidate.pathname =
                (candidate.pathname.endsWith("/")
                  ? candidate.pathname.slice(0, -1)
                  : candidate.pathname) +
                "/" +
                name;
              candidates.push(candidate);
            }
          }
          kind = "listing";
          const seen = new Set([first.url.href]);
          for (const candidate of candidates) {
            if (seen.has(candidate.href)) continue;
            seen.add(candidate.href);
            try {
              const feed = await fetchText(
                candidate,
                controller.signal,
                deadline,
                deadline,
                budget,
              );
              if (/html/i.test(feed.type)) continue;
              const items = parseFeed(feed.text, feed.url, source);
              if (!items.length) continue;
              first = feed;
              inspectedItems = items;
              kind = "feed";
              break;
            } catch (error) {
              if (
                controller.signal.aborted ||
                now() >= deadline ||
                budget.bytes >= MAX_TOTAL
              )
                throw error;
            }
          }
        } else kind = "feed";
      }
      if (kind === "feed") {
        const items = inspectedItems ?? parseFeed(first.text, first.url, source);
        if (!items.length) throw new Error("No feed entries found");
        return {
          source: {
            ...source,
            url: first.url.href,
            kind,
            label: source.label || first.url.hostname,
          },
          items,
          total: items.length,
        };
      }
      if (kind === "page") {
        const items = pageArticles(first.url, first.text, source);
        return {
          source: { ...source, url: first.url.href, kind },
          items,
          total: items.length,
        };
      }
      if (kind !== "listing" || (!detect && !validSelectors(source.selectors)))
        throw new Error("Invalid listing rules");
      const listing = await runListing(
        {
          html: first.text,
          url: first.url.href,
          selectors: detect ? undefined : source.selectors,
          detect,
        },
        { signal: controller.signal },
      );
      const items = listing.items.flatMap((item) => {
        try {
          const url = publicSourceUrl(item.url);
          const result = article(
            url,
            item.title,
            source,
            item.excerpt,
            item.publishedAt,
          );
          if (item.imageUrl) {
            try {
              result.imageUrl = publicSourceUrl(item.imageUrl).href;
            } catch {}
          }
          return [result];
        } catch {
          return [];
        }
      });
      return {
        source: {
          ...source,
          url: first.url.href,
          kind: "listing",
          label: source.label || listing.label || first.url.hostname,
          selectors: listing.selectors,
        },
        items,
        total: listing.total,
        sample: listing.sample,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      controller.abort();
    }
  }

  async function read(value, { image = false, signal } = {}) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const timer = setTimeout(cancel, SOURCE_MS);
    try {
      const deadline = now() + SOURCE_MS;
      return await fetchText(
        publicSourceUrl(value),
        controller.signal,
        deadline,
        deadline,
        { bytes: 0 },
        image ? "image" : "article",
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      controller.abort();
    }
  }

  async function collect(sources, { signal } = {}) {
    const results = [];
    const issues = [];
    const deadline = now() + TOTAL_MS;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const totalTimer = setTimeout(cancel, TOTAL_MS);
    const state = { bytes: 0 };
    const queue = (Array.isArray(sources) ? sources : []).slice(0, MAX_SOURCES);
    let next = 0;
    const workers = Array.from(
      { length: Math.min(CONCURRENCY, queue.length) },
      async () => {
        while (next < queue.length) {
          if (
            controller.signal.aborted ||
            now() >= deadline ||
            state.bytes >= MAX_TOTAL
          )
            return;
          const index = next++;
          const source = queue[index];
          try {
            const found = await collectOne(source, controller.signal, deadline, state);
            results[index] = dedupe(found).slice(0, MAX_CANDIDATES);
          } catch (error) {
            issues[index] = `${safeLabel(source?.label)}: ${safeMessage(error)}`;
          }
        }
      },
    );
    try {
      await Promise.all(workers);
    } finally {
      clearTimeout(totalTimer);
      signal?.removeEventListener("abort", cancel);
    }
    return { articles: results.flat(), warnings: issues.filter(Boolean) };
  }

  async function collectOne(source, signal, deadline, state) {
    const sourceDeadline = Math.min(deadline, now() + SOURCE_MS);
    const owned = new AbortController();
    const cancel = () => owned.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const timer = setTimeout(cancel, Math.max(0, sourceDeadline - now()));
    try {
      if (source.kind === "listing") {
        const result = await inspect(source, {
          signal: owned.signal,
          budget: state,
        });
        if (!result.items.length)
          throw new Error(
            "Listing rules matched no usable items; review the source preview",
          );
        return result.items;
      }
      const initial = publicSourceUrl(source?.url);
      const first = await fetchText(
        initial,
        owned.signal,
        sourceDeadline,
        deadline,
        state,
      );
      const type = first.type.toLowerCase();
      if (source.kind === "page") return pageArticles(first.url, first.text, source);
      if (source.kind === "auto" && type.includes("html")) {
        const feedUrl = discoverFeed(first.url, first.text);
        if (!feedUrl) return pageArticles(first.url, first.text, source);
        const feed = await fetchText(
          feedUrl,
          owned.signal,
          sourceDeadline,
          deadline,
          state,
        );
        return parseFeed(feed.text, feed.url, source);
      }
      return parseFeed(first.text, first.url, source);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      owned.abort();
    }
  }

  async function fetchText(
    initial,
    signal,
    sourceDeadline,
    totalDeadline,
    state,
    kind = "source",
  ) {
    let url = initial;
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      const remaining = Math.min(sourceDeadline, totalDeadline) - now();
      if (remaining <= 0) throw new Error("Source timed out");
      const addresses = await withCancellation(
        Promise.resolve().then(() => {
          if (signal.aborted) throw new Error("Collection cancelled");
          return lookup(url.hostname.replace(/^\[|\]$/g, ""));
        }),
        signal,
      );
      if (
        !Array.isArray(addresses) ||
        addresses.length === 0 ||
        addresses.some((entry) => !isPublic(entry.address))
      )
        throw new Error("Source host is not public");
      if (signal.aborted) throw new Error("Collection cancelled");
      const pending = Promise.resolve().then(() => {
        if (signal.aborted) throw new Error("Collection cancelled");
        return request(url, addresses, {
          signal,
          timeout: remaining,
          accept:
            kind === "image" ? "image/jpeg,image/png,image/webp,image/gif" : ACCEPT,
        });
      });
      pending.then(
        (value) => {
          if (signal.aborted) value?.destroy?.();
        },
        () => {},
      );
      const response = await withCancellation(pending, signal);
      const status = Number(response.statusCode ?? response.status);
      if (status >= 300 && status < 400) {
        response.destroy?.();
        if (redirects === MAX_REDIRECTS) throw new Error("Too many redirects");
        const location = header(response.headers, "location");
        if (!location) throw new Error("Invalid redirect");
        url = publicSourceUrl(location, url);
        continue;
      }
      if (status < 200 || status >= 300) {
        response.destroy?.();
        throw new Error("Source returned an unsuccessful response");
      }
      const type = header(response.headers, "content-type");
      if (
        !(
          kind === "image"
            ? /^image\/(?:jpeg|png|webp|gif)(?:\s*;|$)/i
            : kind === "article"
              ? /^text\/html(?:\s*;|$)/i
              : /^(text\/html|application\/(?:rss\+xml|atom\+xml|xml)|text\/(?:xml|plain))(?:\s*;|$)/i
        ).test(type)
      ) {
        response.destroy?.();
        throw new Error("Unsupported source content type");
      }
      const encoding = header(response.headers, "content-encoding")
        .trim()
        .toLowerCase();
      const charset = /charset\s*=\s*["']?([^;\s"']+)/i.exec(type)?.[1]?.toLowerCase();
      if (
        (encoding && encoding !== "identity") ||
        (charset && !["utf-8", "utf8", "us-ascii"].includes(charset))
      ) {
        response.destroy?.();
        throw new Error("Unsupported source encoding");
      }
      const text = await readBody(
        response,
        kind === "source" && type.toLowerCase().startsWith("text/html")
          ? MAX_SOURCE_HTML
          : kind === "image"
            ? 2 * MAX_RESPONSE
            : MAX_RESPONSE,
        signal,
        state,
        kind === "image",
      );
      return { text, type, url };
    }
    throw new Error("Too many redirects");
  }
}

async function requestPinned(url, addresses, { signal, accept = ACCEPT }) {
  const address = addresses[0];
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      url,
      {
        servername: url.hostname,
        signal,
        headers: {
          accept,
          "user-agent": "Holi News/1.0",
          "accept-encoding": "identity",
        },
        lookup: (_host, options, callback) =>
          options.all
            ? callback(
                null,
                addresses.map((entry) => ({
                  address: entry.address,
                  family: entry.family ?? (entry.address.includes(":") ? 6 : 4),
                })),
              )
            : callback(
                null,
                address.address,
                address.family ?? (address.address.includes(":") ? 6 : 4),
              ),
      },
      resolve,
    );
    request.setTimeout(10_000, () =>
      request.destroy(new Error("Source request timed out")),
    );
    request.once("error", reject);
    request.end();
  });
}

export function publicSourceUrl(value, base) {
  let url;
  try {
    url = new URL(value, base);
  } catch {
    throw new Error("Invalid source URL");
  }
  if (url.href.length > 2048) throw new Error("Source URL is too long");
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443")
  )
    throw new Error("Only public HTTPS URLs on the default port are allowed");
  if (url.hostname.endsWith(".") || !url.hostname)
    throw new Error("Invalid source host");
  if (isIP(url.hostname) && !isPublic(url.hostname))
    throw new Error("Source host is not public");
  url.hash = "";
  return url;
}

function isIP(host) {
  try {
    ipaddr.parse(host.replace(/^\[|\]$/g, ""));
    return true;
  } catch {
    return false;
  }
}
function isPublic(host) {
  try {
    const address = ipaddr.parse(host.replace(/^\[|\]$/g, ""));
    if (address.kind() === "ipv6" && address.isIPv4MappedAddress()) return false;
    if (address.kind() === "ipv6" && address.isIPv4CompatibleAddress?.()) return false;
    return address.range() === "unicast";
  } catch {
    return false;
  }
}

async function readBody(response, limit, signal, state, binary = false) {
  const chunks = [];
  let size = 0;
  const iterator = response[Symbol.asyncIterator]?.();
  if (!iterator) throw new Error("Invalid source response");
  try {
    while (true) {
      const result = await withCancellation(iterator.next(), signal, () =>
        response.destroy?.(),
      );
      if (result.done) break;
      const chunk = Buffer.from(result.value);
      size += chunk.length;
      state.bytes += chunk.length;
      if (size > limit || state.bytes > MAX_TOTAL) {
        response.destroy?.();
        throw Object.assign(new Error("Source exceeds the download limits"), {
          code: "TOO_LARGE",
        });
      }
      chunks.push(chunk);
    }
  } catch (error) {
    response.destroy?.();
    throw error;
  }
  return binary ? Buffer.concat(chunks) : Buffer.concat(chunks).toString("utf8");
}

function withCancellation(promise, signal, cancel) {
  if (signal.aborted) {
    cancel?.();
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(new Error("Collection cancelled or timed out"));
  }
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => {
      cancel?.();
      reject(new Error("Collection cancelled or timed out"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, cancelled]).finally(() =>
    signal.removeEventListener("abort", onAbort),
  );
}

function header(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) ?? "";
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
  const value = key ? headers[key] : "";
  return Array.isArray(value) ? (value[0] ?? "") : String(value ?? "");
}
function discoverFeed(base, text) {
  const document = parseDocument(text);
  let found;
  const walk = (node) => {
    if (found) return;
    if (
      node.name === "link" &&
      /^(?:application\/(?:rss|atom)\+xml|application\/xml|text\/xml)(?:\s*;|$)/i.test(
        node.attribs?.type ?? "",
      ) &&
      node.attribs?.href
    )
      found = node.attribs.href;
    for (const child of node.children ?? []) walk(child);
  };
  walk(document);
  return found ? publicSourceUrl(found, base) : null;
}
function pageArticles(url, text, source) {
  const tree = parseDocument(text);
  const title = textOf(find(tree, "title")) || source.label || "Untitled page";
  const body = textOf(tree).slice(0, 3000);
  return [article(url, title, source, body, null)];
}
function parseFeed(text, base, source) {
  const declaredEncoding = /<\?xml\b[^?]*\bencoding\s*=\s*["']([^"']+)/i
    .exec(text)?.[1]
    ?.toLowerCase();
  if (declaredEncoding && !["utf-8", "utf8", "us-ascii"].includes(declaredEncoding))
    throw new Error("Unsupported source encoding");
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text))
    throw new Error("XML declarations are not allowed");
  const document = parseDocument(text, { xmlMode: true, decodeEntities: true });
  const entries = [];
  const walk = (node) => {
    if (node.type === "tag" && ["item", "entry"].includes(node.name?.toLowerCase()))
      entries.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(document);
  return entries.flatMap((entry) => {
    const title = textOf(find(entry, "title"));
    const links = (entry.children ?? []).filter(
      (node) => node.name?.toLowerCase() === "link",
    );
    const linkNode =
      links.find(
        (node) =>
          (!node.attribs?.rel || node.attribs.rel.toLowerCase() === "alternate") &&
          (!node.attribs?.type ||
            /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(node.attribs.type)),
      ) ?? links.find((node) => !node.attribs?.href);
    const href = linkNode?.attribs?.href ?? textOf(linkNode);
    if (!title || !href) return [];
    let url;
    try {
      url = publicSourceUrl(href, base);
    } catch {
      return [];
    }
    const dateText = textOf(
      find(entry, "pubdate") ??
        find(entry, "published") ??
        find(entry, "updated") ??
        find(entry, "date"),
    );
    const timestamp = dateText && Date.parse(dateText);
    const publishedAt = Number.isFinite(timestamp)
      ? new Date(timestamp).toISOString()
      : null;
    const excerpt = ["encoded", "description", "summary", "content"]
      .map((name) => textOf(find(entry, name)))
      .find((value) => value && !/^\s*comments[\s\p{P}]*$/iu.test(value));
    const result = article(
      url,
      title,
      source,
      (excerpt ?? "").slice(0, 3000),
      publishedAt,
    );
    const imageUrls = [];
    const pending = (entry.children ?? []).slice(0, 256).reverse();
    let checked = 0;
    while (pending.length && checked++ < 2000 && imageUrls.length < 24) {
      const node = pending.pop();
      const name = node.name?.toLowerCase();
      const attributes = node.attribs ?? {};
      const imageType = /^image\//i.test(attributes.type ?? "");
      if (
        ((["enclosure", "media:content", "media:thumbnail"].includes(name) &&
          (imageType || (name === "media:thumbnail" && !attributes.type))) ||
          (name === "link" &&
            attributes.rel?.toLowerCase() === "enclosure" &&
            imageType)) &&
        (attributes.url || attributes.href)
      ) {
        try {
          const imageUrl = publicSourceUrl(
            attributes.url ?? attributes.href,
            base,
          ).href;
          if (imageUrl.length <= 2048 && !imageUrls.includes(imageUrl))
            imageUrls.push(imageUrl);
        } catch {}
      }
      if (name === "media:group")
        for (const child of (node.children ?? [])
          .slice(0, 256 - pending.length)
          .reverse())
          pending.push(child);
    }
    if (imageUrls.length) {
      result.imageUrl = imageUrls[0];
      result.imageUrls = imageUrls;
    }
    return [result];
  });
}
function find(node, name) {
  if (!node) return null;
  if (
    node.name?.toLowerCase() === name.toLowerCase() ||
    node.name?.toLowerCase().endsWith(`:${name.toLowerCase()}`)
  )
    return node;
  for (const child of node.children ?? []) {
    const match = find(child, name);
    if (match) return match;
  }
  return null;
}
function textOf(node) {
  if (!node) return "";
  if (
    node.type === "script" ||
    node.type === "style" ||
    ["nav", "header", "footer"].includes(node.name?.toLowerCase())
  )
    return "";
  if (node.type === "text") return node.data ?? "";
  return (node.children ?? [])
    .map(textOf)
    .join(" ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function article(url, title, source, excerpt, publishedAt) {
  return {
    id: createHash("sha256").update(url.href).digest("hex").slice(0, 24),
    title: title.slice(0, 300),
    url: url.href,
    sourceId: source.id,
    source: String(source.label ?? ""),
    publishedAt,
    excerpt,
  };
}
function dedupe(articles) {
  const seen = new Set();
  return articles.filter((item) => {
    if (seen.has(item.url)) return false;
    seen.add(item.url);
    return true;
  });
}
function safeLabel(label) {
  return String(label ?? "Source")
    .replace(/[\r\n]/g, " ")
    .slice(0, 80);
}
function safeMessage(error) {
  return String(error?.message ?? "Source unavailable")
    .replace(/https?:\/\/\S+/gi, "[URL]")
    .replace(/[\r\n]/g, " ")
    .slice(0, 180);
}
