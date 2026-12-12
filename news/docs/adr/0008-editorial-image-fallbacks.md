# 0008: Prefer publisher pictures and use editorial covers as fallback

- Status: Accepted
- Date: 2026-12-11

## Context

Some stories have no usable thumbnail, while a single empty panel does not help readers
recognize individual stories. Publisher images can also be absent, malformed or
unavailable even when a feed or article provides alternate candidates.

## Decision

Use an ordered, normalized, deduplicated collection of at most 24 public HTTPS
image URLs, each at most 2,048 characters. Try supplied feed/listing images first;
only after these fail discover article candidates, retaining the same attempted set
and a single maximum of eight candidate picture retrievals in total. Exhausting the
budget stops discovery/retrieval, not another eight-picture pass. A valid supplied
image succeeds without fetching the article; later supplied images remain usable even
when that article is unavailable. Failed article discovery returns the local fallback.
The extracted article cache also retains at most 24 normalized, deduplicated candidates,
merged into the same bounded retrieval collection rather than an unbounded accumulator.

Feeds retain the first image as the backward-compatible `imageUrl` and an optional
ordered `imageUrls` list of at most 24 distinct URLs. RSS image enclosures, untyped
`media:thumbnail`, nested `media:group` images and Atom image enclosures qualify;
audio does not. Per entry, media traversal checks at most 2,000 nodes with at most
256 pending nodes. Candidate artifacts, public stories and persisted editions preserve
the alternatives through source selection, agent publication and reopening. Existing
editions without the optional list remain valid; no read-time rewrite is needed.

Article discovery prefers social image metadata, then article-associated JSON-LD, then
images actually inside `article`, `articleBody`, or explicit article/entry/post-content
containers. Choose the region containing the page’s primary heading, or the sole
unambiguous top-level article region. Do not borrow pictures from sibling or nested
articles on short-news pages; ambiguous multi-article pages use the cover instead.
Remove navigation, complementary/advertising/related-story chrome before
collecting DOM images. Collect before Readability so article-header pictures survive
its cleanup; do not promote generic images from `main`, `figure`, or Readability's
chosen page fragment. Ordinary URL attributes remain whole, including spaces and
commas. Parse responsive lists separately, retaining up to 24 candidates per list,
trying larger descriptors before smaller ones and preserving order without descriptors.

Accept `Article`, `NewsArticle` and `BlogPosting.image` strings or `ImageObject`
`contentUrl`/`url`, without requiring width or an explicit image-object type when directly
inside that article's `image` field. Reject explicitly different image-object types.
If the article declares a page association
(`mainEntityOfPage`, `url`, or `@id`), it must resolve to the fetched article URL.
Do not harvest arbitrary ImageObjects, organization/person images, logos or objects
merely because they have dimensions. Parse at most 32 JSON-LD scripts and traverse
iteratively across them, inspecting at most 2,000 nodes and 4,000 property edges with
at most 256 pending nodes. Type and article-image arrays inspect their first 24 values.
The same bounded traversal observes declared access restrictions; it does not recurse
through attacker-controlled JSON. Truncated script lists or traversal conservatively
mark article text restricted rather than treating an incomplete scan as permission.

Exclude the observed DR default sharing globe at
`asset.dr.dk/drdk/umbraco-images/oujpen2a/317.png` for DR articles: it is publisher
branding reused across unrelated stories, not an article picture. Match that known
asset path regardless of crop parameters, without guessing from arbitrary filenames or
fetching a publisher homepage. Unknown publisher defaults may still require a specific
rule when identified; metadata alone cannot prove visual relevance.

Existing public HTTPS, redirect/DNS pinning, response-size, raster type, dimension,
pixel, request ownership, and same-origin media constraints remain in force. Each
candidate retrieval retains the transport's maximum of three validated redirects.
Article HTML remains limited to 1 MiB and images to 2 MiB. Keep three active and 24
queued retrievals, abort-on-close, fifteen-minute caches (24 articles, 16 pictures),
and safe raster checks (JPEG/PNG/GIF/WebP, matching content type, minimum 80×50,
maximum 12 million pixels). Do not run publisher scripts or fetch generic site chrome.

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
