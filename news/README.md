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

## Local data and refresh

Configure sources and topics in News. Data lives under the vault's `.holi/news`, not in
the code checkout. Files use private permissions (`0600`, directories `0700`). The
editable files are:

- `preferences.local.json`:
  `{"value":{"sources":[],"editionSize":6,"topics":{}},"revision":"an-edit-marker"}`.
  Each source has `id` (a unique UUID), `url` (a public HTTPS URL), `kind` (`auto`,
  `feed`, or `page`), `label`, and `topic` (blank is allowed). Edition size is 1–12;
  topic preferences are `normal`, `less`, or `hide`.
- `feedback.local.json`: `{"dismissedArticleIds":[]}`.

You may edit these files while News is running; preserve the JSON shape and private
permissions. Every byte change, including whitespace, changes the revision used for
conflict protection. Reload News before saving if a file changed externally. Invalid
JSON or schema blocks saves and preparation, retains the process's last-valid
preferences/feedback, and leaves a valid edition readable. Repair the file and reload.
Do not manually edit edition, attempt, or input/result artifacts. Agent-created result
files must also have `0600` permissions; unsafe files are rejected rather than trusted.

News refreshes on request and may prepare once per local day while its server is
running. It is not always-on: Holi controls the sidebar server's lifetime, and there is
no independent daemon or hosted scheduler when that process is stopped.

## Pictures and reading

Cards show publisher pictures when the public article provides a usable image. Click a
headline or picture to open a uniform reader with source attribution, article text and a
header picture. **Back to edition** returns to the finite edition; **Open original** is
available both on the card and in the reader. Extraction failures offer Retry, and
restricted or non-readable articles retain the saved excerpt and original-source link.
News does not bypass paywalls or execute publisher JavaScript.

Pictures and article text are fetched by the plugin backend, not by an embedded
publisher page. No browser cookies or Holi credentials are sent. Publishers and image
hosts still see requests from this machine’s IP address. Fetching is bounded and uses
public HTTPS only. Pictures show a loading shimmer until decoded; missing or unsupported
pictures use a quiet empty state. Image areas keep their dimensions to avoid layout
jumps, and unchanged status polls preserve loaded pictures. Articles and pictures are
cached in memory for fifteen minutes, not archived in the vault. See
[the reader decision](docs/adr/0002-extract-articles-behind-the-backend.md).

## Optional agent

Delegation requires Holi approval and uses Holi's configured agent, which may use a
cloud provider, incur costs, and send collected source text to that provider. News does
not select another provider, grant extra permissions, or start an independent agent. Pi
allow rules govern delegation authorization; they are **not a tool sandbox**. The agent
retains its normal tool permissions, and prompt guidance is not isolation. Source-only
refresh remains available without agent approval.

See [the storage and delegation decision](docs/adr/0001-source-first-editions.md) for
security constraints and native-storage tradeoffs.
