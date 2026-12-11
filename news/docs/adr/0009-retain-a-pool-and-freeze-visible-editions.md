# 0009: Retain a rolling pool and freeze visible editions

- Status: Accepted
- Date: 2026-12-11

## Context

A daily edition assembled only from the latest 120 responses confuses publication, first
observation and exposure. An important two-day-old development can disappear from a
publisher's current feed or lose to a flood of minor new items. Rebuilding an edition
during background scans also moves the reader's lead, order and date without an explicit
editorial action. Polling is not a visit, and seeing a card is not reading its article.

The existing native storage, source ownership, public transport budgets and approved
agent lifecycle must remain intact. Collection must not incur an agent launch every 30
minutes. There is no independent scheduler when Holi stops the sidebar server.

## Options considered

- Re-fetch and curate on every scan: freshest apparent edition, but repeated provider
  cost, unstable reading and no evidence after a story leaves its feed.
- Keep only one finite edition: smallest persisted state, but no deliberate selection
  across recent evidence and no durable distinction between observation and exposure.
- Retain a bounded pool independently of explicit finite editions: more private local
  state and artifact validation, but stable reading and broader editorial evidence.

## Decision

### Collection and retention

Collect immediately when the server listens, then schedule the next scan 30 minutes
following completion, including failure. Explicit preparation joins an in-flight scan;
there is one owned collection and no network fetch inside the mutation queue. Settings
can change during fetching. Merge against current preferences and original source
provenance with revision checks. Stop and close invalidate the preparation generation,
abort collection and await it; late responses cannot create an edition or launch an
agent after cancellation. Pool merges, bootstrap and explicit fallback writes, and agent
publication pass synchronous lifecycle assertions through the store to atomic storage.
Storage runs these assertions immediately before native rename, after awaiting the
existing revision and edition-key checks; no asynchronous gap may follow the lifecycle
assertion. Checking only before entering an asynchronous write cannot prevent a pending
replacement from committing after Stop or Close.

Visit every configured source subject to existing shared budgets: at most 20 sources,
three workers, 120 candidates per source, a 20 MiB shared response budget, and the
existing deadlines. Keep deterministic configured source order and source-owned variants
rather than a global fastest 120. Feed and listing/public-page transport, DNS/redirect
pinning, response limits and cancellation remain unchanged.

Persist at most 1,000 article/source records and 4 MiB of those records, fairly shared
across source and daily-age groups. Eligibility lasts less than 72 hours using a valid
nonfuture publication timestamp, otherwise durable first observation. Recollection can
update grounded evidence and image alternatives without renewing first observation. The
5,000-identity observation history is separate and bounded. Pool storage has an 8 MiB
total file limit including metadata. This is a finite rolling cache, not an archive or a
guarantee of complete publisher coverage.

Ownership binds UUID, source URL, kind and extraction selectors. Labels and selection
requests may change without resetting provenance; recipe changes cannot inherit old
material. Import only unambiguously owned saved stories and legacy listing observation
times when no pool exists. Retain the legacy ledger for migration; active collection no
longer writes it. Invalid pool state fails its affected operation without rewriting it
or making a valid edition unreadable.

### Visits and exposure

A visible visit has a client UUID and a frozen previous visit start, including retries.
Retain the latest 32 starts. Acknowledged exposures bind the visit, current edition key
and eligible article IDs; retain at most 5,000 for 72 hours. Polls, snapshots, media and
collection do not begin visits. Acknowledgements return receipts, not replacement
snapshots. Preparation passes its clock to context pruning, so a coherent collection and
exposure cutoff does not depend on a second wall-clock read.

Exposure is a soft repeat penalty, never proof of reading or a dismissal. Freeze only
per-candidate previous exposure in agent input, not the whole exposure ledger. Carry
server as-of time, local yesterday's midnight and the PREVIOUS visible visit start. Keep
publication, first observation and exposure distinct. Corrupt visit state blocks
visit/exposure/context operations without rewriting it or discarding a saved edition.

### Deliberate editions and grounded curation

Background scans merge even empty/failed collection into the retained pool. They may
bootstrap a source-only edition only when no persisted edition exists. They do not
replace its key, day, generated time or order, even after day rollover or when feedback
hides all stories, and never write agent attempts or launch curation.

Explicit Refresh selects from the entire eligible retained pool. Build source-balanced
fallback once, using publication evidence before first observation and softly preferring
unexposed peers of comparable age. Persist it as the recovery edition before delegation.
The UI replaces the whole gallery immediately on explicit Refresh and keeps a stable,
noninteractive shimmer through collection and approved curation. It reveals the ready
edition once, without preliminary headlines, pictures or exposure acknowledgements.
Without approved curation, source selection is final when collection finishes.

