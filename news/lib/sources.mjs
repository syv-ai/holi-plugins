import { parseDocument } from 'htmlparser2';
import { createHash } from 'node:crypto';

export function createSourceReader({ lookup = async host => (await import('node:dns/promises')).lookup(host, { all: true }), request, now = () => Date.now() } = {}) {
  return { async collect(sources, { signal } = {}) {
    const articles = [], warnings = [];
    for (const source of sources.slice(0, 20)) {
      try {
        const url = new URL(source.url);
        if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) throw new Error('Only public HTTPS sources are allowed');
        const addresses = await lookup(url.hostname);
        if (!addresses.length || addresses.some(a => !isPublic(a.address))) throw new Error('Non-public address refused');
        const response = await (request ?? pinnedRequest)(url, addresses, signal);
        const type = response.headers.get('content-type') ?? '';
        const text = await boundedText(response, 1024 * 1024, signal);
        const items = source.kind === 'page' ? [pageItem(url, text, source)] : parseFeed(text, url, source, type);
        articles.push(...items.slice(0, 120 - articles.length));
      } catch (error) { warnings.push(`${source.label}: ${error.message}`); }
      if (articles.length >= 120) break;
    }
    return { articles: articles.slice(0, 120), warnings, fetchedAt: new Date(now()).toISOString() };
  } };
}
function isPublic(address) {
  const ipaddr = requireIpaddr();
  const addr = ipaddr.parse(address);
  return addr.range() === 'unicast' && !(addr.kind() === 'ipv6' && addr.isIPv4MappedAddress());
}
function requireIpaddr() { return ipaddr; }
import ipaddr from 'ipaddr.js';

async function pinnedRequest(url, addresses, signal) {
  const { request } = await import('node:https');
  const address = addresses[0];
  return new Promise((resolve, reject) => {
    const req = request(url, { servername: url.hostname, headers: { 'user-agent': 'Holi News/0.1', accept: 'application/rss+xml, application/atom+xml, application/xml, text/html' }, lookup: (_host, _opts, cb) => cb(null, address.address, address.family), signal, timeout: 10000 }, resolve);
    req.on('timeout', () => req.destroy(new Error('Source timed out')));
    req.on('error', reject); req.end();
  });
}
async function boundedText(response, limit, signal) {
  const chunks = []; let size = 0;
  for await (const chunk of response) { if (signal?.aborted) throw new Error('Collection cancelled'); size += chunk.length; if (size > limit) throw new Error('Source response too large'); chunks.push(chunk); }
  return Buffer.concat(chunks).toString('utf8');
}
function plain(node) {
  if (!node || node.type === 'script' || node.type === 'style') return '';
  if (node.type === 'text') return node.data;
  return (node.children ?? []).map(plain).join(' ');
}
function pageItem(url, text, source) {
  const tree = parseDocument(text); const titleNode = find(tree, 'title');
  const title = plain(titleNode).replace(/\s+/g, ' ').trim() || source.label;
  return article(url.href, title, source, plain(tree).replace(/\s+/g, ' ').trim().slice(0, 3000), null);
}
function find(node, name) { if (node?.name === name) return node; for (const c of node?.children ?? []) { const got = find(c, name); if (got) return got; } return null; }
function parseFeed(text, base, source) {
  const tree = parseDocument(text); const candidates = [];
  const walk = node => { if (['item', 'entry'].includes(node.name)) candidates.push(node); for (const child of node.children ?? []) walk(child); };
  walk(tree);
  return candidates.map(node => {
    const get = name => find(node, name);
    const title = plain(get('title')).replace(/\s+/g, ' ').trim();
    const linkNode = get('link'); const href = linkNode?.attribs?.href ?? plain(linkNode).trim();
    const url = new URL(href || base.href, base).href;
    const dateText = plain(get('pubdate') ?? get('published') ?? get('updated')).trim();
    const date = dateText && Number.isFinite(Date.parse(dateText)) ? new Date(dateText).toISOString() : null;
    return article(url, title, source, plain(get('description') ?? get('summary') ?? get('content')).replace(/\s+/g, ' ').trim().slice(0, 3000), date);
  }).filter(a => a.title && a.url.startsWith('https://'));
}
function article(url, title, source, excerpt, publishedAt) {
  return { id: createHash('sha256').update(url).digest('hex').slice(0, 24), title: title.slice(0, 300), url, source: source.label, topic: source.topic, publishedAt, excerpt };
}
