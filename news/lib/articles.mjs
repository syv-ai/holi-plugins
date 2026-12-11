import { publicSourceUrl } from "./sources.mjs";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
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
export const validDay = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;
export const validTimestamp = (value) =>
  text(value, 40) &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(
    value,
  ) &&
  validDay(value.slice(0, 10)) &&
  Number.isFinite(Date.parse(value));

export function validArticle(s) {
  if (
    !exact(
      s,
      ["id", "title", "url", "source", "publishedAt", "excerpt"],
      ["sourceId", "imageUrl", "imageUrls", "discoveredAt", "topic"],
    ) ||
    !text(s.id, 256) ||
    !s.id ||
    !text(s.title, 300) ||
    !text(s.source, 100) ||
    !(s.topic === undefined || s.topic === "" || legacyTopic(s.topic)) ||
    !text(s.excerpt, 3000) ||
    !(s.publishedAt === null || validTimestamp(s.publishedAt))
  )
    return false;
  if (
    Object.hasOwn(s, "sourceId") &&
    (typeof s.sourceId !== "string" || !UUID.test(s.sourceId))
  )
    return false;
  if (s.discoveredAt !== undefined && !validTimestamp(s.discoveredAt)) return false;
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
  try {
    return text(s.url, 2048) && Boolean(publicSourceUrl(s.url));
  } catch {
    return false;
  }
}
