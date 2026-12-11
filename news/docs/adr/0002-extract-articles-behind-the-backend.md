# 0002: Extract articles and proxy pictures behind the backend

- Status: Superseded for the News reading UI by [ADR 0007](0007-use-original-pages-and-soft-interest-feedback.md); backend thumbnail extraction and transport constraints remain in force.
- Date: 2026-12-10

## Context

Readers need publisher pictures and a consistent article view without loading a
publisher’s scripts, frames, styles, or tracking resources in Holi’s browser.

## Options considered

- Open original sites only: simple, but not a uniform reading experience.
- Embed publisher HTML or sanitize it for browser insertion: preserves more formatting,
  but creates a larger browser attack surface and resource-loading policy.
- Extract structured text in Node and proxy bounded raster pictures: a smaller browser
  interface, at the cost of imperfect extraction and additional backend dependencies.

## Decision

Use Mozilla Readability with JSDOM in the backend. Scripts and resource loading are not
enabled. Strip active and unrelated elements, and serialize a bounded set of text blocks
rather than sending publisher HTML to the renderer. The renderer creates its own
elements and assigns textContent; headings, paragraphs, quotations and lists share News
typography. Explicit publisher access restrictions produce an excerpt-only fallback, not
an attempt to bypass access controls. Open original is always available.

Article and image requests accept current, non-dismissed edition IDs only, never
arbitrary browser-provided URLs. The existing public-HTTPS transport revalidates every
redirect and resolved address and pins requests to vetted addresses. It sends no
publisher cookies, authentication headers, or Holi credentials. Article HTML is bounded
to 1 MiB and pictures to 2 MiB. Only JPEG, PNG, GIF and WebP with matching detected
raster type, useful dimensions and at most 12 million pixels are returned. SVG and
remote browser resources remain disallowed; CSP permits same-origin pictures only.

Pictures come from article social metadata, with the extracted article’s first image as
a fallback. Pictures show a shimmer while loading and a quiet empty state if
unavailable, retaining the image area’s dimensions. Unchanged status polls preserve
loaded pictures rather than restarting their loading state. The reader uses the same
cached extraction as the thumbnail, with at most three active retrievals and 24 queued
retrievals. Fifteen-minute process-local caches hold at most 24 extracted articles and
16 pictures. Closing the server aborts owned retrievals. No article archive or
additional vault files are created.

## Consequences

Pictures cause public article and image requests while edition cards become visible.
Publishers and image hosts see these backend requests and the machine’s IP address;
proxying is not anonymity. Network failures, oversized pages, paywalls and client-only
sites may require Open original. The reader does not run JavaScript, authenticate to
publishers, embed media, or reproduce every original layout or inline image.

Readability, JSDOM and the raster dimension detector are pinned production dependencies.
Tests exercise extraction, inert rendering, image rejection, request scoping and
shutdown through their public interfaces.
