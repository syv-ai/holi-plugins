# 0004: Allow file-backed sidebar navigation

- Status: Accepted
- Date: 2026-12-11

## Context

Packaged Holi loads its window from a file URL. Chromium marks the initial iframe
navigation to News as cross-site, with fetch mode `navigate` and destination `iframe`.
Rejecting every cross-site request returns an error document instead of the News UI.

## Options considered

- Reject all cross-site requests: blocks the packaged host.
- Allow all cross-site GET requests: unnecessarily exposes article images and assets.
- Allow only the entry document iframe navigation: supports the host while keeping the
  API and media restrictions unchanged.

## Decision

Permit cross-site requests only for `GET /` with fetch mode `navigate` and destination
`iframe`. Host and supplied Origin checks still run first. Fetch metadata identifies the
request shape, not an authorized parent; the response CSP enforces
`frame-ancestors file:` (and the existing explicit development-origin opt-in). An
ordinary web page cannot frame News even when its entry request reaches the server.

## Consequences

The allowed response contains only the static application shell, not vault data.
Cross-site API requests, media requests, other asset requests and preflights remain
rejected. Assets and API calls made by the successfully loaded News frame are
same-origin. Verify changes in a real file-backed browser iframe, not only by opening
the server as a top-level web page.
