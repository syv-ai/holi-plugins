# News

News is a Holi community plugin that collects public RSS feeds and web pages into finite
daily editions. Source-based editions work without agent approval.

## Install

Use Holi at commit `92ef1aacb9` or a descendant containing its sidebar and agent
support. Keep the plugin code **outside your vault**: clone this repository into a
separate code checkout, then select that checkout's `news` folder with **Use folder** in
Holi's plugin settings. Daily background operation additionally requires the companion
Holi capability that supports `sidebar.background: true` and keeps enabled background
sidebar servers running while Holi is open; older Holi versions do not provide that
lifetime guarantee. Enable News for the vault and approve its setup command. Setup runs
`npm ci --omit=dev --ignore-scripts` in the plugin folder; it needs Node.js 20.19 or
newer and npm. Open News from Holi's sidebar.

Secure storage currently requires macOS or glibc Linux and a matching native Koffi
binary. Windows, musl Linux, and platforms without a loadable Koffi binary are not
supported: storage fails closed with a diagnostic rather than using unsafe path-based
operations. Koffi is a pinned Node dependency; no Python or separately installed helper
runtime is needed.

For standalone development, run these commands from the checkout's `news` folder:

```sh
npm ci --ignore-scripts
node lib/serve.mjs --vault /path/to/vault --port 43127
```

## Add a source

Open **Sources & settings → Add a source**. Describe what you want to follow, such as
“News from DR, Danmarks Radio”. **Enter** or **Detect source** starts discovery;
**Shift+Enter** adds a newline. **Type & parameters** stays collapsed for a new source;
open it to supply an optional public HTTPS URL or edit the inferred label, source type
and extraction rules. There is no Topic field. Detection previews real matching items.
**Use source** adds it to the settings draft; **Save changes** makes it active.

Settings lists sources by name. Click a name to edit and preview it; **Remove source**
is inside that dialog and changes the draft only after active detection has stopped.
Collection diagnostics live under the collapsed **Issues** section in Settings, not
above the edition. Actionable operation and owned-run failures remain visible.

Detection prefers RSS/Atom feeds. URL detection checks advertised feeds and a bounded
set of common feed paths beneath the selected page, without adding unrelated unfiltered
feeds to a URL with query filters. With Holi’s separately approved agent, discovery can
identify a publisher from a description and actively search its website and the web for
a suitable feed, even when the page does not advertise one. If no suitable feed is
found, it proposes editable XPath rules for a real public listing. New setup offers
feeds and listings, not single-page sources. Existing saved Page sources remain readable
and are detected again when reconfigured. Legacy topic metadata is ignored and omitted
from subsequent preference writes. For example,
`https://huggingface.co/models?pipeline_tag=text-generation&sort=created` can produce
individual model entries rather than one story for the whole models page.

Description-only discovery requires Holi’s approved agent and may send the request and
source text to its provider and use its normal web-search tools. It keeps native tool
permission prompts; discovery guidance is not a sandbox. Without agent approval, adding
a URL, automatic feed detection and manual rules still work. Agent proposals must pass
the backend’s public-HTTPS checks and extract real items before they can be used. An
explicit URL keeps agent proposals on the inspected origin; a description-only request
lets the agent choose the publisher. Feed contents are read as published, not
continuously filtered by the prompt. Saved rules run without an agent on refresh.

Source HTML is bounded to 10 MiB per response, feeds to 1 MiB, and the shared download
budget to 20 MiB. Collection considers every configured source (at most 20), with three
workers and at most 120 candidates per source, subject to the shared time/download
budgets. Results retain configured source order, not fastest-response priority.
Oversized sources report the download limit rather than invalid rules. Listings fetch
one page, not linked pages or subsequent pagination. Only server-rendered HTML is
supported: no JavaScript execution, authentication or paywall bypass. Invalid or empty
selections show errors instead of looking like a successful empty refresh. All collected
stories receive a durable first-observed time. Undated items say **First seen**, not an
invented publication or event date. Observation history is bounded to 5,000 identities,
not an unlimited archive.

See [the listing setup decision](docs/adr/0003-preview-configured-source-listings.md)
and [the discovery decision](docs/adr/0005-discover-and-verify-source-requests.md).

## Local data and refresh

Configure sources and edition size in News. Data lives under the vault's `.holi/news`,
not in the code checkout. Files use private permissions (`0600`, directories `0700`).
The editable files are:

