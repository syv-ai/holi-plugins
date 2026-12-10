# 0001: Keep daily editions source-first and finite

- Status: Accepted
- Date: 2026-12-10

## Context

News collects untrusted public material and may optionally delegate an edition to Holi's
approved agent. The browser must not receive credentials or control paths, providers, or
launch authority.

## Options considered

- Absolute-path Node filesystem operations with repeated realpath checks: no native
  dependency, but an intermediate directory can be replaced between check and use.
- A separate helper runtime or process-wide directory changes: additional deployment
  requirements or unsafe shared process state.
- Descriptor-relative POSIX operations through a pinned Node native dependency: stronger
  anchoring, at the cost of platform and binary-distribution limits.

## Decision

The plugin backend owns collection, local preferences and feedback, selection, and all
communication with Holi's private agent route. An edition is finite and grounded in
collected candidates; absent agent approval, source selection remains available. Agent
credentials are read only from the serve process environment and are never persisted.

Storage uses Koffi to bind libc `openat`, `mkdirat`, `renameat`, and `unlinkat`. The
vault is canonicalized once, then every directory segment is opened without following
symlinks. Each operation retains the directory descriptors until it finishes; reads,
temporary-file creation, replacement, and cleanup stay anchored even when a parent is
renamed and replaced by a symlink mid-operation. There is no global `chdir`, Python
runtime, or absolute-path fallback for data operations.

Native calls are synchronous so errno is captured immediately on the calling thread.
`openat` uses its variadic ABI, including the typed creation mode (important on macOS
ARM64), and close-on-exec flags prevent native descriptors leaking into child processes.
Node callback-based descriptor operations handle bounded reads, writes, stats, fsync,
and close; no garbage-collected FileHandle shares ownership of a native descriptor. All
directory descriptors are closed even after a failure.

Directories are private (`0700`), temporary files are created private (`0600`) and
atomically renamed within their anchored directory. Data files must be regular,
single-link, private files. Nonblocking, no-follow opens reject FIFOs and symlinks;
hardlinks, insecure permissions, and oversized files are rejected before reading. Reads
also count bytes to bound growth after stat. Schemas validate edition source UUID
ownership and every supported attempt metadata/retirement/stop-confirmation field.
Editable preference and feedback files use byte-derived revisions, allowing live edits
while detecting stale saves; the final revision check immediately precedes rename.

## Consequences

The browser communicates only through a narrow loopback JSON API. Collection and agent
output require strict validation; unavailable delegation does not prevent source-based
editions.

Storage currently supports macOS and glibc Linux only, with a matching loadable Koffi
binary. Unsupported platforms or missing native support fail closed with a diagnostic.
Koffi is pinned and installs through npm with lifecycle scripts disabled; deployment
must retain its packaged native binary. This cost is preferable to silently weakening
parent-race protection. Linux behavior still needs validation on Linux when changes are
developed on macOS, and vice versa.

Anchoring protects against redirection into an outside target; an operation may still
finish in its original directory after that directory is renamed. It is not isolation
from a hostile process with the same user's permissions: such a process can edit an open
regular file, move the anchored directory, or race an external edit after the last
revision check. Cross-process compare-and-swap is not promised. New-file permissions and
rejecting unsafe existing files limit exposure, not the agent's tool authority.
