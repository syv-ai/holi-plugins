import { createStorage } from "./storage.mjs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { publicSourceUrl } from "./sources.mjs";
import { validSelectors } from "./listings.mjs";
import { validArticle, validDay as day, validTimestamp as iso } from "./articles.mjs";
import { recipeKey, preparePool, mergePool, seedPool, validPool } from "./pool.mjs";

const defaults = { sources: [], editionSize: 20 };
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{16,64}$/i;
const limits = {
  "preferences.local.json": 65536,
  "feedback.local.json": 65536,
  "edition.local.json": 524288,
  "attempt.local.json": 65536,
  "auto.local.json": 4096,
  "listing-seen.local.json": 524288,
  "pool.local.json": 8 * 1024 * 1024,
  "visits.local.json": 2 * 1024 * 1024,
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
      ["sources", "sourceRevision", "curationAttemptId", "automaticAttemptId"],
    ) ||
    (Object.hasOwn(v, "sources") &&
      !validPreferences({ sources: v.sources, editionSize: 6, topics: {} })) ||
    (Object.hasOwn(v, "sourceRevision") && !digest(v.sourceRevision)) ||
    (v.curationAttemptId !== undefined &&
      (typeof v.curationAttemptId !== "string" || !UUID.test(v.curationAttemptId))) ||
    (v.automaticAttemptId !== undefined &&
      (typeof v.automaticAttemptId !== "string" || !UUID.test(v.automaticAttemptId))) ||
    !day(v.day) ||
    !["source", "agent"].includes(v.mode) ||
    !iso(v.generatedAt) ||
    !Array.isArray(v.stories) ||
    v.stories.length > 120
  )
    return false;
  const ids = new Set();
  return v.stories.every((story) => {
    if (!validArticle(story) || ids.has(story.id)) return false;
    if (Object.hasOwn(story, "sourceId")) {
      const owner = v.sources?.find((source) => source.id === story.sourceId);
      if (!owner || owner.label !== story.source) return false;
    }
    ids.add(story.id);
    return true;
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
      (v.purpose === undefined ||
        ["source-setup", "automatic-edition"].includes(v.purpose)) &&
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

function validAutomatic(value) {
  return (
    exact(value, ["version", "lastGeneratedDay", "lastGeneratedAt", "reservation"]) &&
    value.version === 1 &&
    ((value.lastGeneratedDay === null && value.lastGeneratedAt === null) ||
      (day(value.lastGeneratedDay) && iso(value.lastGeneratedAt))) &&
    (value.reservation === null ||
      (exact(value.reservation, ["day", "id"]) &&
        day(value.reservation.day) &&
        typeof value.reservation.id === "string" &&
        UUID.test(value.reservation.id)))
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
  async function editionKey(directory) {
    const data = await raw(directory, "edition.local.json");
    return data === null ? null : createHash("sha256").update(data).digest("hex");
  }
  async function atomic(
    directory,
    name,
    value,
    max = maximum(name),
    expected,
    expectedEditionKey,
    beforeCommit,
  ) {
    const data = Buffer.from(JSON.stringify(value));
    if (data.length > max) throw fail("INVALID", "Stored data is too large");
    await directory.replace(
      name,
      data,
      max,
      async () => {
        if (expected !== undefined && (await revision(directory)) !== expected)
          throw fail("CONFLICT", "Stored data changed");
        if (
          expectedEditionKey !== undefined &&
          (await editionKey(directory)) !== expectedEditionKey
        )
          throw fail("CONFLICT", "Saved edition changed");
      },
      beforeCommit,
    );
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
      savedEditionKey = null,
      attempt = null;
    try {
      const editionRaw = await raw(directory, "edition.local.json");
      edition = editionRaw === null ? null : JSON.parse(editionRaw);
      if (!validEdition(edition)) throw Error();
      savedEditionKey =
        editionRaw === null
          ? null
          : createHash("sha256").update(editionRaw).digest("hex");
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
      editionKey: savedEditionKey,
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
  const validListingObservations = (rows) =>
    Array.isArray(rows) &&
    rows.length <= 5000 &&
    rows.every((row) => exact(row, ["key", "at"]) && text(row.key, 100) && iso(row.at));
  async function loadPool(directory, state, at) {
    try {
      const data = await raw(directory, "pool.local.json");
      if (data !== null) {
        const stored = JSON.parse(data);
        if (!validPool(stored, validSource)) throw Error();
        return stored;
      }
      const legacy = await readFileJson(directory, "listing-seen.local.json", []);
      if (!validListingObservations(legacy)) throw Error();
      return seedPool(state.edition, legacy, state.preferences.value.sources, at);
    } catch (error) {
      throw fail(error.code ?? "INVALID", "Pool data is invalid or unsafe");
    }
  }
  const validVisits = (value) => {
    if (
      !exact(value, ["version", "visits", "exposures"]) ||
      value.version !== 1 ||
      !Array.isArray(value.visits) ||
      value.visits.length > 32 ||
      !Array.isArray(value.exposures) ||
      value.exposures.length > 5000
    )
      return false;
    const visits = new Set(),
      articles = new Set();
    let latest = -Infinity;
    for (const row of value.visits) {
      if (
        !exact(row, ["visitId", "at", "previousVisitAt"]) ||
        typeof row.visitId !== "string" ||
        !UUID.test(row.visitId) ||
        visits.has(row.visitId) ||
        !iso(row.at) ||
        Date.parse(row.at) < latest ||
        !(
          row.previousVisitAt === null ||
          (iso(row.previousVisitAt) &&
            Date.parse(row.previousVisitAt) <= Date.parse(row.at))
        )
      )
        return false;
      visits.add(row.visitId);
      latest = Date.parse(row.at);
    }
    for (const row of value.exposures) {
      if (
        !exact(row, ["articleId", "at"]) ||
        !text(row.articleId, 256) ||
        !row.articleId ||
        !iso(row.at) ||
        articles.has(row.articleId)
      )
        return false;
      articles.add(row.articleId);
    }
    return true;
  };
  async function loadVisits(directory) {
    try {
      const data = await raw(directory, "visits.local.json");
      if (data === null) return { version: 1, visits: [], exposures: [] };
      const value = JSON.parse(data);
      if (!validVisits(value)) throw Error();
      return value;
    } catch (error) {
      throw fail(error.code ?? "INVALID", "Visit data is invalid or unsafe");
    }
  }
  function recentExposures(exposures, at) {
    return exposures.filter(
      (row) =>
        Date.parse(at) - Date.parse(row.at) < 72 * 3600000 &&
        Date.parse(row.at) <= Date.parse(at),
    );
  }
  async function automatic(directory) {
    try {
      const bytes = await raw(directory, "auto.local.json");
      const value =
        bytes === null
          ? {
              version: 1,
              lastGeneratedDay: null,
              lastGeneratedAt: null,
              reservation: null,
            }
          : JSON.parse(bytes.toString("utf8"));
      if (!validAutomatic(value)) throw Error();
      return {
        value,
        key: bytes === null ? null : createHash("sha256").update(bytes).digest("hex"),
      };
    } catch (error) {
      throw fail(error.code ?? "INVALID", "Automatic state is invalid or unsafe");
    }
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
    readAutomatic: () => withDirectory(automatic),
    writeAutomatic: (value, { expectedKey, expectedRevision, beforeCommit } = {}) =>
      serialized(() =>
        withDirectory(async (directory) => {
          if (!validAutomatic(value)) throw fail("INVALID", "Invalid automatic state");
          if (expectedKey === undefined)
            throw fail("INVALID", "Automatic revision required");
          await directory.replace(
            "auto.local.json",
            Buffer.from(JSON.stringify(value)),
            4096,
            async () => {
              if ((await automatic(directory)).key !== expectedKey)
                throw fail("CONFLICT", "Automatic state changed");
              if (
                expectedRevision !== undefined &&
                (await revision(directory)) !== expectedRevision
              )
                throw fail("CONFLICT", "Stored data changed");
            },
            beforeCommit,
          );
          return automatic(directory);
        }),
      ),
    readPool: ({ at = new Date().toISOString() } = {}) =>
      withDirectory(async (directory) => {
        if (!iso(at)) throw fail("INVALID", "Invalid collection time");
        const state = await snapshot(directory);
        if (state.preferenceError) throw fail("INVALID", state.preferenceError);
        return preparePool(
          await loadPool(directory, state, at),
          state.preferences.value.sources,
          at,
        );
      }),
    mergeCollection: (
      { articles, sourceSnapshot, at },
      { expectedRevision, beforeCommit } = {},
    ) =>
      serialized(() =>
        withDirectory(async (directory) => {
          if (
            !iso(at) ||
            !Array.isArray(articles) ||
            !validPreferences({ sources: sourceSnapshot, editionSize: 1 })
          )
            throw fail("INVALID", "Invalid collection");
          const state =
            expectedRevision === undefined
              ? await snapshot(directory)
              : await check(directory, expectedRevision);
          if (state.preferenceError) throw fail("INVALID", state.preferenceError);
          const candidates = articles.filter((article) => {
            const owner = sourceSnapshot.find(
              (source) =>
                source.id === article?.sourceId && source.label === article?.source,
            );
            if (!owner) return false;
            if (!validArticle(article))
              throw fail("INVALID", "Invalid collected article");
            return true;
          });
          const pool = mergePool(
            await loadPool(directory, state, at),
            candidates,
            sourceSnapshot,
            state.preferences.value.sources,
            at,
          );
          await atomic(
            directory,
            "pool.local.json",
            pool,
            undefined,
            expectedRevision ?? state.preferences.revision,
            undefined,
            beforeCommit,
          );
          return preparePool(pool, state.preferences.value.sources, at);
        }),
      ),
    beginVisit: (visitId, at) =>
      serialized(() =>
        withDirectory(async (directory) => {
          if (typeof visitId !== "string" || !UUID.test(visitId) || !iso(at))
            throw fail("INVALID", "Invalid visit");
          const value = await loadVisits(directory);
          const existing = value.visits.find((row) => row.visitId === visitId);
          if (existing) return { visitId, previousVisitAt: existing.previousVisitAt };
          const previousVisitAt = value.visits.at(-1)?.at ?? null;
          if (previousVisitAt !== null && Date.parse(at) < Date.parse(previousVisitAt))
            throw fail("INVALID", "Visit time precedes the latest visit");
          value.visits.push({ visitId, at, previousVisitAt });
          value.visits = value.visits.slice(-32);
          value.exposures = recentExposures(value.exposures, at);
          await atomic(directory, "visits.local.json", value);
          return { visitId, previousVisitAt };
        }),
      ),
    readVisitContext: (visitId, { at = new Date().toISOString(), cutoff } = {}) =>
      withDirectory(async (directory) => {
        if (!iso(at)) throw fail("INVALID", "Invalid context time");
        const value = await loadVisits(directory);
        const visit =
          visitId === undefined
            ? value.visits.at(-1)
            : value.visits.find((row) => row.visitId === visitId);
        if (visitId !== undefined && !visit) throw fail("INVALID", "Unknown visit");
        return {
          previousVisitAt:
            (cutoff === "latest" ? value.visits.at(-1)?.at : visit?.previousVisitAt) ??
            null,
          exposures: recentExposures(value.exposures, at),
        };
      }),
    recordExposure: (
      { visitId, editionKey: expectedEditionKey, articleIds },
      at,
      { expectedRevision } = {},
    ) =>
      serialized(() =>
        withDirectory(async (directory) => {
          if (
            !iso(at) ||
            !Array.isArray(articleIds) ||
            articleIds.length > 120 ||
            new Set(articleIds).size !== articleIds.length ||
            articleIds.some((id) => !text(id, 256) || !id)
          )
            throw fail("INVALID", "Invalid exposure");
          const value = await loadVisits(directory);
          const visit = value.visits.find((row) => row.visitId === visitId);
          if (!visit || Date.parse(at) < Date.parse(visit.at))
            throw fail("INVALID", "Unknown visit or invalid exposure time");
          const state =
            expectedRevision === undefined
              ? await snapshot(directory)
              : await check(directory, expectedRevision);
          if (state.preferenceError) throw fail("INVALID", state.preferenceError);
          if (
            !state.edition ||
            typeof expectedEditionKey !== "string" ||
            state.editionKey !== expectedEditionKey
          )
            throw fail("CONFLICT", "Saved edition changed");
          const eligible = new Set(
            state.edition.stories
              .filter((story) => {
                const owner = state.edition.sources?.find(
                  (source) =>
                    source.id === story.sourceId && source.label === story.source,
                );
                return (
                  owner &&
                  state.preferences.value.sources.some(
                    (source) => recipeKey(source) === recipeKey(owner),
                  ) &&
                  !state.feedback.dismissedArticleIds.includes(story.id)
                );
              })
              .map((story) => story.id),
          );
          if (articleIds.some((id) => !eligible.has(id)))
            throw fail("INVALID", "Unknown or ineligible story");
          const exposures = new Map(
            recentExposures(value.exposures, at).map((row) => [row.articleId, row]),
          );
          for (const articleId of articleIds) {
            const previous = exposures.get(articleId);
            if (!previous || Date.parse(at) > Date.parse(previous.at))
              exposures.set(articleId, { articleId, at });
          }
          value.exposures = [...exposures.values()]
            .sort(
              (a, b) =>
                Date.parse(b.at) - Date.parse(a.at) ||
                a.articleId.localeCompare(b.articleId),
            )
            .slice(0, 5000);
          await atomic(
            directory,
            "visits.local.json",
            value,
            undefined,
            expectedRevision ?? state.preferences.revision,
            expectedEditionKey,
          );
          return {
            previousVisitAt: visit.previousVisitAt,
            exposures: structuredClone(value.exposures),
          };
        }),
      ),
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
    writeEdition: (
      value,
      { expectedRevision, expectedEditionKey, beforeCommit } = {},
    ) =>
      serialized(() =>
        withDirectory(async (directory) => {
          if (!validEdition(value)) throw fail("INVALID", "Invalid edition");
          if (expectedRevision !== undefined) await check(directory, expectedRevision);
          if (
            expectedEditionKey !== undefined &&
            (await editionKey(directory)) !== expectedEditionKey
          )
            throw fail("CONFLICT", "Saved edition changed");
          await atomic(
            directory,
            "edition.local.json",
            value,
            undefined,
            expectedRevision,
            expectedEditionKey,
            beforeCommit,
          );
          return snapshot(directory);
        }),
      ),
    writeAttempt: (value, { expectedRevision, beforeCommit } = {}) =>
      serialized(() =>
        withDirectory(async (directory) => {
          if (!validAttempt(value)) throw fail("INVALID", "Invalid attempt");
          await atomic(
            directory,
            "attempt.local.json",
            value,
            undefined,
            expectedRevision,
            undefined,
            beforeCommit,
          );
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
