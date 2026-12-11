import { createStorage } from "./storage.mjs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { publicSourceUrl } from "./sources.mjs";
import { validSelectors } from "./listings.mjs";

const defaults = { sources: [], editionSize: 20 };
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{16,64}$/i;
const limits = {
  "preferences.local.json": 65536,
  "feedback.local.json": 65536,
  "edition.local.json": 524288,
  "attempt.local.json": 65536,
  "listing-seen.local.json": 524288,
};
const fail = (code, message) => Object.assign(new Error(message), { code });
const object = (value) =>
  value !== null &&
  typeof value === "object" &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exact = (value, fields, optional = []) =>
  object(value) &&
  fields.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => fields.includes(key) || optional.includes(key));
const legacyTopic = (value) =>
  typeof value === "string" &&
  /^(?!__proto__$|constructor$|prototype$)[\p{L}\p{N}][\p{L}\p{N} _.-]{0,59}$/u.test(
    value,
  );
const text = (value, max) => typeof value === "string" && value.length <= max;
const day = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;
const iso = (value) =>
  text(value, 40) &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(
    value,
  ) &&
  day(value.slice(0, 10)) &&
  Number.isFinite(Date.parse(value));
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);

export function validSource(s, { draft = false, discovery = false } = {}) {
  if (
    !exact(s, ["id", "url", "kind", "label"], ["prompt", "selectors", "topic"]) ||
    typeof s.id !== "string" ||
    !UUID.test(s.id) ||
    !text(s.label, 100) ||
    (!draft && !s.label.trim()) ||
    !(s.topic === undefined || s.topic === "" || legacyTopic(s.topic)) ||
    !["auto", "feed", "page", "listing"].includes(s.kind) ||
    !text(s.url, 2048) ||
    (s.prompt !== undefined && !text(s.prompt, 2000)) ||
    (s.kind === "listing" ? !validSelectors(s.selectors) : s.selectors !== undefined)
  )
    return false;
  if (draft && discovery && s.kind === "auto" && s.url === "" && s.prompt?.trim())
    return true;
  try {
    publicSourceUrl(s.url);
    return true;
  } catch {
    return false;
  }
}

function validPreferences(v) {
  if (
    !exact(v, ["sources", "editionSize"], ["topics"]) ||
    !Array.isArray(v.sources) ||
    v.sources.length > 20 ||
    !Number.isSafeInteger(v.editionSize) ||
    v.editionSize < 1 ||
    (v.topics !== undefined && !object(v.topics))
  )
    return false;
  const ids = new Set();
  for (const s of v.sources) {
    if (
      !validSource(s) ||
      typeof s.id !== "string" ||
      !UUID.test(s.id) ||
      ids.has(s.id) ||
      !text(s.label, 100) ||
      !s.label.trim() ||
      !(s.topic === undefined || s.topic === "" || legacyTopic(s.topic)) ||
      !["auto", "feed", "page", "listing"].includes(s.kind) ||
      !text(s.url, 2048)
    )
      return false;
    ids.add(s.id);
    try {
      publicSourceUrl(s.url);
    } catch {
      return false;
    }
  }
  return Object.entries(v.topics ?? {}).every(
    ([k, x]) => legacyTopic(k) && ["normal", "less", "hide"].includes(x),
  );
}
function normalizePreferences(value) {
  return {
    sources: value.sources.map(({ topic, ...source }) => source),
    editionSize: value.editionSize,
  };
}

