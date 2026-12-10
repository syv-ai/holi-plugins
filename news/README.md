# News

News is a Holi community plugin that collects public RSS feeds and web pages into
finite daily editions. Its optional agent integration uses Holi's approved local
agent; source-based editions remain available without approval.

## Quick start

Install the plugin into your Holi vault's `news` folder, then run `npm ci` in that
folder. Start the server with the vault path and assigned loopback port:

```sh
node lib/serve.mjs --vault /path/to/vault --port 43127
```

Configure sources and topics in News. Source preferences and feedback are editable
local JSON files under `.holi/news` in the vault. Treat these files as application
data; stop the server before editing them. The server refreshes when requested and
may check once per local day while running; this is not a hosted or background
service when the process is stopped.

Agent delegation is optional and requires Holi approval. Delegated work runs with
the agent's normal permissions and may incur costs or expose collected source text
to the configured agent. Prompt guidance is not a sandbox. No provider, permission,
or independent process is selected by News.
