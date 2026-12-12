# 0010: Prepare daily automatic editions after local six

- Status: Accepted
- Date: 2026-12-11

## Context

[ADR 0009](0009-retain-a-pool-and-freeze-visible-editions.md) deliberately separates
collection from stable finite editions. Readers now want one automatic edition each
local day after 06:00, even without opening News, while retaining explicit Refresh and
all native storage, grounded selection, approval and owned-run protections. Collection
bootstrap would otherwise create an untracked edition before six.

## Options considered

- Rebuild on every collection or status request: unstable editions and repeated provider
  work, with no reliable daily admission.
- An OS daemon or external scheduler: new installation and lifetime authority outside
  Holi, without solving durable agent ownership.
- Independent bounded checks in the existing server, with private durable reservations:
  limited to Holi's lifetime, but compatible with existing collection and approval.

## Decision

News declares `sidebar.background: true`. This requires the companion Holi capability
that keeps enabled background sidebar servers running while Holi is open. The server
starts collection first, then an independent automatic check; subsequent checks run
every 60 seconds. Checks suppress overlapping automatic work and always rearm, including
after failure, without waiting for long preparation or delaying the independent
30-minute collection schedule. Close clears both timers and fences late callbacks and
rearming. There is no new HTTP route, OS daemon, dependency or permission grant.

The internal `news.autoPrepare()` interface shares preparation with manual `prepare()`
but never starts a collection. It joins any in-flight background collection, then uses
the eligible retained pool. Collection is pool-only, including first startup. The first
edition requires manual Refresh at any hour or admitted automatic preparation after six.
Missing sources, empty eligible selection, busy preparation or source inspection/setup,
and any unretired owned run defer without claiming a day. Preparation exclusion is
acquired synchronously. Ownership, preferences, lifecycle generation and local clock are
rechecked after asynchronous work and before commit or launch. No automatic attempt
inherits the manual same-day content-hash skip or supersedes an owned run.

Admission uses local calendar components and `getHours()`, never UTC dates or elapsed
24-hour intervals. From 00:00 through 05:59 it cannot generate, including catch-up. At
or after 06:00 it considers only today, never a backlog. Stored day highwaters prevent
repetition after clock rollback or a daylight-saving fall transition.

The existing descriptor-relative store owns `auto.local.json`, bounded to 4,096 bytes
and subject to the same regular-file, single-link, no-follow and private-permission
checks. Its exact version-1 record contains `lastGeneratedDay` and `lastGeneratedAt` (a
null pair before success), plus `reservation: null | {day,id}` with a UUID. Missing
state differs from invalid state. Reads and compare-and-swap validation retain the same
directory descriptor; revisions hash raw bytes, including whitespace. After asynchronous
validation, a synchronous lifecycle assertion immediately precedes native rename.
Corrupt or unsafe state refuses automatic work without overwrite; manual editions and
preferences remain usable.

Reserve the day before an edition write or launch. The reservation UUID is also the
curation attempt UUID. Stop, rejected results, launch failure, crash and uncertain
receipts spend the day rather than launching retries each minute. Manual Refresh is the
explicit retry and never changes daily admission or records a manual edition as
automatic success. A retired automatic attempt cannot suppress that manual retry.

Without approved curation, deterministic source selection is final and carries optional
`automaticAttemptId`. With approval, only the successfully published final curated
edition carries that UUID; preliminary source fallback never stamps success. Automatic
attempts add optional `purpose: "automatic-edition"`. Existing attempts and artifacts
remain compatible and are not rewritten. Existing extractive summaries, 72-hour/1,000
record retention, 120-story selection, media evidence, privacy and approval rules
remain.

Edition and success-marker publication are separate atomic renames, not a transaction.
Startup and reconciliation repair missing success bookkeeping when the current final
edition's `automaticAttemptId` matches the reservation UUID and day. Recovery does not
publish another edition or launch another agent. Attempt retirement follows an attempted
repair; failed repair of a published automatic edition retains ownership. Unknown launch
receipts likewise retain existing ownership and reconciliation, never relaunch
authority. Manual replacement attempts repair first, but persistent automatic-state
errors cannot block manual Refresh. If it replaces the only matching final edition
during persistent repair failure, the success timestamp may remain unavailable; the
durable reservation still prevents duplicate admission that day. This is the remaining
multi-file failure bound, not an exactly-once transaction claim.

Automatic curation reads `store.readVisitContext(undefined, {at, cutoff: "latest"})`:
its since-visit cutoff is the latest actual visible visit start, not that visit's frozen
previous start. The optional cutoff leaves manual behavior unchanged. Automatic work
never begins a visit or records exposure. Existing read-only `editionPending` covers
admitted collection and active owned curation, hiding interim headlines, images and
exposure acknowledgements until final reveal. Stop/Close synchronous pre-rename guards
and stale-response/edition-key fences remain in force.

## Consequences

Readers receive a daily edition while Holi remains open without minute-by-minute network
or agent work. Failed attempts require explicit manual retry that day. Closed-process
gaps cannot recover publisher items that appeared and disappeared in the meantime, and
no historical publisher scan is added. Native platform and same-user-process limitations
from ADR 0001 remain; cross-process compare-and-swap is not promised.

This narrowly supersedes ADR 0009's explicit-only replacement and source-only collection
bootstrap, and changes only automatic curation's visit cutoff. Its stable background
collection, retained evidence, grounded curation and owned-run rationale remain intact.
Public-interface regressions use real temporary vaults and native storage, with injected
clock/timers and doubles only at the exercised source and agent interfaces.