function validFeedback(v) {
  return (
    exact(v, ["dismissedArticleIds"], ["lessLike"]) &&
    (v.lessLike === undefined ||
      (Array.isArray(v.lessLike) &&
        v.lessLike.length <= 50 &&
        new Set(v.lessLike.map((item) => item?.id)).size === v.lessLike.length &&
        v.lessLike.every(
          (item) =>
            exact(item, ["id", "title", "source"]) &&
            text(item.id, 256) &&
            Boolean(item.id) &&
            text(item.title, 300) &&
            text(item.source, 100),
        ))) &&
    Array.isArray(v.dismissedArticleIds) &&
    v.dismissedArticleIds.length <= 10000 &&
    v.dismissedArticleIds.every((x) => text(x, 256)) &&
    new Set(v.dismissedArticleIds).size === v.dismissedArticleIds.length
  );
}
function validEdition(v) {
  if (v === null) return true;
  if (
    !exact(
      v,
      ["day", "mode", "generatedAt", "stories"],
      ["sources", "sourceRevision"],
    ) ||
    (Object.hasOwn(v, "sources") &&
      !validPreferences({ sources: v.sources, editionSize: 6, topics: {} })) ||
    (Object.hasOwn(v, "sourceRevision") && !digest(v.sourceRevision)) ||
    !day(v.day) ||
    !["source", "agent"].includes(v.mode) ||
    !iso(v.generatedAt) ||
    !Array.isArray(v.stories) ||
    v.stories.length > 120
  )
    return false;
  const ids = new Set();
  return v.stories.every((s) => {
    if (
      !exact(
        s,
        ["id", "title", "url", "source", "publishedAt", "excerpt"],
        ["sourceId", "imageUrl", "imageUrls", "discoveredAt", "topic"],
      ) ||
      !text(s.id, 256) ||
      !s.id ||
      ids.has(s.id) ||
      !text(s.title, 300) ||
      !text(s.source, 100) ||
      !(s.topic === undefined || s.topic === "" || legacyTopic(s.topic)) ||
      !text(s.excerpt, 3000) ||
      !(s.publishedAt === null || iso(s.publishedAt))
    )
      return false;
    if (Object.hasOwn(s, "sourceId")) {
      if (typeof s.sourceId !== "string" || !UUID.test(s.sourceId)) return false;
      const owner = v.sources?.find((source) => source.id === s.sourceId);
      if (!owner || owner.label !== s.source) return false;
    }
    if (s.discoveredAt !== undefined && !iso(s.discoveredAt)) return false;
    if (s.imageUrl !== undefined) {
      try {
        if (!text(s.imageUrl, 2048)) return false;
        publicSourceUrl(s.imageUrl);
      } catch {
        return false;
      }
    }
    if (s.imageUrls !== undefined) {
      if (
        !Array.isArray(s.imageUrls) ||
        s.imageUrls.length > 24 ||
        new Set(s.imageUrls).size !== s.imageUrls.length
      )
        return false;
      for (const imageUrl of s.imageUrls) {
        try {
          if (!text(imageUrl, 2048)) return false;
          publicSourceUrl(imageUrl);
        } catch {
          return false;
        }
      }
    }
    ids.add(s.id);
    try {
      return text(s.url, 2048) && Boolean(publicSourceUrl(s.url));
    } catch {
      return false;
    }
  });
}
function validAttempt(v) {
  return (
    v === null ||
    (exact(
      v,
      ["id", "day", "inputHash", "inputRevision", "name", "launchState", "runId"],
      [
        "purpose",
        "contentHash",
        "inputContentHash",
        "retired",
        "stopConfirmed",
        "stopUnconfirmed",
      ],
    ) &&
      (v.purpose === undefined || v.purpose === "source-setup") &&
      ["contentHash", "inputContentHash"].every(
        (key) => !Object.hasOwn(v, key) || digest(v[key]),
      ) &&
      ["retired", "stopConfirmed", "stopUnconfirmed"].every(
        (key) => !Object.hasOwn(v, key) || typeof v[key] === "boolean",
      ) &&
      !(v.stopConfirmed && v.stopUnconfirmed) &&
      typeof v.id === "string" &&
      UUID.test(v.id) &&
      day(v.day) &&
      digest(v.inputHash) &&
      digest(v.inputRevision) &&
      v.name === `news-${v.day}-${v.id}` &&
      ["starting", "running", "stopped", "failed", "completed", "unknown"].includes(
        v.launchState,
      ) &&
      (v.runId === null || (text(v.runId, 256) && Boolean(v.runId.trim()))))
  );
}

