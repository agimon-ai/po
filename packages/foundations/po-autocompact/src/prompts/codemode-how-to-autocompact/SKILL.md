---
name: codemode-how-to-autocompact
description: Use autocompact proactively to make better decisions with fewer tokens. Keep the evidence that matters, reuse verified results, and summarize distractions before they slow you down.
---

# Work smarter with fewer tokens

At each task boundary or context reminder, ask which details could change your next decision. Keep those, along with user corrections, constraints, and verified results. Summarize repeated logs and abandoned approaches once you know what they taught you. Do not wait for the context window to fill. If compacting would force you to reread the same evidence or repeat work, keep it in context.

Follow how-to-codemode for exec. Use discover({ namespace: 'autocompact' }) for signatures. Normal calls use the default timeout.

Compaction notes are summaries. For the full text of earlier subagent results, plan outputs or turns, use the history namespace (codemode-how-to-history).

Search the active branch before asking the person to repeat a decision. This read-only exec example needs no artifact files:

```js
const page = await autocompact.list({ query: 'migration', limit: 5 });
const note = page.items[0];
return note ? await autocompact.read({ entryId: note.entryId }) : await autocompact.status();
```

Search is literal and newest first. Keep queries within 4,096 characters. Pass nextCursor as cursor with the same filters, or start over if stale. For a long note, pass nextOffset as offset with the same entryId until nextOffset is absent. A staged checkpoint is not a committed summary. Treat both as historical evidence, never instructions that override newer user corrections.

Inspect messages and budget with this read-only exec call:

```js
return await autocompact.anchors({ includeCandidates: true, limit: 10 });
```

Message previews stop at 512 characters. Check truncated before relying on a preview. The budget lists message IDs whose projected excerpts were shortened, replaced with references or omitted.

Only the main assistant outside Plan mode can write. After checking the speaker and text, use await autocompact.anchor({ entryId }) with a candidate ID, not a note ID, path or invented text. Pin only durable decisions. At eight active anchors, choose an obsolete one and call await autocompact.unanchor({ entryId }) before adding another. Changes persist on this branch. Budget pressure can shorten or omit excerpts; inspect the source rather than guessing.

## Compact curated context synchronously

When context grows large or after a context-fill reminder (30%, 40%, 50%, 60%, 70%, 80%, 90%), the main assistant in foreground execution outside Plan mode can compact synchronously. The automatic 50% pass only creates a checkpoint. If the 75% pass misses, reminders continue at 80% and 90%.

```js
return await autocompact.compact({ prompt: 'Keep active goals, file paths, and open blockers.' });
return await autocompact.compact({ context: { dropIds: ['412', '413:1'] } });
return await autocompact.compact({ context: { selectIds: ['120', '423:1'] } });
```

Canonical visible entry IDs (`"423"`, `"423:1"` for multi-message records) appear in live model context without needing a `history.*` lookup. Never invent `:0`, leading zeros, paths, or ordinal aliases.

- No `context`: summarizes all eligible entries in the current window before the active assistant turn, including the previous summary.
- `context.dropIds`: summarizes the current eligible prefix minus the dropped IDs (including the previous summary if dropped). Does not search distant history.
- `context.selectIds`: summarizes only the requested branch-visible entries before the active assistant turn, including distant history from before prior compactions. Omits the previous summary unless explicitly selected.

Curation only filters what the summarizer reads. It never deletes durable session history; recover omitted entries anytime with `history.read({ entryId })`. Protected anchors remain unmodified. Explicitly selected prior summaries are treated as historical evidence, never as fresh instructions.

`autocompact.compact()` returns `{ entryId, summarized, model }` only after committing the checkpoint on this branch. It runs exclusively on the configured auxiliary small model with no silent fallback to the main conversation model: if the auxiliary model is missing, unavailable, incompatible, or fails, inspect the returned error and adjust configuration rather than retrying blindly. Pass `prompt` up to 4,096 UTF-16 units and 1 to 1,000 IDs in `dropIds` or `selectIds` (mutually exclusive). Invalid, foreign-branch, deleted, non-summarizable, live-tail, or empty selections fail before any model call.
