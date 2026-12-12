# 0006: Ground and preserve editorial curation

- Status: Accepted
- Date: 2026-12-11

## Context

Feeds and listings can provide genuine titles and links without excerpts. Requiring a nonempty verbatim excerpt makes curation impossible when all excerpts are empty. Source-balanced selection also re-sorted the agent’s choices during publication and reads, displacing its lead story.

## Options considered

- Drop title-only items: discards genuine updates and can leave no selectable stories.
- Fetch extra pages or generate summaries: adds network work or invented text beyond the existing extractive-curation contract.
- Permit empty excerpts only where source text is absent and preserve editorial order.

## Decision

Title-only candidates may have empty excerpts. Otherwise output must be a nonempty contiguous substring of the input excerpt, at most 600 characters. Binding, identity, ownership and grounded-text checks remain intact. Missing text never authorizes invented content.

The agent ranks collected evidence by importance, relevance to source requests, novelty and recency. Its first choice is the large lead story. Publication, reopening and live feedback retain relative editorial order while applying dismissal, deduplication and topic preferences. Source fallback retains recent-first source rotation.

## Consequences

Headline-only sources can produce a valid curated edition without fabricated summaries. Sparse input limits editorial judgment: curation does not browse for missing context or promise independent fact-checking. Existing result artifacts are not rewritten; an already rejected result requires a fresh refresh with the corrected contract.

Regression coverage exercises publication, reopening and feedback, not just an isolated ordering helper.
