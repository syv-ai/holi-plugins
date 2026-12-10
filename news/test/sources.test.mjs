import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createSourceReader } from '../lib/sources.mjs';

const source = { id: 'one', url: 'https://news.example/blog', kind: 'feed', label: 'News', topic: 'world' };
const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
function response(body, type = 'application/rss+xml') {
  return Object.assign(Readable.from([Buffer.from(body)]), { statusCode: 200, headers: { 'content-type': type } });
}
function readerFor(handler, options = {}) {
  return createSourceReader({ lookup: publicDns, request: async (url, addresses, context) => handler(url, addresses, context), ...options });
}

test('collects RSS and Atom articles with safe stable links and null missing dates', async () => {
  const feed = `<?xml version="1.0"?><rss><channel><item><title>A &amp; B</title><link>https://news.example/a#part</link><description><![CDATA[<p>Useful <b>story</b></p>]]></description></item></channel></rss>`;
  const rss = await readerFor(() => response(feed)).collect([source]);
  assert.equal(rss.articles[0].title, 'A & B');
  assert.equal(rss.articles[0].url, 'https://news.example/a');
  assert.equal(rss.articles[0].publishedAt, null);
  assert.match(rss.articles[0].excerpt, /Useful story/);
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Atom</title><link href="/atom"/><updated>2024-01-02T03:04:05Z</updated><content>Text</content></entry></feed>`;
  const result = await readerFor(() => response(atom, 'application/atom+xml')).collect([source]);
  assert.equal(result.articles[0].url, 'https://news.example/atom');
  assert.equal(result.articles[0].publishedAt, '2024-01-02T03:04:05.000Z');
});

test('auto discovers one feed from HTML and page collection excludes navigation and scripts', async () => {
  const requests = [];
  const reader = readerFor(url => {
    requests.push(url.href);
    if (url.pathname === '/blog') return response('<html><head><link rel="alternate" type="application/rss+xml" href="/feed"></head></html>', 'text/html');
    return response('<rss><item><title>Discovered</title><link>https://news.example/story</link></item></rss>');
  });
  const found = await reader.collect([{ ...source, kind: 'auto' }]);
  assert.equal(found.articles[0].title, 'Discovered');
  assert.deepEqual(requests, ['https://news.example/blog', 'https://news.example/feed']);
  const page = await readerFor(() => response('<html><head><title>Page title</title></head><body><nav>Navigation</nav><script>secret()</script><p>Plain story</p></body></html>', 'text/html')).collect([{ ...source, kind: 'page' }]);
  assert.match(page.articles[0].excerpt, /Plain story/);
  assert.doesNotMatch(page.articles[0].excerpt, /Navigation|secret/);
  assert.equal(page.articles[0].publishedAt, null);
});

test('rejects unsafe URLs and mixed private DNS, and revalidates redirects', async () => {
  const unsafe = await readerFor(() => assert.fail('must not fetch')).collect([{ ...source, url: 'https://user:pass@news.example/path' }]);
  assert.equal(unsafe.articles.length, 0);
  const mixed = await createSourceReader({ lookup: async () => [{ address: '93.184.216.34' }, { address: '127.0.0.1' }], request: () => assert.fail('must not fetch') }).collect([source]);
  assert.equal(mixed.articles.length, 0);
  const redirect = await readerFor(url => Object.assign(Readable.from([]), { statusCode: 302, headers: { location: 'http://127.0.0.1/private' } })).collect([source]);
  assert.equal(redirect.articles.length, 0);
});

test('enforces response and candidate limits while retaining partial source failures', async () => {
  const reader = readerFor(url => {
    if (url.pathname === '/bad') throw new Error('offline');
    return response('<rss><item><title>One</title><link>/story</link></item><item><title>Duplicate</title><link>/story#part</link></item></rss>');
  });
  const result = await reader.collect([{ ...source, url: 'https://news.example/bad' }, source]);
  assert.equal(result.articles.length, 1);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /News/);
  const large = await readerFor(() => response('x'.repeat(1024 * 1024 + 1))).collect([source]);
  assert.equal(large.articles.length, 0);
  assert.equal(large.warnings.length, 1);
});
