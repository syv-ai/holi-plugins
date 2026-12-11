# 0007: Open original pages and record soft interest feedback

- Status: Accepted
- Date: 2026-12-11

## Context

Publisher restrictions, JavaScript challenges and imperfect extraction make a separate
article reader unreliable. Reuters returned HTTP 401 with a JavaScript challenge for
the reported DeepSeek article. An iframe does not fix that reliably: publishers may
refuse embedding, and loading publisher content changes the scripts and privacy model.
Topics also required a taxonomy the person does not want. The old moderation action
was disabled without a topic and imposed a hard one-story limit.

## Options considered

- Keep extracted reading with a remote iframe fallback: inconsistent and blocked by
  some publishers' framing policies.
- Open originals as full browser pages: preserves publisher behavior and the browser's
  existing isolation, navigation and Vim controls.
- Keep topic caps or limit whole sources: simpler mechanically, but misrepresents
  interest in a subject as rejection or a publisher-wide restriction.

## Decision

Headlines and article pictures are ordinary, accessible links to the original page.
They navigate in the same frame so Holi's registered community-frame navigation guard
can open a native browser tab when Browser is enabled. Older Holi builds and a disabled
Browser fall back to the system browser. News does not enable Browser automatically,
embed publishers, receive browser credentials or weaken its self-only CSP. There is no
extracted reader or duplicate original-page action in the News UI. Opt into the host’s
public hint script through HOLI_BRIDGE_SCRIPT: serve its startup-loaded bytes from a
same-origin script URL, without a new privileged message interface or inline-script
permission. Standalone mode omits the script. Backend extraction
remains for bounded thumbnail retrieval and compatibility with the existing article
interface.

Retire topics from active preferences, collection, selection and agent inputs. The
storage adapter accepts validated legacy topic fields but normalizes source preferences
to source identity, rules and edition size. Reads do not rewrite existing files;
subsequent normal preference writes omit the retired fields. Existing source IDs,
addresses, saved counts, ownership records and immutable artifacts are retained.

The less-like action toggles a bounded history of up to 50 article examples containing
only ID, title and source. These mean positive interest with less repetition, not a
ban, dismissal or hard cap. The next agent input carries those examples with explicit
soft-diversity guidance. Source-only editions do not pretend to infer semantic
similarity. Resetting dismissed stories preserves moderation examples. Legacy feedback
files without the optional history remain valid.

## Consequences

Original pages bring their own layout, ads, scripts and possible login prompts. Native
browsing can handle normal sites more faithfully, but does not guarantee access or
bypass publisher restrictions. Reading inside Holi requires the browser handoff in the
host; News alone cannot install that integration.

Moderation becomes available for every current story, with a reversible pressed state.
It affects future curation rather than silently deleting the current story. It does
not promise independent semantic classification or deterministic similarity filtering.
