# Po Artifacts

Always-loaded session artifact storage and web/native views.

By default each session owns a persistent folder under the configured Po agent directory:
`po-artifacts/<session-id>/`. The agent's system prompt names that folder for
user-designated artifacts and important deliverable documents. Ordinary source
edits stay in the project.

The Artifacts activity section shows the three most recently modified files.
Its heading opens every artifact in the current session as a grid. Files open
read-only, using artifact-scoped authenticated reads. Nested regular files and
hard links are included. A file symlink can point anywhere the session server
can read, including outside the workspace. Treat creating a link as sharing its
target with anyone who can read the session. Private workflow files remain
blocked, and directory links are not browsable.
Artifacts are not deleted on session disposal.

## Linked artifacts

A session reads the artifacts of the sessions it started, so their files stay reachable after a child stops.
On web the Artifacts face shows a **Linked** section, with one folder per child session, whenever a child has files.
On the phone the same folders sit under one `Linked` folder in the session's list. Linked files are read-only:
they carry no New marks, stay out of Recent and cannot be moved to a space from the parent.

- **Who is linked.** Direct children only: live and stopped sessions whose parent is this session, taken from
  the host's session directory. A grandchild, such as a workflow step session, is linked to its own parent.
- **After removal.** A removed child stays linked for 1 day (`LINK_AFTER_REMOVAL_MS`), shown as `(removed)`, and
  only when its own stored identity names this session as its parent. Nothing is copied: its files stay where they
  are until the host purges the removed session, and restoring it links it again as a stopped child.
- **How it is read.** `GET /?scope=linked` lists `<child id>/<path>` items plus the child names in `linked`.
  `preview` and `content` take the same `scope` and path. The child id must be in the set the host computed for
  the session the request addresses. Any other id answers 404, the child's private workflow files stay private,
  and symlinks inside a child's folder are not followed.
- **Who can read.** Anyone who can read the parent session, over the same route, so a remote client needs
  nothing extra. Sharing a parent therefore shares its children's artifacts.
- **Limits.** At most 50 children per parent. A host that does not list its sessions, such as Po Cloud, and a
  child that runs in a sandbox container link nothing. The list is read when the Artifacts panel opens and when
  the parent's own artifact list changes; a running child's new file does not push an update by itself.

## Workspace-local artifacts

On a local-disk host, use Help mode and call `artifactAdmin.setParent({ parent: '.po/tmp/artifacts' })`.
The person approves the change. New sessions use `<checkout>/.po/tmp/artifacts/<session-id>/`,
and workflow run files live under that session folder's `workflow/` directory. Use a gitignored parent.
`artifactAdmin.settings()` shows the current setting; `artifactAdmin.clearParent()` restores the default for new sessions.
Existing and reopened sessions keep their paths. This does not move files or make them subject to temporary-file cleanup.

## Moving files to a space

Spaces (`@agimon-ai/po-space`) hold files that outlive a session; Personal is always
one of them. Nothing moves automatically: a person picks **Move to a space** in a
preview or file row (only shown when `po-space` is installed), or asks the agent, which calls `artifacts.moveToSpace({ path, space })`
(or `artifacts_move_to_space`) after human approval. Without the `po/space` service the
move answers 503. Space owns the page, the Home card and every read of space files.

Reference a space file as `@space:<id>/<path>`. Older messages say `@artifact:host/<path>`,
which Space opens as `@space:personal/<path>`. A plain `@artifact:<path>` is session-local.

A move keeps the relative path and never overwrites: a name clash is refused (409)
and nothing changes. It removes the session copy only after the space copy is
published. If the session copy changed or cannot be removed it stays, and the result
reports `partial`. Older links to the moved session file stop working; there is no
redirect.

Text previews are limited to 1 MiB, raw downloads to 25 MiB, and native in-memory
media/downloads to 5 MiB. Secure filesystem reads use macOS no-follow-all semantics
or Linux descriptor-relative traversal through `/proc/self/fd`. Other server
platforms fail closed rather than permit ancestor-symlink races.