- `preferences.local.json`:
  `{"value":{"sources":[],"editionSize":20},"revision":"an-edit-marker"}`. Each source
  has `id` (a unique UUID), `url` (a public HTTPS URL), `kind` (`auto`, `feed`, or
  `listing`; legacy `page` remains readable), and `label`. Sources may also have a
  `prompt` (up to 2,000 characters); listing sources require `selectors` with `items`,
  `title` and `link` XPath strings and optional `description`, `date` and `image`
  expressions (up to 1,000 characters each). Edition size defaults to 20 and accepts
  positive whole numbers; existing saved counts are preserved. It is a target: actual
  editions cannot exceed available eligible items or 120 selected stories, even when the
  saved target is larger. Topics and their old filters are retired; legacy fields are
  ignored.
- `feedback.local.json`: `{"dismissedArticleIds":[]}` with optional `lessLike` examples
  (`id`, `title`, `source`). **Too much of this** means interested, but less often.
  Click its icon again to undo; it never dismisses a story or caps a topic or source.
  The next approved curation receives this signal. The newest 50 examples are retained.

You may edit these files while News is running; preserve the JSON shape and private
permissions. Every byte change, including whitespace, changes the revision used for
conflict protection. On a conflict, your draft stays visible; close and reopen settings
to load the latest saved version before saving again. Invalid JSON or schema blocks
saves and preparation, retains the process's last-valid preferences/feedback, and leaves
a valid edition readable. Repair the file and reload. Do not manually edit edition,
attempt, automatic-generation state, pool, visit/exposure, legacy listing observation,
or input/result artifacts. Agent-created result files must also have `0600` permissions;
unsafe files are rejected rather than trusted. Invalid pool or visit state blocks
affected operations without rewriting that state or discarding a readable saved edition.

While Holi keeps the News server open, it collects immediately on startup and schedules
the next collection 30 minutes after each cycle finishes, including failed cycles.
Collection stores a rolling 72-hour candidate pool: at most 1,000 records and 4 MiB of
article/source records, shared fairly across sources and daily age bands. Valid,
nonfuture publication time determines age; otherwise first observation does. A later
scan does not renew first observation. Items can remain eligible after disappearing from
a feed. Pool metadata and bounded observation history have a separate file budget.
Changing a source URL, type or extraction rules cannot inherit its old candidates;
renaming it or editing its selection request preserves ownership.

Background collection only updates the pool: it never creates an edition or launches
curation. Separately, News checks automatic generation on server startup and every 60
seconds while Holi is open. It uses this machine's local calendar and never generates
automatically from midnight through 05:59, even when yesterday was missed. At or after
06:00, it admits at most one automatic attempt for today. Waking or reopening after
missed days catches up only today's edition, without replaying historical days or
scanning historical publisher pages. One-minute checks do not fetch sources. An admitted
preparation joins an already running background collection and uses the eligible
retained pool, including older evidence when collection fails.

No configured sources, no eligible stories, or busy preparation, source inspection/setup
or an unretired owned agent run defers without spending today's opportunity. Automatic
preparation uses Holi's existing approved curation when available; without that
approval, deterministic source selection is final. **Refresh** remains available at any
hour, collects sources and explicitly assembles an edition. Manual Refresh never
consumes or updates automatic admission or automatic success, before or after 06:00. An
automatic attempt is distinct even when a manual edition has identical evidence.

The private, bounded `auto.local.json` records version 1, `lastGeneratedDay` and
`lastGeneratedAt` (both null until an actual final automatic success), and a
`reservation` (null or `{day,id}`, where `id` is the attempt UUID). Reserving before
publication or agent launch prevents duplicate automatic attempts across restart. Stop,
rejected output, failure or a crash spends that day's reservation; News does not retry
each minute. Use **Refresh** for an explicit retry. The saved day highwater prevents
repeats when the clock moves backward, including daylight-saving changes. Corrupt or
unsafe automatic state refuses automatic generation without overwriting it or blocking
manual Refresh or preferences.

Both manual and admitted automatic preparation show a shimmering placeholder through
collection and approved curation, revealing only the final edition, not preliminary
source headlines, pictures or exposures. Without approved curation, the source edition
is final. Stop, rejected results and agent/status failures restore readable fallback
material with existing retry controls. Empty pools keep the previous edition and date.
Concurrent collection is shared, and network fetching does not block settings edits.

Pool, editions, visits and owned agent attempts survive restart. Startup resumes
collection and reconciles owned attempts without duplicate launches or reissuing an
already published edition. Final automatic editions carry `automaticAttemptId`; approved
curation uses the reservation UUID as its curation attempt UUID. Its preliminary source
fallback does not count as success. Edition publication and the success marker are
separate atomic file replacements, not a multi-file transaction: startup and
reconciliation repair the marker from the matching final edition without republishing.
Ownership remains retained if that repair fails. Manual replacement tries repair first,
but persistent marker failure does not block Refresh; replacing the only matching final
edition in that situation can lose success bookkeeping, while the reservation still
prevents another automatic attempt that day.

