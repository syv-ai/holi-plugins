import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { JSDOM, VirtualConsole } from "jsdom";

let active = 0;
const fields = ["items", "title", "link", "description", "date", "image"];
const invalid = () =>
  Object.assign(new Error("Invalid or unsupported listing rules"), { code: "INVALID" });

export function validSelectors(value) {
  return (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => fields.includes(key)) &&
    ["items", "title", "link"].every(
      (key) => typeof value[key] === "string" && value[key].trim(),
    ) &&
    Object.entries(value).every(
      ([key, expression]) => key === "items" || !/(^|[,(|])\s*\//.test(expression),
    ) &&
    Object.values(value).every((x) => typeof x === "string" && x.length <= 1000)
  );
}

export function runListing(payload, { signal } = {}) {
  if (signal?.aborted) return Promise.reject(invalid());
  if (active >= 3)
    return Promise.reject(
      Object.assign(new Error("Listing extraction busy"), { code: "BUSY" }),
    );
  return new Promise((resolve, reject) => {
    active++;
    let settled = false;
    let worker;
    try {
      worker = new Worker(new URL(import.meta.url), {
        workerData: payload,
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 128 },
      });
    } catch {
      active--;
      reject(invalid());
      return;
    }
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      active--;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      worker.removeAllListeners();
      worker.on("error", () => {});
      void worker.terminate();
      error ? reject(error) : resolve(value);
    };
    const cancel = () => finish(invalid());
    const timer = setTimeout(cancel, 5000);
    signal?.addEventListener("abort", cancel, { once: true });
    worker.once("message", (value) =>
      value.ok ? finish(null, value.result) : finish(invalid()),
    );
    worker.once("error", cancel);
    worker.once("exit", cancel);
    if (signal?.aborted) cancel();
  });
}

function processListing({ html, url, selectors, detect = false }) {
  const dom = new JSDOM(html, { url, virtualConsole: new VirtualConsole() });
  try {
    const doc = dom.window.document;
    if (doc.querySelectorAll("*").length > 20000) throw invalid();
    for (const element of doc.querySelectorAll(
      'script,style,template,nav,header > nav,footer,form,svg,iframe,object,embed,noscript,[hidden],[aria-hidden="true"]',
    ))
      element.remove();
    const clean = (node) =>
      String(node?.textContent ?? "")
        .replace(/\s+/g, " ")
        .trim();
    const query = (expression, context = doc) =>
      doc.evaluate(
        expression,
        context,
        null,
        dom.window.XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
        null,
      );
    const value = (expression, context) =>
      expression
        ? doc
            .evaluate(
              "string(" + expression + ")",
              context,
              null,
              dom.window.XPathResult.STRING_TYPE,
              null,
            )
            .stringValue.trim()
        : "";
    if (detect) {
      const candidates = ["//article", "//main//li", "//main//a[@href]", "//li"];
      for (const element of Array.from(
        doc.querySelectorAll("article,li,main a[href],div[class]"),
      ).slice(0, 2000)) {
        const token = Array.from(element.classList).find(
          (name) =>
            /card|item|entry|post|model|result/i.test(name) &&
            /^[a-zA-Z0-9_-]+$/.test(name),
        );
        if (token)
          candidates.push(
            "//" +
              element.localName +
              "[contains(concat(' ',normalize-space(@class),' '),' " +
              token +
              " ')]",
          );
      }
      let best = null;
      for (const expression of [...new Set(candidates)].slice(0, 100)) {
        const matches = query(expression);
        if (matches.snapshotLength < 2 || matches.snapshotLength > 120) continue;
        let usable = 0;
        for (let i = 0; i < Math.min(matches.snapshotLength, 30); i++) {
          const node = matches.snapshotItem(i);
          const link = node.matches("a[href]") ? node : node.querySelector("a[href]");
          if (link && clean(node).length > 5 && clean(node).length < 8000) usable++;
        }
        const score =
          usable *
          (expression === "//article" ? 5 : expression.includes("contains") ? 3 : 1);
        if (!best || score > best.score)
          best = { score, expression, first: matches.snapshotItem(0) };
      }
      if (best?.score) {
        const first = best.first;
        const heading = first.querySelector("h1,h2,h3,h4,h5");
        selectors = {
          items: best.expression,
          title: heading ? ".//" + heading.localName : ".",
          link: first.matches("a[href]") ? "./@href" : ".//a[@href]/@href",
          description: ".",
          date: first.querySelector("time") ? ".//time/@datetime" : "",
          image: first.querySelector("img[src]") ? ".//img/@src" : "",
        };
      }
    }
    const result = {
      label: clean(doc.querySelector("title")).slice(0, 100),
      selectors: selectors ?? null,
      items: [],
      total: 0,
    };
    if (selectors) {
      if (!validSelectors(selectors)) throw invalid();
      const matches = query(selectors.items);
      result.total = matches.snapshotLength;
      const seen = new Set();
      for (let i = 0; i < Math.min(matches.snapshotLength, 120); i++) {
        const node = matches.snapshotItem(i);
        if (node.nodeType !== 1) throw invalid();
        const title = value(selectors.title, node).replace(/\s+/g, " ").slice(0, 300);
        const href = value(selectors.link, node);
        let link;
        try {
          link = new URL(href, url);
          link.hash = "";
        } catch {
          continue;
        }
        if (
          !href ||
          !title ||
          link.protocol !== "https:" ||
          link.username ||
          link.password ||
          seen.has(link.href)
        )
          continue;
        seen.add(link.href);
        const date = value(selectors.date, node);
        const timestamp = date && Date.parse(date);
        let imageUrl;
        try {
          const image = value(selectors.image, node);
          if (image) {
            const imageLink = new URL(image, url);
            if (imageLink.protocol === "https:") imageUrl = imageLink.href;
          }
        } catch {}
        result.items.push({
          title,
          url: link.href,
          excerpt: value(selectors.description, node)
            .replace(/\s+/g, " ")
            .slice(0, 3000),
          publishedAt: Number.isFinite(timestamp)
            ? new Date(timestamp).toISOString()
            : null,
          ...(imageUrl ? { imageUrl } : {}),
        });
      }
    }
    result.sample = doc.documentElement.outerHTML.slice(0, 60000);
    return result;
  } finally {
    dom.window.close();
  }
}

if (!isMainThread) {
  try {
    parentPort.postMessage({ ok: true, result: processListing(workerData) });
  } catch {
    parentPort.postMessage({ ok: false });
  }
}
