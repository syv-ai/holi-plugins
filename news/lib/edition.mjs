export function selectEdition(articles, preferences, dismissed = []) {
  const blocked = new Set(dismissed), seen = new Set(), groups = new Map();
  for (const article of articles) {
    if (blocked.has(article.id) || seen.has(article.id) || preferences.topics[article.topic] === 'hide') continue;
    seen.add(article.id);
    const list = groups.get(article.source) ?? []; list.push(article); groups.set(article.source, list);
  }
  for (const list of groups.values()) list.sort((a, b) => (Date.parse(b.publishedAt ?? '') || 0) - (Date.parse(a.publishedAt ?? '') || 0) || a.id.localeCompare(b.id));
  const output = [];
  while (output.length < preferences.editionSize) {
    let changed = false;
    for (const items of groups.values()) {
      const item = items.shift(); if (!item) continue;
      if (preferences.topics[item.topic] === 'less' && output.filter(a => a.topic === item.topic).length >= 1) { continue; }
      output.push(item); changed = true; if (output.length === preferences.editionSize) break;
    }
    if (!changed) break;
  }
  return output;
}
