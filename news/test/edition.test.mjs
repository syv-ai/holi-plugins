import test from 'node:test';
import assert from 'node:assert/strict';
import { selectEdition } from '../lib/edition.mjs';

test('finite edition rotates sources and honors dismissal and hidden topics', () => {
  const articles = [
    { id: 'a1', source: 'A', topic: 'world', publishedAt: '2026-12-10', title: 'A' },
    { id: 'a2', source: 'A', topic: 'world', publishedAt: '2026-12-09', title: 'B' },
    { id: 'b1', source: 'B', topic: 'hidden', publishedAt: '2026-12-08', title: 'C' },
    { id: 'c1', source: 'C', topic: 'science', publishedAt: null, title: 'D' }
  ];
  const stories = selectEdition(articles, { editionSize: 3, topics: { hidden: 'hide' } }, ['a1']);
  assert.deepEqual(stories.map(item => item.id), ['a2', 'c1']);
});
