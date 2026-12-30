import type { DialogPromptContribution, ToolPromptContribution, ToolPromptDialog } from '@agimon-ai/po-core/web';

import { HOST_SLOTS, pluginToolRenderer, sessionToolRenderer, slotFills } from './pluginRegistry';
import type { DialogRequest, SessionState, ToolEntry } from './sessionModel';

/**
 * Which running tool, if any, owns the open extension UI request.
 *
 * The composer and the dialog have to agree, or the reader gets both surfaces
 * or neither, so the verdict is one pure function they both read rather than
 * a flag each keeps. It is pure for the same reason the rest of sessionModel
 * is: the interesting cases are combinations of session state, and none of
 * them need a browser to exercise.
 *
 * The pairing is an inference. Pi's protocol does not say which tool a request
 * belongs to, only that one is open, so this reads the newest running tool
 * whose plugin declared a prompt and lets that plugin confirm the request is
 * its own. A tool that declares no prompt never participates, and a request no
 * prompt claims stays with the host's dialog.
 */
export interface ToolPromptClaim {
  entry: ToolEntry;
  prompt: ToolPromptContribution;
  dialog: ToolPromptDialog;
}

export interface DialogPromptClaim {
  entry?: undefined;
  prompt: DialogPromptContribution;
  dialog: ToolPromptDialog;
}

export type ComposerPromptClaim = ToolPromptClaim | DialogPromptClaim;
/** The request as a plugin reads it; the same fields, without the host's own type. */
function promptDialog(dialog: DialogRequest): ToolPromptDialog {
  return {
    id: dialog.id,
    method: dialog.method,
    title: dialog.title,
    message: dialog.message,
    options: dialog.options,
    placeholder: dialog.placeholder,
    prefill: dialog.prefill,
    ...(dialog.approval === undefined ? {} : { approval: dialog.approval }),
  };
}

/** The three facts the verdict rests on, so a caller can memoize on exactly those. */
export type ToolPromptInput = Pick<SessionState, 'dialog' | 'entries' | 'activeTools' | 'statuses'>;

/**
 * `spokenFor` is a request some other surface has already taken: the one the
 * selection bar claimed with a click, or one whose prompt threw and handed it
 * back. Passed in rather than read, because both live in stores and this layer
 * sits below them so that every surface can reach it.
 */
export function toolPromptClaim(
  state: ToolPromptInput,
  spokenFor: string | null,
  sessionId?: string,
): ComposerPromptClaim | null {
  const request = state.dialog;
  if (request === null) return null;
  if (spokenFor === request.id) return null;

  const dialog = promptDialog(request);
  // A dialog-owned prompt needs no guessed tool pairing, including parallel code-mode calls.
  for (const fill of slotFills(HOST_SLOTS.dialogPrompt, sessionId)) {
    const prompt = fill.data as Partial<DialogPromptContribution> | undefined;
    if (typeof prompt?.claims !== 'function' || typeof prompt.component !== 'function') continue;
    try {
      if (prompt.claims(dialog)) return { prompt: prompt as DialogPromptContribution, dialog };
    } catch {
      // A broken claim leaves the generic answer surface reachable.
      continue;
    }
  }
  // An approval must never be taken by another tool's broad prompt matcher.
  if (dialog.approval !== undefined) return null;
  // Live tools are kept outside the protocol-owned transcript. Search those
  // first, then fall back to timeline tools for threads and direct frame clients.
  const groups = [state.activeTools, state.entries] as const;
  for (const entries of groups) {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry === undefined || entry.kind !== 'tool' || !entry.running) continue;
      const renderer =
        sessionId === undefined
          ? pluginToolRenderer(entry.name, state.statuses, entry.result?.details)
          : sessionToolRenderer(sessionId, entry.name, state.statuses, entry.result?.details);
      const prompt = renderer?.prompt;
      if (prompt === undefined) continue;
      try {
        if (prompt.claims?.(dialog, entry.args) === false) continue;
      } catch {
        // A broken claimant must leave the host's answer and cancellation surface reachable.
        continue;
      }
      return { entry, prompt, dialog };
    }
  }
  return null;
}
