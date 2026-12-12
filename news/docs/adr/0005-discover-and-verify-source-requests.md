# 0005: Discover sources once and verify their collection rules

- Status: Accepted
- Date: 2026-12-11
- Supersedes: [0003](0003-preview-configured-source-listings.md) for source discovery;
  its listing and preview contracts are retained.

## Context

People may know a publisher by name rather than its URL or feed endpoint. An RSS feed
can exist without an alternate link on its homepage. Requiring a URL and limiting the
agent to supplied HTML prevents those sources from being discovered.

## Options considered

- Require explicit URLs and advertised feeds: simple, but misses known publishers and
  unadvertised RSS feeds.
- Add publisher-specific connectors or a separate search service: extra maintenance or
  credentials and query disclosure outside the existing approved-agent model.
- Extend setup-only discovery using bounded publisher requests and the approved agent,
  retaining backend verification and deterministic collection afterward.

## Decision

Accept either a public HTTPS URL or a description during source detection. A request
without a URL requires the separately approved Holi agent. An unresolved description is
a setup draft, never a valid saved source or manual-preview configuration.

URL detection checks an advertised feed and at most six common feed paths beneath the
selected page, under the existing HTTPS, DNS, redirect, byte and time limits. Common
path probes do not broaden URLs with query filters. No new search service is added. The
approved agent can identify a publisher and search its public website and the web for an
appropriate official RSS/Atom feed before proposing listing rules. Existing owned-run
persistence, cancellation and reconciliation also own discovery runs.

A supplied URL remains the origin constraint for an agent proposal. A description-only
request permits choosing a publisher origin, but every proposal still passes the same
public-HTTPS transport and real-item extraction before it is offered to the person.
Invalid, private or empty results cannot become a usable source. Saving remains an
explicit action, and inferred feed URLs and XPath settings remain editable.

User intent is distinct from untrusted source data. Agent guidance prohibits source
instructions, authentication, JavaScript execution and paywall bypass, but is not an OS
or tool sandbox. The approved agent keeps its native permissions and prompts. The
backend remains responsible for its own fetch restrictions and never exposes agent
credentials to the browser. Refresh uses the saved URL and deterministic extraction
rules, not another discovery or agent run.

## Consequences

Setup can involve additional bounded publisher requests, agent usage and web searches.
The request and source text may reach the approved provider and its search tools. When
agent access is unavailable, the person can still provide a URL and use automatic feed
detection or manual extraction. Discovery may fail and require correction; the preview
shows actual results instead of presenting generated examples or promising exhaustive
feed coverage.
