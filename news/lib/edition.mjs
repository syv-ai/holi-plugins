export function selectRankedEdition(articles, preferences, dismissed = []) {
  const blocked = new Set(dismissed),
    seen = new Set(),
    topics = new Set(),
    output = [];
  for (const article of articles) {
    if (output.length >= preferences.editionSize) break;
    if (
      blocked.has(article.id) ||
      seen.has(article.id) ||
      preferences.topics[article.topic] === "hide" ||
      (preferences.topics[article.topic] === "less" && topics.has(article.topic))
    )
      continue;
    seen.add(article.id);
    topics.add(article.topic);
    output.push(article);
  }
  return output;
}

export function selectEdition(articles, preferences, dismissed = []) {
  const blocked = new Set(dismissed),
    seen = new Set(),
    groups = new Map();
  const newest = (a, b) => {
    const difference =
      (Date.parse(b.discoveredAt ?? b.publishedAt ?? "") || 0) -
      (Date.parse(a.discoveredAt ?? a.publishedAt ?? "") || 0);
    if (difference) return difference;
    if (a.discoveredAt && b.discoveredAt && a.sourceId === b.sourceId) return 0;
    return a.id.localeCompare(b.id);
  };
  for (const article of [...articles].sort(newest)) {
    if (
      blocked.has(article.id) ||
      seen.has(article.id) ||
      preferences.topics[article.topic] === "hide"
    )
      continue;
    seen.add(article.id);
    const key = article.sourceId ?? article.source;
    const list = groups.get(key) ?? [];
    list.push(article);
    groups.set(key, list);
  }
  const output = [],
    counts = new Map();
  while (output.length < preferences.editionSize) {
    let changed = false;
    for (const items of groups.values()) {
      let item;
      while (items.length) {
        const candidate = items.shift();
        if (
          preferences.topics[candidate.topic] === "less" &&
          counts.has(candidate.topic)
        )
          continue;
        item = candidate;
        break;
      }
      if (!item) continue;
      output.push(item);
      counts.set(item.topic, (counts.get(item.topic) ?? 0) + 1);
      changed = true;
      if (output.length === preferences.editionSize) break;
    }
    if (!changed) break;
  }
  return output;
}
