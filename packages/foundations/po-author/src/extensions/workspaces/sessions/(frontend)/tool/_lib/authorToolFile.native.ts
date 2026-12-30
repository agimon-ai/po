import type { ToolResultView } from '@agimon-ai/po-core/native';
import type { TransientTab } from '@agimon-ai/po-core/web';

import { authorNativeOpenSourceAction } from '../../_components/AuthorDocumentPanel.native';
import { authorNotePath } from '../../_lib/authorNotes';

/** Read only server result details, never the unvalidated requested path. */
export function nativeAuthorToolFile(result: ToolResultView | null): { path: string; alias?: string } | undefined {
  const details = result?.details;
  if (typeof details !== 'object' || details === null || !('path' in details) || typeof details.path !== 'string')
    return undefined;
  const path = authorNotePath(details.path);
  if (path === undefined) return undefined;
  const alias =
    'alias' in details && typeof details.alias === 'string' && details.alias.trim() !== '' ? details.alias : undefined;
  return { path, ...(alias === undefined ? {} : { alias }) };
}

/** Unsupported results remain a readable tool card instead of breaking live frame delivery. */
export function nativeAuthorToolTab(sessionId: string | null, result: ToolResultView | null): TransientTab | undefined {
  const file = nativeAuthorToolFile(result);
  if (sessionId === null || sessionId.trim() === '' || file === undefined) return undefined;
  try {
    const tab = authorNativeOpenSourceAction.createTab({ sessionId, path: file.path });
    return file.alias === undefined ? tab : { ...tab, label: `${file.alias} · ${tab.label}` };
  } catch {
    // The native opener refuses unsupported file types. Do not turn those tool results into navigation errors.
    return undefined;
  }
}
