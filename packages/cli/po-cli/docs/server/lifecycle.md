# Server lifecycle

One `po-server` process can own host, workspace, and session scopes. Each is a host-owned `PoServerScope`, and each mounted plugin has its own Effect `Scope` and disposal lifetime. Browser attachments are clients of those scopes, not owners of server plugin instances.

## Readiness

Startup reads the private attach-token file, resolves the host configuration, loads prepared built entries, installs host packages, and creates the authenticated listener. Unless `--no-session` is set, it also creates an initial session runtime. Workspace admission and later session creation repeat the relevant scope's configuration, package, and readiness checks.

Required selected-package failures block their scope; optional failures are reported. Admission never substitutes a different package directory or another workspace. Synchronization owns installation and shared builds, with automatic background requests where enabled. Inspect notices when prepared packages or artifacts are missing.

Package startup and rollback follow the [core plugin lifecycle](https://github.com/agimon-ai/po/blob/main/packages/core/po-core/docs/plugins.md). Registrations and external work must have an owner, cleanup must tolerate partial startup, and cancellation must reach work that could otherwise hold readiness open.

## Saved state and reconnect

The runtime writes authoritative history to the SQLite session store. Live protocol state, in-flight output, and bounded presentation events support a connected client; they are not a second event journal.

Reconnect reads current replicated state and transcript pages. Clients must account for gaps, dropped presentation events, and branch revisions rather than treating an event window as complete history. Use typed queries and pagination for authoritative transcript data.

A browser can disconnect while work continues. Closing the server runtime, deleting a session, and closing a presentation process are different operations. Deleting session state does not remove arbitrary files written into a workspace.

## Code changes and selection

Server packages import through content-addressed URLs. Rebuilding changes the identity available to new sessions, not modules already held by running sessions. Selection changes alter the active contributions among admitted candidates; they are not arbitrary imports of new code.

Host/workspace refresh checks replace changed builds and can restore and keep serving the previous working build if a replacement fails, even for a required package. Explicit Help reload has separate retry/removal behavior. Do not assume that removing a package from configuration immediately disposes every existing mount, or that a browser refresh reloads the server.

Shared package roots/resources can remain leased by inner scopes after an outer scope changes. Their final cleanup waits until the last owner releases them.

## Stop and failure

Termination and explicit disposal stop new admissions, cancel owned work, unwind registrations and handlers, release runtime/storage ownership, and close listeners. Cleanup attempts do not make an uncertain external side effect safe to retry.

A storage ownership conflict fails rather than admitting concurrent writers. A failed session is not silently replaced by a different module set. Normal shutdown retains its store for resume; earlier legacy sessions are not migrated by this runtime.

See [Getting started](getting-started.md), [Client protocol](ipc.md), and [Security](security.md).
