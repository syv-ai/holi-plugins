# 0001: Keep daily editions source-first and finite

- Status: Accepted
- Date: 2026-12-10

## Context

News collects untrusted public material and may optionally delegate an edition to Holi's
approved agent. The browser must not receive credentials or control paths, providers, or
launch authority.

## Decision

The plugin backend owns collection, local preferences and feedback, selection, and all
communication with Holi's private agent route. An edition is finite and grounded in
collected candidates; absent agent approval, source selection remains available. Agent
credentials are read only from the serve process environment and are never persisted.

## Consequences

The browser communicates only through a narrow loopback JSON API. Collection and agent
output require strict validation; unavailable delegation does not prevent source-based
editions.
