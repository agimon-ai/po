---
name: codemode-how-to-files
description: Use files in exec for hashline reads, searches and edits.
relations:
  - kind: references
    skill: help-how-to-tool
---

Use `discover({namespace:'files'})` for available members. Each takes one object. Read images appear automatically.

`files.read` returns an object, not a string. For lines 10 through 20 inclusive, use `offset: 10, limit: 11` (first line and line count, not start/end). Slice the text block, not the result:

```ts
const result = await files.read({ path: 'README.md', offset: 10, limit: 11 });
return result.content[0]?.text?.slice(0, 500);
```

Use canonical parameters on `find`, `ls`, and `grep` to narrow the search:

```ts
const matches = await files.find({ pattern: '**/*.ts', path: 'src', limit: 20 });
const entries = await files.ls({ path: 'src' });
```

`files.*` is a purpose-built workspace and hashline toolset, separate from intercepted `node:fs/promises`. Harmless read-query mistakes (such as omitting `pattern` on `files.find({ path })` or calling `files.ls()` with no arguments) recover with a `[note]` warning showing the canonical signature; ambiguous ranges (`start`/`end` on `files.read`) and invalid mutation options on `write`/`edit` are rejected before execution. Before editing, read the current hash and inclusive anchors. Pass them unchanged to edit; all ranges refer to that snapshot. After a conflict read again before deciding what to change. Reserve write for new files or complete replacements. Never retry an uncertain mutation blindly. Session restrictions still apply.

To change timestamps without rewriting a file, use `const fs = await import('node:fs/promises'); const now = new Date(); await fs.utimes(path, now, now)`. The two times are access and modification time, respectively. Numbers and numeric strings are Unix seconds, not milliseconds. Hosts without timestamp support return `ENOTSUP`.
