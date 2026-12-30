import type { WebPluginRuntime } from '@agimon-ai/po-core/web';

import { reconcileAuthorTabs } from '../../_components/AuthorDocumentPanel';
import { startAuthorAnnotationPersistence } from '../../_lib/authorAnnotationPersistence';
import { startAuthorBrowserBridge } from '../../_lib/authorBrowserBridge';
import { authorWorkspace } from '../../_lib/authorWorkspaceStore';
import { recordAuthorCaptureStatus, recordAuthorComposerSubmission } from './authorRequestLifecycle';

/** Asks the browser to confirm leaving while any Author document still holds unsaved edits. */
export function guardAuthorUnsavedEdits(event: BeforeUnloadEvent): void {
  if (!Object.values(authorWorkspace.store.state.documents).some((document) => document.revisions.length > 0)) return;
  event.preventDefault();
  // Older browsers still read returnValue; the text itself is never shown.
  event.returnValue = '';
}

export function startAuthorBrowserLifecycle(runtime: WebPluginRuntime): () => Promise<void> {
  const stopBridge = startAuthorBrowserBridge(runtime, reconcileAuthorTabs);
  const stopPersistence = startAuthorAnnotationPersistence();
  const stopSubmissions = runtime.onComposerSubmitted?.(recordAuthorComposerSubmission) ?? (() => undefined);
  const stopCaptureStatus = runtime.onCaptureStatus?.(recordAuthorCaptureStatus) ?? (() => undefined);
  globalThis.window?.addEventListener('beforeunload', guardAuthorUnsavedEdits);
  return async () => {
    globalThis.window?.removeEventListener('beforeunload', guardAuthorUnsavedEdits);
    stopSubmissions();
    stopCaptureStatus();
    stopBridge();
    await stopPersistence().catch(() => undefined);
  };
}