Snapshots expose a transient, read-only `editionPending` flag, not a stored schema
change. It covers explicit collection or a confirmed active curation bound to the
current fallback edition key (`inputContentHash` when available), never source setup
or background scans. Legacy attempts without that binding remain recoverable without
artifact rewrites. A superseded attempt whose result cannot publish does not mask a
newer source edition. Stop, rejected completion, terminal failure and uncertain run
status release the placeholder while retaining ownership, readable recovery material
and existing error/retry controls. A disconnected browser likewise restores readable
material rather than waiting indefinitely. Reopening during confirmed active curation
uses the same placeholder. Unchanged pending polls preserve its DOM; reduced motion
disables its shimmer animation.
In both modes, subsequent reads preserve order and only filter ineligible/dismissed or
duplicate stories and apply the requested count; they never rerotate or backfill.
Selection is bounded to 120 stories, while saved positive edition-size targets remain
unchanged. If no eligible candidates remain, keep the previous edition and date.

Approved curation ranks importance, relevance, novelty and recency, focusing on actual
developments yesterday or since the previous visible visit. A major two-day-old story
can lead ahead of trivial new material. Undated first-seen items are not automatically
new events. Exposed outstanding stories remain eligible. No browsing, invented facts,
new permissions or provider changes are authorized by curation. Excerpts remain
extractive and title-only items can have empty excerpts. Image alternatives remain bound
to their original evidence.

Freeze the complete candidate pool in a version-2 input manifest and immutable UUID
input chunks, each at most 262,144 UTF-8 bytes and at most 64 chunks. Bind each chunk's
hash and count in the manifest, itself bound by the saved attempt hash. Validate every
chunk on completion and recovery, including unselected chunks. Never byte-clip excerpts
or silently drop candidates to fit a single artifact. Version-1 input/result recovery
remains supported; old artifacts are not rewritten. Artifact files continue using the
existing descriptor-relative private storage, not a second filesystem mechanism.

The same-day content hash includes genuine evidence, first observation, preferences,
feedback, relevant exposure, previous-visit cutoff and local daily reference. It
excludes volatile scan/as-of times, last observation and random chunk IDs. Unchanged
retired curation does not relaunch; genuine input changes can justify a new explicit
attempt.

Freeze the fallback edition key in the attempt input and publish with edition-key and
preference-revision checks, reapplying current ownership and feedback. A newer explicit
refresh invalidates an older pending result without abandoning run ownership. Published
editions record the curation attempt UUID so recovery can retire that attempt without
republishing a new edition key. Unknown launch identity, failed stop receipts, owned run
reconciliation and native approval requirements remain in force. Closing preserves owned
agent runs for recovery, rather than silently abandoning or stopping them.

## Consequences

Readers keep a stable finite edition while evidence accumulates, and important retained
stories remain available after leaving a live feed. Chunking preserves full bounded
UTF-8 excerpts and image evidence at the cost of more immutable files. Artifacts retain
the existing no-rewrite policy; this change adds no artifact garbage collector.

Finite download, time, source, age, byte and count budgets still limit coverage. Nothing
collects while the server is closed; reopening cannot recover an item that appeared and
disappeared during that gap. No daemon, external scheduler or new dependency is
introduced. Native macOS/glibc Linux support and same-user-process limitations from ADR
0001 remain unchanged; Linux validation is still required separately.

Public-interface regressions cover retained older-story selection after more than 120
new arrivals, stable background and hidden editions, grounded two-day-old lead order
through publication/reopening/feedback, visits and clocked exposure context, complete
large UTF-8 chunks and images, frozen evidence and unselected-chunk tampering on
recovery, source recipe ownership, pending/stale results, version-1 recovery,
publication retirement, collection/preparation sharing and stop/close races. The focused
news, edition, sources, listings and pool tests use real temporary vaults and native
storage; agent and network doubles model only their exercised public contracts.

This supersedes only the daily/latest-scan edition implication in
[ADR 0001](0001-source-first-editions.md), active listing-ledger collection/ordering in
[ADR 0003](0003-preview-configured-source-listings.md), and fallback re-selection on
reads in [ADR 0006](0006-ground-and-preserve-editorial-curation.md). Their source-first,
finite, native-storage and grounded-order rationale remains. The source-discovery,
soft-interest feedback and image-alternative decisions in ADRs 0005, 0007 and 0008
remain intact.

The explicit-only replacement and collection-bootstrap decisions are narrowly superseded
by [ADR 0010](0010-prepare-daily-automatic-editions.md). Its daily admission and latest
actual-visit cutoff do not change this record's retention, grounding or ownership rules.
