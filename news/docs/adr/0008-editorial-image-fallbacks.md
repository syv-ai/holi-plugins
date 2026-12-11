# 0008: Prefer publisher pictures and use editorial covers as fallback

- Status: Accepted
- Date: 2026-12-11

## Context

Some stories have no usable thumbnail, while a single empty panel does not help readers
recognize individual stories. Publisher images can also be absent, malformed or
unavailable even when a feed or article provides alternate candidates.

## Decision

Try a bounded set of supplied feed/listing and publisher article image candidates in
sequence. A valid supplied candidate succeeds without fetching the article page. If it
fails, bounded article discovery can supply alternatives. Existing public HTTPS,
redirect/DNS pinning, response-size, raster type, dimension, pixel, request ownership,
and same-origin media constraints remain in force. Do not fetch generic site chrome or
run publisher scripts.

When no candidate is usable, show a local typographic cover using the publisher name and
headline, with stable per-story decorative variation. It is an editorial placeholder,
not a claim that the design depicts the reported event. No external image service, stock
photography or generated news photography is used.

This supersedes only the empty thumbnail treatment described in ADR 0002. Its
extraction, transport, image validation, caching and lifecycle constraints remain
active.

## Consequences

Readers can distinguish stories with unavailable pictures without mistaking decoration
for documentary evidence. Some publishers expose only pictures behind client-side
rendering or restrictions; these remain unavailable and use the local cover. Candidate
retrieval is finite and does not crawl galleries or bypass access controls.
