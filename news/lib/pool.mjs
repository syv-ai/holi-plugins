import { createHash } from "node:crypto";
import { validArticle, validTimestamp as iso } from "./articles.mjs";

const exact = (value, fields) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  fields.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).length === fields.length;
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
const uuid = (value) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );

const hour = 3600000;
const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function recipeKey(source) {
  return hash([
    source.id,
    source.url,
    source.kind,
    Object.entries(source.selectors ?? {}).sort(([a], [b]) => order(a, b)),
  ]);
}

function identity(source, articleId) {
  return hash([recipeKey(source), articleId]);
}

function effectiveTime(article, observation, at) {
  const published = Date.parse(article.publishedAt);
  return Number.isFinite(published) && published <= at
    ? published
    : Date.parse(observation.firstObservedAt);
}

function owned(source, sources) {
  return sources.find((current) => recipeKey(current) === recipeKey(source));
}

function fairRecords(records, observations, sources, at) {
  const known = new Map(observations.map((row) => [row.key, row]));
  const groups = new Map();
  for (const record of records) {
    const source = owned(record.source, sources);
    const observation = known.get(identity(record.source, record.article.id));
    if (!source || !observation) continue;
    const time = effectiveTime(record.article, observation, at);
    const age = Math.max(0, at - time);
    if (age >= 72 * hour) continue;
    const key = `${source.id}:${Math.floor(age / (24 * hour))}`;
    const group = groups.get(key) ?? [];
    group.push({
      article: {
        ...record.article,
        source: source.label,
        discoveredAt: observation.firstObservedAt,
      },
      source,
      time,
    });
    groups.set(key, group);
  }
  const queues = [...groups]
    .sort(([a], [b]) => order(a, b))
    .map(([, group]) =>
      group.sort((a, b) => b.time - a.time || order(a.article.id, b.article.id)),
    );
  const output = [];
  let bytes = 2;
  for (let index = 0; queues.some((group) => index < group.length); index++) {
    for (const group of queues) {
      const item = group[index];
      if (!item) continue;
      const record = { article: item.article, source: item.source };
      const size = Buffer.byteLength(JSON.stringify(record)) + (output.length ? 1 : 0);
      if (bytes + size > 4 * 1024 * 1024) continue;
      output.push(record);
      bytes += size;
      if (output.length === 1000) return output;
    }
  }
  return output;
}

export function preparePool(pool, sources, at) {
  return {
    articles: fairRecords(pool.records, pool.observations, sources, Date.parse(at)).map(
      ({ article }) => article,
    ),
    observations: structuredClone(pool.observations),
  };
}

export function mergePool(pool, articles, sourceSnapshot, sources, at) {
  const known = new Map(pool.observations.map((row) => [row.key, { ...row }]));
  const records = new Map(
    pool.records.map((record) => [identity(record.source, record.article.id), record]),
  );
  for (const article of articles) {
    const source = sourceSnapshot.find(
      (source) => source.id === article.sourceId && source.label === article.source,
    );
    if (!source || !owned(source, sources)) continue;
    const key = identity(source, article.id);
    const observation = known.get(key) ?? {
      key,
      sourceId: source.id,
      articleId: article.id,
      recipeKey: recipeKey(source),
      firstObservedAt: at,
      lastObservedAt: at,
    };
    if (Date.parse(at) > Date.parse(observation.lastObservedAt))
      observation.lastObservedAt = at;
    known.set(key, observation);
    records.set(key, { article, source });
  }
  const retained = fairRecords(
    [...records.values()],
    [...known.values()],
    sources,
    Date.parse(at),
  );
  const retainedKeys = new Set(
    retained.map((record) => identity(record.source, record.article.id)),
  );
  const observations = [...known.values()]
    .sort(
      (a, b) =>
        Number(retainedKeys.has(b.key)) - Number(retainedKeys.has(a.key)) ||
        Date.parse(b.lastObservedAt) - Date.parse(a.lastObservedAt) ||
        order(a.key, b.key),
    )
    .slice(0, 5000);
  return { version: 1, records: retained, observations };
}

export function seedPool(edition, listingObservations, sources, at) {
  const pool = { version: 1, records: [], observations: [] };
  for (const article of edition?.stories ?? []) {
    const source = edition.sources?.find(
      (source) => source.id === article.sourceId && source.label === article.source,
    );
    if (!source || !owned(source, sources)) continue;
    const legacy =
      source.kind === "listing"
        ? listingObservations.find((row) => row.key === `${source.id}:${article.id}`)
            ?.at
        : undefined;
    const firstObservedAt = [article.discoveredAt, legacy, edition.generatedAt]
      .filter((value) => value && Date.parse(value) <= Date.parse(at))
      .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    if (!firstObservedAt) continue;
    pool.records.push({ article, source });
    pool.observations.push({
      key: identity(source, article.id),
      sourceId: source.id,
      articleId: article.id,
      recipeKey: recipeKey(source),
      firstObservedAt,
      lastObservedAt: firstObservedAt,
    });
  }
  return mergePool(pool, [], [], sources, at);
}

export function validPool(value, validSource) {
  if (
    !exact(value, ["version", "records", "observations"]) ||
    value.version !== 1 ||
    !Array.isArray(value.records) ||
    value.records.length > 1000 ||
    Buffer.byteLength(JSON.stringify(value.records)) > 4 * 1024 * 1024 ||
    !Array.isArray(value.observations) ||
    value.observations.length > 5000
  )
    return false;
  const known = new Map();
  for (const row of value.observations) {
    if (
      !exact(row, [
        "key",
        "sourceId",
        "articleId",
        "recipeKey",
        "firstObservedAt",
        "lastObservedAt",
      ]) ||
      !digest(row.key) ||
      !digest(row.recipeKey) ||
      !uuid(row.sourceId) ||
      typeof row.articleId !== "string" ||
      !row.articleId ||
      row.articleId.length > 256 ||
      !iso(row.firstObservedAt) ||
      !iso(row.lastObservedAt) ||
      Date.parse(row.firstObservedAt) > Date.parse(row.lastObservedAt) ||
      row.key !== hash([row.recipeKey, row.articleId]) ||
      known.has(row.key)
    )
      return false;
    known.set(row.key, row);
  }
  const records = new Set();
  return value.records.every((record) => {
    if (
      !exact(record, ["article", "source"]) ||
      !validSource(record.source) ||
      !validArticle(record.article) ||
      record.article.sourceId !== record.source.id ||
      record.article.source !== record.source.label
    )
      return false;
    const key = identity(record.source, record.article.id);
    const observation = known.get(key);
    if (!observation || observation.sourceId !== record.source.id || records.has(key))
      return false;
    records.add(key);
    return true;
  });
}
