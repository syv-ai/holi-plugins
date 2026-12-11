# 0003: Preview and save deterministic listing rules

- Status: Superseded
- Date: 2026-12-10
- Superseded by: [0005](0005-discover-and-verify-source-requests.md) for discovery; the
  listing and preview contracts are retained.

## Context

A source can publish models, releases or other linked items rather than news articles.
People should configure it with a URL and optional intent, inspect genuine results, and
retain control over the extraction rules. Re-running an agent on every refresh would
make collection expensive and unpredictable.

## Options considered

- Site-specific connectors: reliable for known sites, but not flexible for arbitrary
  public listings.
- Agent browsing on every refresh: flexible, but costly and less deterministic.
- Feed discovery followed by editable XPath rules with a shared live preview: portable
  within static HTML, with visible limitations on client-rendered pages.

## Decision

URL detection first attempts RSS/Atom discovery. Otherwise a bounded HTML inspection
proposes repeated item containers and item-relative title, link and optional metadata
XPath expressions. The setup modal previews actual extracted items, never generated
examples. Editing parameters refreshes the same backend extraction used by collection.
Empty or invalid matches produce a visible error; they do not silently replace an
edition with nothing. Saving the source remains an explicit action.

An optional prompt can use Holi’s separately approved agent to propose a configuration.
It shares News’s persisted owned-run lifecycle, so curation and source configuration
cannot launch competing untracked agents. Input and result artifacts retain private
permissions and hashes; output must match the request, remain on the selected origin,
and successfully extract real items before it is offered for saving. Cancel stops only
the matching source-setup run. Reopening can reconcile pending configuration runs.
Prompt guidance is not a sandbox and page content remains untrusted agent input. Feeds
are read as published: the setup prompt is not a continuous semantic filter. Without
agent approval, automatic detection, manual XPath editing and previews remain available,
with an explicit notice when a prompt could not be applied.

DOM construction and XPath evaluation run in terminated worker threads, limited to
20,000 elements, five seconds, 128 MiB of old-generation heap and three active workers.
Scripts and external resource loading remain disabled. The existing public-HTTPS
transport and byte limits apply before parsing; no publisher HTML reaches the renderer.
Only the first listing page is inspected, with up to 120 items per source.

Listing item identity is its normalized destination URL. A private, anchored observation
ledger retains the latest 5,000 first-seen identities across restarts. First-seen time
helps rank undated new arrivals and is displayed explicitly as first seen, never as an
invented publication date. Changing source kind or rules invalidates candidates from
older configurations. Collection stays finite and retains older readable editions on
source failure.

## Consequences

XPath supports public server-rendered listings, not authenticated browsing, JavaScript
execution, pagination or crawling. A publisher layout change can break a saved rule;
preview and collection warnings make that failure visible. Existing feed and single-page
sources remain readable. The observation ledger is bounded: an evicted identity can be
seen as new again, and the initial scan establishes the baseline without inventing its
publication history. Agent-assisted setup has the same provider costs, data exposure and
native permission constraints as optional curation.
