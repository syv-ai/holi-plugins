import { createHash } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { parseDocument, Parser } from 'htmlparser2';
import ipaddr from 'ipaddr.js';

const MAX_SOURCES = 20;
const MAX_CANDIDATES = 120;
const MAX_RESPONSE = 1024 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const SOURCE_MS = 10_000;
const TOTAL_MS = 60_000;
const CONCURRENCY = 3;
const ACCEPT = 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html';

export function createSourceReader({ lookup = host => dnsLookup(host, { all: true }), request = requestPinned, now = () => Date.now() } = {}) {
  return { collect: (sources, options = {}) => collect(sources, options) };

  async function collect(sources, { signal } = {}) {
    const articles = [];
    const warnings = [];
    const deadline = now() + TOTAL_MS;
    const state = { bytes: 0 };
    const queue = (Array.isArray(sources) ? sources : []).slice(0, MAX_SOURCES);
    let next = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      while (next < queue.length && articles.length < MAX_CANDIDATES) {
        if (signal?.aborted || now() >= deadline || state.bytes >= MAX_TOTAL) return;
        const source = queue[next++];
        try {
          const found = await collectOne(source, signal, deadline, state);
          articles.push(...found.slice(0, MAX_CANDIDATES - articles.length));
        } catch (error) {
          warnings.push(`${safeLabel(source?.label)}: ${safeMessage(error)}`);
        }
      }
    });
    await withDeadline(Promise.all(workers), deadline, signal, 'Collection timed out');
    return { articles: dedupe(articles).slice(0, MAX_CANDIDATES), warnings };
  }

  async function collectOne(source, signal, deadline, state) {
    const sourceDeadline = Math.min(deadline, now() + SOURCE_MS);
    const initial = normalizeUrl(source?.url);
    const first = await fetchText(initial, signal, sourceDeadline, deadline, state);
    const type = first.type.toLowerCase();
    if (source.kind === 'page') return pageArticles(first.url, first.text, source);
    if (source.kind === 'auto' && type.includes('html')) {
      const feedUrl = discoverFeed(first.url, first.text);
      if (!feedUrl) return pageArticles(first.url, first.text, source);
      const feed = await fetchText(feedUrl, signal, sourceDeadline, deadline, state);
      return parseFeed(feed.text, feed.url, source);
    }
    return parseFeed(first.text, first.url, source);
  }

  async function fetchText(initial, signal, sourceDeadline, totalDeadline, state) {
    let url = initial;
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      const remaining = Math.min(sourceDeadline, totalDeadline) - now();
      if (remaining <= 0) throw new Error('Source timed out');
      const addresses = await withDeadline(Promise.resolve().then(() => lookup(url.hostname)), Math.min(sourceDeadline, totalDeadline), signal, 'DNS lookup timed out');
      if (!Array.isArray(addresses) || addresses.length === 0 || addresses.some(entry => !isPublic(entry.address))) throw new Error('Source host is not public');
      const response = await withDeadline(Promise.resolve().then(() => request(url, addresses, { signal, timeout: remaining })), Math.min(sourceDeadline, totalDeadline), signal, 'Source request timed out', value => value?.destroy?.());
      const status = Number(response.statusCode ?? response.status);
      if (status >= 300 && status < 400) {
        response.resume?.();
        if (redirects === MAX_REDIRECTS) throw new Error('Too many redirects');
        const location = header(response.headers, 'location');
        if (!location) throw new Error('Invalid redirect');
        url = normalizeUrl(location, url);
        continue;
      }
      if (status < 200 || status >= 300) { response.resume?.(); throw new Error('Source returned an unsuccessful response'); }
      const type = header(response.headers, 'content-type');
      if (!/^(text\/html|application\/(?:rss\+xml|atom\+xml|xml)|text\/(?:xml|plain))(?:\s*;|$)/i.test(type)) { response.destroy?.(); throw new Error('Unsupported source content type'); }
      const text = await readBody(response, MAX_RESPONSE, signal, Math.min(sourceDeadline, totalDeadline), state);
      return { text, type, url };
    }
    throw new Error('Too many redirects');
  }
}

async function requestPinned(url, addresses, { signal }) {
  const address = addresses[0];
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      servername: url.hostname, signal, headers: { accept: ACCEPT, 'user-agent': 'Holi News/1.0' },
      lookup: (_host, _options, callback) => callback(null, address.address, address.family)
    }, resolve);
    request.setTimeout(10_000, () => request.destroy(new Error('Source request timed out')));
    request.once('error', reject);
    request.end();
  });
}

