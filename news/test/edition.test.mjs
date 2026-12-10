import test from "node:test";
import assert from "node:assert/strict";
import { selectEdition } from "../lib/edition.mjs";

const story = (id, source, topic, publishedAt) => ({ id, source, topic, publishedAt });

test("finite edition rotates sources and honors dismissal and hidden topics", () => {
  const articles = [
    story("a1", "A", "world", "2026-12-10"),
    story("a2", "A", "world", "2026-12-09"),
    story("b1", "B", "hidden", "2026-12-08"),
    story("c1", "C", "science", null),
  ];
  const stories = selectEdition(
    articles,
    { editionSize: 3, topics: { hidden: "hide" } },
    ["a1"],
  );
  assert.deepEqual(
    stories.map((item) => item.id),
    ["a2", "c1"],
  );
});

test("selection skips capped topics until eligible stories fill the edition", () => {
  const articles = [
    story("a", "A", "less", "2026-12-10"),
    story("b", "A", "less", "2026-12-09"),
    story("c", "A", "less", "2026-12-08"),
    story("d", "A", "normal", "2026-12-07"),
    story("e", "B", "less", "2026-12-06"),
    story("f", "B", "normal", "2026-12-05"),
  ];
  assert.deepEqual(
    selectEdition(articles, { editionSize: 3, topics: { less: "less" } }).map(
      (item) => item.id,
    ),
    ["a", "f", "d"],
  );
});

test("newest dates and stable IDs determine source rotation regardless of collection order", () => {
  const articles = [
    story("z", "A", "normal", null),
    story("b", "B", "normal", "2026-12-10"),
    story("a", "A", "normal", "2026-12-10"),
    story("c", "A", "normal", "2026-12-09"),
    story("d", "C", "normal", "2026-12-08"),
  ];
  const preferences = { editionSize: 5, topics: {} };
  assert.deepEqual(
    selectEdition(articles, preferences).map((item) => item.id),
    ["a", "b", "d", "c", "z"],
  );
  assert.deepEqual(
    selectEdition([...articles].reverse(), preferences).map((item) => item.id),
    ["a", "b", "d", "c", "z"],
  );
});

test("duplicates, hidden topics and dismissed IDs cannot consume a finite slot", () => {
  const articles = [
    story("a", "A", "normal", null),
    story("a", "A", "normal", null),
    story("b", "B", "hidden", null),
    story("c", "C", "normal", null),
    story("d", "D", "normal", null),
  ];
  assert.deepEqual(
    selectEdition(articles, { editionSize: 2, topics: { hidden: "hide" } }, ["c"]).map(
      (item) => item.id,
    ),
    ["a", "d"],
  );
});
