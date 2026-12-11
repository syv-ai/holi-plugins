export function selectRankedEdition(articles, preferences, dismissed = []) {
  const blocked = new Set(dismissed),
    seen = new Set(),
    output = [];
  for (const article of articles) {
    if (output.length >= preferences.editionSize) break;
    if (blocked.has(article.id) || seen.has(article.id)) continue;
    seen.add(article.id);
    output.push(article);
  }
  return output;
}

export function selectEdition(
  articles,
  preferences,
  dismissed = [],
  { at = new Date().toISOString(), exposures = [] } = {},
) {
  const blocked = new Set(dismissed),
    seen = new Set(),
    groups = new Map();
  const exposed = new Set(exposures.map((row) => row.articleId));
  const time = (article) => {
    const published = Date.parse(article.publishedAt);
    return Number.isFinite(published) && published <= Date.parse(at)
      ? published
      : Date.parse(article.discoveredAt ?? "") || 0;
  };
  const newest = (a, b) => {
    const difference = time(b) - time(a);
    if (Math.abs(difference) < 3600000 && exposed.has(a.id) !== exposed.has(b.id))
      return Number(exposed.has(a.id)) - Number(exposed.has(b.id));
    if (difference) return difference;
    if (a.discoveredAt && b.discoveredAt && a.sourceId === b.sourceId) return 0;
    return a.id.localeCompare(b.id);
  };
  for (const article of [...articles].sort(newest)) {
    if (blocked.has(article.id) || seen.has(article.id)) continue;
    seen.add(article.id);
    const key = article.sourceId ?? article.source;
    const list = groups.get(key) ?? [];
    list.push(article);
    groups.set(key, list);
  }
  const output = [];
  while (output.length < Math.min(120, preferences.editionSize)) {
    let changed = false;
    for (const items of groups.values()) {
      const item = items.shift();
      if (!item) continue;
      output.push(item);
      changed = true;
      if (output.length === Math.min(120, preferences.editionSize)) break;
    }
    if (!changed) break;
  }
  return output;
}