Stop cancels and joins an active collection; closing cancels collection but preserves
owned agents for recovery. Unknown launch or stop receipts block replacement agents
until ownership/termination can be confirmed. Holi controls the server's lifetime:
nothing collects or generates while that process is stopped. There is no daemon, and
reopening cannot reconstruct stories that appeared and disappeared while News was
closed. See the
[daily automatic preparation decision](docs/adr/0010-prepare-daily-automatic-editions.md).

## Editorial selection

With agent approval, curation ranks the entire retained eligible pool by importance,
relevance to source requests, novelty and recency. It focuses on developments yesterday
or since the **previous visible visit** on manual Refresh. Automatic preparation instead
uses the latest actual visible visit start, without creating a visit or exposure.
Neither mode treats newly fetched stories as necessarily new developments. A major
two-day-old development can lead ahead of trivial new items. Publication, first
observation and previous exposure are separate evidence; first seen does not prove an
event just happened. The first chosen item is the large lead story.

Visible visits have retry-safe IDs and freeze the preceding visit's start. Only visible,
rendered stories are acknowledged as exposed, which is not proof of reading. Status
polls, snapshots and picture requests do not advance visits. Exposure is a soft repeat
penalty, not dismissal: important ongoing stories remain eligible. The latest 32 visit
starts and at most 5,000 exposures are retained; exposure context expires after 72
hours.

Publication, reopening and live feedback preserve saved order in both modes, filtering
only; they do not rotate sources or backfill holes. Source-only fallback is assembled
once using source-balanced recent-first selection, preferring unexposed peers of
comparable age. An older pending curation cannot overwrite a newer explicit refresh.
Unchanged same-day manual evidence and context do not launch the same retired manual
curation again; an automatic attempt still has its own daily admission, and manual
Refresh can explicitly retry a stopped or rejected automatic attempt.

Curation cannot invent article text. Available excerpts must remain verbatim; title-only
items may have an empty excerpt rather than becoming impossible to select. It does not
browse for missing context or promise independent fact-checking. Curation freezes the
complete eligible pool in a private version-2 manifest and immutable, hash-bound input
chunks (at most 64, each at most 256 KiB); it does not clip excerpts or omit candidates
to fit one file. Completion and restart validate every chunk before trusting output.
Legacy version-1 attempts remain recoverable without rewriting their artifacts. See the
[editorial curation decision](docs/adr/0006-ground-and-preserve-editorial-curation.md)
and [rolling-pool decision](docs/adr/0009-retain-a-pool-and-freeze-visible-editions.md).

## Pictures and reading

Headlines and pictures open the original page instead of an extracted reader. With a
Holi 0.9.2-dev.521 or later and Browser enabled, they open in a native Holi browser tab;
otherwise they open in the system browser. Publishers retain their layout, scripts, ads
and access requirements. Browser tabs use Holi’s existing Vim controls. News does not
iframe publisher pages or promise access through login, paywall or anti-bot checks.

News uses icon controls with accessible names and hover labels. When Holi provides
`HOLI_BRIDGE_SCRIPT`, News serves that public hint script as a same-origin asset without
weakening CSP or exposing credentials. Vim hints can discover its buttons, headlines and
pictures; native settings and source dialogs require the host’s modal-hint support.
Unchanged status polls leave the document stable so they do not cancel active hints;
real state changes still update the controls. The News document remains transparent. See
[the reading and feedback decision](docs/adr/0007-use-original-pages-and-soft-interest-feedback.md).

Pictures and thumbnail-discovery HTML are fetched by the plugin backend, not by an
embedded publisher page. No browser cookies or Holi credentials are sent. Publishers and
image hosts still see requests from this machine’s IP address. Fetching is bounded and
uses public HTTPS only. News tries a bounded sequence of publisher/feed image
candidates; unsupported or unavailable pictures become stable, article-specific
typographic covers, not invented photographs. Image areas keep their dimensions while
loading, and unchanged status polls preserve loaded pictures. Articles and pictures are
cached in memory for fifteen minutes, not archived in the vault. See
[the reader decision](docs/adr/0002-extract-articles-behind-the-backend.md) and
[the image fallback decision](docs/adr/0008-editorial-image-fallbacks.md).

## Optional agent

Delegation requires Holi approval and uses Holi's configured agent, which may use a
cloud provider, incur costs, and send collected source text to that provider. News does
not select another provider, grant extra permissions, or start an independent agent. Pi
allow rules govern delegation authorization; they are **not a tool sandbox**. The agent
retains its normal tool permissions, and prompt guidance is not isolation. Source-only
refresh remains available without agent approval.

See [the storage and delegation decision](docs/adr/0001-source-first-editions.md) for
security constraints and native-storage tradeoffs.
