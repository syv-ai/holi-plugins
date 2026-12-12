import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStore, validSource } from "./store.mjs";
import { createAgent } from "./agent.mjs";
import { createNews } from "./news.mjs";
import { createSourceReader } from "./sources.mjs";
import { createReader } from "./reader.mjs";

const web = new URL("../web/", import.meta.url);
const files = {
  "/": "index.html",
  "/app.js": "app.js",
  "/icons.js": "icons.js",
  "/style.css": "style.css",
  "/source-setup.js": "source-setup.js",
};
const fail = (message) => Object.assign(new Error(message), { code: "INVALID" });
const plain = (value) =>
  value !== null &&
  typeof value === "object" &&
  Object.getPrototypeOf(value) === Object.prototype;
export function createNewsServer({
  news,
  hintBridge = null,
  reader = createReader(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  allowDevelopmentFrame = false,
}) {
  const csp =
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors file:" +
    (allowDevelopmentFrame ? " http://localhost:5173" : "");
  const active = new Set();
  let closing = false;
  let timer;
  let collecting = false;
  let automaticTimer;
  let automaticWorking = false;
  let closePromise;
  const server = createServer(
    { requestTimeout: 10_000, headersTimeout: 10_000, keepAliveTimeout: 1000 },
    (req, res) => {
      active.add(req);
      req.on("error", () => {});
      res.once("close", () => active.delete(req));
      const send = (status, body, type = "application/json; charset=utf-8") => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(status, {
          "content-type": type,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "content-security-policy": csp,
        });
        res.end(
          typeof body === "string" || Buffer.isBuffer(body)
            ? body
            : JSON.stringify(body),
        );
      };
      const refuse = (status, message = "Invalid request") => {
        res.setHeader("connection", "close");
        res.once("finish", () => req.destroy());
        return send(status, { ok: false, code: "INVALID", message });
      };
      const handle = async () => {
        if (closing)
          return send(503, {
            ok: false,
            code: "UNAVAILABLE",
            message: "Server closing",
          });
        const port = server.address()?.port;
        const host = req.headers.host;
        if (!port || ![`localhost:${port}`, `127.0.0.1:${port}`].includes(host))
          return refuse(421, "Invalid host");
        if (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`)
          return refuse(403, "Invalid origin");
        const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
        const frameNavigation =
          req.method === "GET" &&
          pathname === "/" &&
          req.headers["sec-fetch-mode"] === "navigate" &&
          req.headers["sec-fetch-dest"] === "iframe";
        if (
          (req.headers["sec-fetch-site"] === "cross-site" && !frameNavigation) ||
          req.method === "OPTIONS"
        )
          return refuse(403);
        const media = /^\/media\/([^/]+)$/.exec(pathname);
        if (media) {
          if (req.method !== "GET") return refuse(405);
          try {
            const story = await findStory(decodeURIComponent(media[1]));
            const image = await reader.image(story);
            if (!image) return refuse(404, "Image unavailable");
            return send(200, image.body, image.type);
          } catch {
            return refuse(404, "Image unavailable");
          }
        }
        if (pathname.startsWith("/api/")) {
          if (
            req.method !== "POST" ||
            req.headers["x-news"] !== "1" ||
            !/^application\/json(?:\s*;\s*charset=utf-8)?\s*$/i.test(
              req.headers["content-type"] ?? "",
            )
          )
            return refuse(403);
          let body;
          try {
            body = await readBody(req);
          } catch {
            return refuse(400);
          }
          try {
            const operation = pathname.slice(5);
            validate(operation, body);
            let value;
            if (operation === "status") value = await news.snapshot();
            else if (operation === "preferences")
              value = await news.savePreferences(body);
            else if (operation === "feedback") value = await news.feedback(body);
            else if (operation === "prepare") value = await news.prepare(body);
            else if (operation === "visit") value = await news.visit(body);
            else if (operation === "exposure") value = await news.expose(body);
            else if (operation === "source-detect")
              value = await news.detectSource(body.source, body.id);
            else if (operation === "source-stop") value = await news.stop(body.id);
            else if (operation === "source-preview")
              value = await news.previewSource(body.source);
            else if (operation === "article")
              value = await reader.read(await findStory(body.articleId));
            else value = await news.stop();
            return send(200, { ok: true, value });
          } catch (error) {
            const code = [
              "INVALID",
              "CONFLICT",
              "BUSY",
              "UNAVAILABLE",
              "TOO_LARGE",
            ].includes(error?.code)
              ? error.code
              : "INTERNAL";
            const messages = {
              INVALID: "Invalid request or local data",
              CONFLICT: "Local data changed; reload before saving",
              BUSY: "Preparation already running",
              UNAVAILABLE: "Operation unavailable",
              TOO_LARGE:
                "The source exceeds News’s download limits. Try a feed or a smaller listing page.",
              INTERNAL: "Operation failed",
            };
            return send(200, { ok: false, code, message: messages[code] });
          }
        }
        if (
          pathname === "/holi-hints.js" &&
          hintBridge !== null &&
          req.method === "GET"
        )
          return send(200, hintBridge, "text/javascript; charset=utf-8");
        const file = Object.hasOwn(files, pathname) ? files[pathname] : null;
        if (req.method !== "GET" || !file) return refuse(404, "Not found");
        const type = file.endsWith(".html")
          ? "text/html; charset=utf-8"
          : file.endsWith(".css")
            ? "text/css; charset=utf-8"
            : "text/javascript; charset=utf-8";
        let body = await readFile(new URL(file, web));
        if (file === "index.html" && hintBridge !== null)
          body = body
            .toString("utf8")
            .replace("</body>", '<script src="holi-hints.js"></script></body>');
        return send(200, body, type);
      };
      handle().catch(() =>
        send(500, { ok: false, code: "INTERNAL", message: "Operation failed" }),
      );
    },
  );
  async function findStory(id) {
    const snapshot = await news.snapshot();
    const story = snapshot.edition?.stories.find(
      (item) => item.id === id && !snapshot.feedback?.dismissedArticleIds?.includes(id),
    );
    if (!story) throw fail("Unknown article");
    return story;
  }
  async function collect() {
    if (closing || collecting) return;
    collecting = true;
    try {
      await news.collect();
    } catch {
    } finally {
      collecting = false;
      if (!closing) {
        timer = setTimer(collect, 30 * 60 * 1000);
        timer?.unref?.();
      }
    }
  }
  function automaticCheck() {
    if (closing) return;
    if (!automaticWorking) {
      automaticWorking = true;
      Promise.resolve()
        .then(() => {
          if (!closing) return news.autoPrepare();
        })
        .catch(() => {})
        .finally(() => {
          automaticWorking = false;
        });
    }
    automaticTimer = setTimer(automaticCheck, 60 * 1000);
    automaticTimer?.unref?.();
  }
  server.once("listening", () => {
    collect();
    automaticCheck();
  });
  const originalClose = server.close.bind(server);
  server.close = (callback) => {
    if (!closePromise) {
      closing = true;
      clearTimer(timer);
      clearTimer(automaticTimer);
      reader.close();
      closePromise = Promise.resolve()
        .then(() => news.close())
        .catch(() => {})
        .then(
          () =>
            new Promise((resolve) => {
              originalClose((error) => resolve(error));
              for (const request of active) request.destroy();
              server.closeIdleConnections();
            }),
        );
    }
    if (callback) closePromise.then((error) => callback(error));
    return server;
  };
  return server;
}

function validate(operation, value) {
  if (!plain(value)) throw fail("Invalid body");
  let required;
  let optional = [];
  const uuid = (id) =>
    typeof id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      id,
    );
  if (["status", "stop"].includes(operation)) required = [];
  else if (["prepare", "visit", "exposure"].includes(operation)) {
    required = operation === "prepare" ? [] : ["visitId"];
    if (operation === "prepare") optional = ["visitId"];
    if (
      (operation !== "prepare" || Object.hasOwn(value, "visitId")) &&
      !uuid(value.visitId)
    )
      throw fail("Invalid visit");
    if (operation === "exposure") {
      required.push("editionKey", "articleIds");
      if (
        typeof value.editionKey !== "string" ||
        !value.editionKey ||
        value.editionKey.length > 256 ||
        !Array.isArray(value.articleIds) ||
        value.articleIds.length > 120 ||
        new Set(value.articleIds).size !== value.articleIds.length ||
        value.articleIds.some((id) => typeof id !== "string" || !id || id.length > 256)
      )
        throw fail("Invalid exposure");
    }
  } else if (["source-detect", "source-preview"].includes(operation)) {
    required = operation === "source-detect" ? ["source", "id"] : ["source"];
    if (
      operation === "source-detect" &&
      (typeof value.id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          value.id,
        ))
    )
      throw fail("Invalid setup identifier");
    if (
      !validSource(value.source, {
        draft: true,
        discovery: operation === "source-detect",
      })
    )
      throw fail("Invalid source");
  } else if (operation === "source-stop") {
    required = ["id"];
    if (
      typeof value.id !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        value.id,
      )
    )
      throw fail("Invalid setup identifier");
  } else if (operation === "article") {
    required = ["articleId"];
    if (
      typeof value.articleId !== "string" ||
      !value.articleId ||
      value.articleId.length > 256
    )
      throw fail("Invalid article");
  } else if (operation === "preferences") {
    required = ["revision", "preferences"];
    if (
      typeof value.revision !== "string" ||
      !value.revision ||
      value.revision.length > 128 ||
      !plain(value.preferences)
    )
      throw fail("Invalid preferences");
  } else if (operation === "feedback") {
    required = ["revision", "action"];
    if (
      typeof value.revision !== "string" ||
      !value.revision ||
      value.revision.length > 128 ||
      !["not-interested", "less-like", "reset-dismissed"].includes(value.action)
    )
      throw fail("Invalid feedback");
    if (value.action === "reset-dismissed") optional = ["articleId"];
    else required.push("articleId");
    if (
      Object.hasOwn(value, "articleId") &&
      (typeof value.articleId !== "string" ||
        !value.articleId ||
        value.articleId.length > 256)
    )
      throw fail("Invalid article");
  } else throw fail("Unknown operation");
  if (
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw fail("Invalid fields");
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const cleanup = () => {
      clearTimeout(timer);
      req.removeListener("data", data);
      req.removeListener("end", end);
      req.removeListener("error", error);
      req.removeListener("aborted", aborted);
    };
    const error = (value) => {
      cleanup();
      req.pause();
      reject(value);
    };
    const aborted = () => error(fail("Request aborted"));
    const data = (chunk) => {
      size += chunk.length;
      if (size > 65536) return error(fail("Body too large"));
      chunks.push(chunk);
    };
    const end = () => {
      cleanup();
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!plain(body)) throw fail("Invalid body");
        resolve(body);
      } catch (value) {
        reject(value);
      }
    };
    const timer = setTimeout(() => error(fail("Body timed out")), 5000);
    timer.unref();
    req.on("data", data);
    req.once("end", end);
    req.once("error", error);
    req.once("aborted", aborted);
  });
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  const args = process.argv.slice(2);
  const values = {};
  let valid = args.length === 4;
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    if (!["--vault", "--port"].includes(key) || Object.hasOwn(values, key))
      valid = false;
    values[key] = args[index + 1];
  }
  const vault = values["--vault"];
  const port = Number(values["--port"]);
  if (
    !valid ||
    !vault ||
    !path.isAbsolute(vault) ||
    !/^\d+$/.test(values["--port"] ?? "") ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    process.exit(2);
  const news = createNews({
    store: createStore(vault),
    sources: createSourceReader(),
    agent: createAgent(),
  });
  let hintBridge = null;
  if (process.env.HOLI_BRIDGE_SCRIPT) {
    try {
      hintBridge = await readFile(process.env.HOLI_BRIDGE_SCRIPT);
    } catch {
      console.error(
        "Could not load Holi's keyboard integration. Restart Holi and try again.",
      );
      process.exit(1);
    }
  }
  const server = createNewsServer({ news, hintBridge });
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => server.close());
  server.on("error", () => {
    process.exitCode = 1;
    server.close();
  });
  server.listen(port, "127.0.0.1");
}