export function createStore(vault) {
  const withDirectory = createStorage(vault);
  let queue = Promise.resolve();
  let lastPreferences = structuredClone(defaults);
  let lastFeedback = { dismissedArticleIds: [] };
  const serialized = (fn) => {
    const result = queue.then(fn);
    queue = result.catch(() => {});
    return result;
  };
  function maximum(name) {
    return limits[name] ?? (name.startsWith("input-") ? 262144 : 524288);
  }
  const raw = (directory, name, max = maximum(name)) => directory.read(name, max);
  async function readFileJson(directory, name, fallback, max = maximum(name)) {
    const data = await raw(directory, name, max);
    return data === null ? fallback : JSON.parse(data.toString("utf8"));
  }
  async function revision(directory) {
    const pref = await raw(directory, "preferences.local.json"),
      feedback = await raw(directory, "feedback.local.json");
    return createHash("sha256")
      .update(pref ?? "")
      .update(Buffer.from([0]))
      .update(feedback ?? "")
      .digest("hex");
  }
  async function atomic(directory, name, value, max = maximum(name), expected) {
    const data = Buffer.from(JSON.stringify(value));
    if (data.length > max) throw fail("INVALID", "Stored data is too large");
    await directory.replace(name, data, max, async () => {
      if (expected !== undefined && (await revision(directory)) !== expected)
        throw fail("CONFLICT", "Stored data changed");
    });
  }
  async function snapshot(directory) {
    const prefRaw = await raw(directory, "preferences.local.json"),
      feedRaw = await raw(directory, "feedback.local.json");
    let preferenceError = null;
    try {
      if (prefRaw) {
        const stored = JSON.parse(prefRaw);
        if (
          !exact(stored, ["value", "revision"]) ||
          !text(stored.revision, 128) ||
          !validPreferences(stored.value)
        )
          throw Error();
        lastPreferences = normalizePreferences(stored.value);
      } else lastPreferences = structuredClone(defaults);
    } catch {
      preferenceError = "Preferences file is invalid";
    }
    try {
      if (feedRaw) {
        const parsed = JSON.parse(feedRaw);
        if (!validFeedback(parsed)) throw Error();
        lastFeedback = parsed;
      } else lastFeedback = { dismissedArticleIds: [] };
    } catch {
      preferenceError ||= "Feedback file is invalid";
    }
    let edition = null,
      attempt = null;
    try {
      edition = await readFileJson(directory, "edition.local.json", null);
      if (!validEdition(edition)) throw Error();
    } catch {
      edition = null;
      preferenceError ||= "Edition file is invalid";
    }
    try {
      attempt = await readFileJson(directory, "attempt.local.json", null);
      if (!validAttempt(attempt)) throw Error();
    } catch {
      attempt = null;
      preferenceError ||= "Attempt file is invalid";
    }
    const rev = createHash("sha256")
      .update(prefRaw ?? "")
      .update(Buffer.from([0]))
      .update(feedRaw ?? "")
      .digest("hex");
    return {
      preferences: { value: structuredClone(lastPreferences), revision: rev },
      preferenceError,
      feedback: structuredClone(lastFeedback),
      edition,
      attempt,
    };
  }
  async function check(directory, expected) {
    const s = await snapshot(directory);
    if (s.preferenceError) throw fail("INVALID", s.preferenceError);
    if (s.preferences.revision !== expected)
      throw fail("CONFLICT", "Stored data changed");
    return s;
  }
  const api = {
    root: path.join(".holi", "news"),
    observeListings: (articles, sources, timestamp) =>
      serialized(() =>
        withDirectory(async (directory) => {
          if (!iso(timestamp)) throw fail("INVALID", "Invalid observation time");
          const saved = await readFileJson(directory, "listing-seen.local.json", []);
          if (
            !Array.isArray(saved) ||
            saved.length > 5000 ||
            saved.some(
              (row) =>
                !exact(row, ["key", "at"]) || !text(row.key, 100) || !iso(row.at),
            )
          )
            throw fail("INVALID", "Invalid listing observation data");
          const known = new Map(saved.map((row) => [row.key, row.at]));
          const listingIds = new Set(
            sources
              .filter((source) => source.kind === "listing")
              .map((source) => source.id),
          );
          const result = articles.map((item) => {
            if (!listingIds.has(item.sourceId)) return item;
            const key = item.sourceId + ":" + item.id;
            if (!known.has(key)) known.set(key, timestamp);
            return { ...item, discoveredAt: known.get(key) };
          });
          await atomic(
            directory,
            "listing-seen.local.json",
            Array.from(known, ([key, at]) => ({ key, at })).slice(-5000),
          );
          return result;
        }),
      ),
    read: () => withDirectory(snapshot),
    writePreferences: (expected, value) =>
      serialized(() =>
        withDirectory(async (directory) => {
          if (!validPreferences(value)) throw fail("INVALID", "Invalid preferences");
          value = normalizePreferences(value);
          await check(directory, expected);
          await atomic(
            directory,
            "preferences.local.json",
            { value, revision: randomUUID() },
            undefined,
            expected,
          );
          return snapshot(directory);
        }),
      ),
    writeFeedback: (value, expected) =>
      serialized(() =>
        withDirectory(async (directory) => {
          if (!validFeedback(value)) throw fail("INVALID", "Invalid feedback");
          await check(directory, expected);
          await atomic(directory, "feedback.local.json", value, undefined, expected);
          return snapshot(directory);
        }),
      ),
    writeEdition: (value, { expectedRevision } = {}) =>
      serialized(() =>
        withDirectory(async (directory) => {
          if (!validEdition(value)) throw fail("INVALID", "Invalid edition");
          if (expectedRevision !== undefined) await check(directory, expectedRevision);
          await atomic(
            directory,
            "edition.local.json",
            value,
            undefined,
            expectedRevision,
          );
          return snapshot(directory);
        }),
      ),
    writeAttempt: (value) =>
      serialized(() =>
        withDirectory(async (directory) => {
          if (!validAttempt(value)) throw fail("INVALID", "Invalid attempt");
          await atomic(directory, "attempt.local.json", value);
        }),
      ),
    artifactPath(kind, id) {
      if (
        !["input", "result"].includes(kind) ||
        typeof id !== "string" ||
        !(UUID.test(id) || HASH.test(id))
      )
        throw fail("INVALID", "Invalid artifact identifier");
      return path.join(".holi", "news", `${kind}-${id}.local.json`);
    },
    readArtifact: async (kind, id) =>
      withDirectory((directory) =>
        readFileJson(directory, path.basename(api.artifactPath(kind, id)), null),
      ),
    writeArtifact: (kind, id, value) =>
      serialized(() =>
        withDirectory(async (directory) => {
          const name = path.basename(api.artifactPath(kind, id)),
            max = maximum(name),
            next = Buffer.from(JSON.stringify(value));
          if (next.length > max) throw fail("INVALID", "Artifact too large");
          if (kind === "input") {
            const current = await raw(directory, name);
            if (current) {
              if (!current.equals(next))
                throw fail("CONFLICT", "Artifact already exists");
              return;
            }
          }
          await atomic(directory, name, value, max);
        }),
      ),
  };
  return api;
}