function normalizeUrl(value, base) {
  let url;
  try { url = new URL(value, base); } catch { throw new Error('Invalid source URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) throw new Error('Only public HTTPS URLs on the default port are allowed');
  if (url.hostname.endsWith('.') || !url.hostname) throw new Error('Invalid source host');
  if (isIP(url.hostname) && !isPublic(url.hostname)) throw new Error('Source host is not public');
  url.hash = '';
  return url;
}

function isIP(host) { try { ipaddr.parse(host); return true; } catch { return false; } }
function isPublic(host) {
  try {
    const address = ipaddr.parse(host.replace(/^\[|\]$/g, ''));
    if (address.kind() === 'ipv6' && address.isIPv4MappedAddress()) return isPublic(address.toIPv4Address().toString());
    if (address.kind() === 'ipv6' && address.isIPv4CompatibleAddress?.()) return false;
    return address.range() === 'unicast';
  } catch { return false; }
}

async function readBody(response, limit, signal, deadline, state) {
  const chunks = [];
  let size = 0;
  const iterator = response[Symbol.asyncIterator]?.();
  if (!iterator) throw new Error('Invalid source response');
  try {
    while (true) {
      const result = await withDeadline(iterator.next(), deadline, signal, 'Source response timed out', () => response.destroy?.());
      if (result.done) break;
      const chunk = Buffer.from(result.value);
      size += chunk.length;
      state.bytes += chunk.length;
      if (size > limit || state.bytes > MAX_TOTAL) { response.destroy?.(); throw new Error('Source response too large'); }
      chunks.push(chunk);
    }
  } catch (error) { response.destroy?.(); throw error; }
  return Buffer.concat(chunks).toString('utf8');
}

function withDeadline(promise, deadline, signal, message, cancel) {
  if (signal?.aborted) return Promise.reject(new Error('Collection cancelled'));
  let timer;
  let onAbort;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { cancel?.(); reject(new Error(message)); }, Math.max(0, deadline - Date.now()));
    if (signal) { onAbort = () => { cancel?.(); reject(new Error('Collection cancelled')); }; signal.addEventListener('abort', onAbort, { once: true }); }
  });
  return Promise.race([promise, timeout]).finally(() => { clearTimeout(timer); if (onAbort) signal.removeEventListener('abort', onAbort); });
}

function header(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) ?? '';
  const key = Object.keys(headers).find(item => item.toLowerCase() === name);
  const value = key ? headers[key] : '';
  return Array.isArray(value) ? value[0] ?? '' : String(value ?? '');
}
function discoverFeed(base, text) {
  const document = parseDocument(text);
  let found;
  const walk = node => {
    if (found) return;
    if (node.name === 'link' && /^(?:application\/(?:rss|atom)\+xml|application\/xml|text\/xml)(?:\s*;|$)/i.test(node.attribs?.type ?? '') && node.attribs?.href) found = node.attribs.href;
    for (const child of node.children ?? []) walk(child);
  };
  walk(document);
  return found ? normalizeUrl(found, base) : null;
}
function pageArticles(url, text, source) {
  const tree = parseDocument(text);
  const title = textOf(find(tree, 'title')) || source.label || 'Untitled page';
  const body = textOf(tree).slice(0, 3000);
  const links = [];
  const walk = node => { if (node.name === 'a' && node.attribs?.href) links.push(node.attribs.href); for (const child of node.children ?? []) walk(child); };
  walk(tree);
  const items = links.flatMap(link => { try { return [article(normalizeUrl(link, url), title, source, body, null)]; } catch { return []; } });
  return items.length ? items : [article(url, title, source, body, null)];
}
function parseFeed(text, base, source) {
  const document = parseDocument(text, { xmlMode: true, decodeEntities: true });
  const entries = [];
  const walk = node => { if (node.type === 'tag' && ['item', 'entry'].includes(node.name?.toLowerCase())) entries.push(node); for (const child of node.children ?? []) walk(child); };
  walk(document);
  return entries.flatMap(entry => {
    const title = textOf(find(entry, 'title'));
    const linkNode = find(entry, 'link');
    const href = linkNode?.attribs?.href ?? textOf(linkNode);
    if (!title || !href) return [];
    let url;
    try { url = normalizeUrl(href, base); } catch { return []; }
    const dateText = textOf(find(entry, 'pubdate') ?? find(entry, 'published') ?? find(entry, 'updated') ?? find(entry, 'date'));
    const timestamp = dateText && Date.parse(dateText);
    const publishedAt = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
    const content = find(entry, 'encoded') ?? find(entry, 'description') ?? find(entry, 'summary') ?? find(entry, 'content');
    return [article(url, title, source, textOf(content).slice(0, 3000), publishedAt)];
  });
}
function find(node, name) {
  if (!node) return null;
  if (node.name?.toLowerCase() === name.toLowerCase() || node.name?.toLowerCase().endsWith(`:${name.toLowerCase()}`)) return node;
  for (const child of node.children ?? []) { const match = find(child, name); if (match) return match; }
  return null;
}
function textOf(node) {
  if (!node) return '';
  if (node.type === 'script' || node.type === 'style' || ['nav', 'header', 'footer'].includes(node.name?.toLowerCase())) return '';
  if (node.type === 'text' || node.type === 'cdata') return node.data ?? '';
  return (node.children ?? []).map(textOf).join(' ')
    .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}
function article(url, title, source, excerpt, publishedAt) {
  return { id: createHash('sha256').update(url.href).digest('hex').slice(0, 24), title: title.slice(0, 300), url: url.href, source: String(source.label ?? ''), topic: String(source.topic ?? ''), publishedAt, excerpt };
}
function dedupe(articles) { const seen = new Set(); return articles.filter(item => { if (seen.has(item.url)) return false; seen.add(item.url); return true; }); }
function safeLabel(label) { return String(label ?? 'Source').replace(/[\r\n]/g, ' ').slice(0, 80); }
function safeMessage(error) { return String(error?.message ?? 'Source unavailable').replace(/https?:\/\/\S+/gi, '[URL]').replace(/[\r\n]/g, ' ').slice(0, 180); }
