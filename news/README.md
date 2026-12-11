# News

News is a Holi community plugin that collects public RSS feeds and web pages into finite
daily editions. Source-based editions work without agent approval.

## Install

Use Holi at commit `92ef1aacb9` or a descendant containing its sidebar and agent
support. Keep the plugin code **outside your vault**: clone this repository into a
separate code checkout, then select that checkout's `news` folder with **Use folder** in
Holi's plugin settings. Enable News for the vault and approve its setup command. Setup
runs `npm ci --omit=dev --ignore-scripts` in the plugin folder; it needs Node.js 20.19
or newer and npm. Open News from Holi's sidebar.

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
budget to 20 MiB. Oversized sources report the download limit rather than invalid rules.
Listings fetch one page, not linked pages or subsequent pagination. Only server-rendered
HTML is supported: no JavaScript execution, authentication or paywall bypass. Invalid or
empty selections show errors instead of looking like a successful empty refresh. New
listing URLs receive a durable first-seen time and rise ahead of already observed items;
undated items say **First seen**, not an invented publication date. The initial scan is
the baseline, and older readable items can remain in finite editions. Observation
history is bounded to the most recent 5,000 identities, not an unlimited archive.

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
  editions cannot exceed available eligible items or the bounded 120-candidate
  collection. Topics and their old filters are retired; legacy fields are ignored.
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
attempt, listing observation, or input/result artifacts. Agent-created result files must
also have `0600` permissions; unsafe files are rejected rather than trusted.

News refreshes on request and may prepare once per local day while its server is
running. It is not always-on: Holi controls the sidebar server's lifetime, and there is
no independent daemon or hosted scheduler when that process is stopped.

## Editorial selection

With agent approval, curation ranks collected items by importance, relevance to the
source requests, novelty and recency. The first chosen item is the large lead story.
Publication, reopening and live feedback preserve that order while filtering dismissed
or otherwise ineligible stories. Without the agent, fallback editions keep
source-balanced recent-first selection.

Curation cannot invent article text. Available excerpts must remain verbatim; title-only
items may have an empty excerpt rather than becoming impossible to select. It does not
browse for missing context or promise independent fact-checking. See the
[editorial curation decision](docs/adr/0006-ground-and-preserve-editorial-curation.md).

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
