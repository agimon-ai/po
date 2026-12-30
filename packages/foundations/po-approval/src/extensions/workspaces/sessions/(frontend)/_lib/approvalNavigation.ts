import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';

/**
 * Opens an approval's session straight into its Approval group, where the request waits, when the host
 * can route to session destinations; otherwise opens the session plainly. Undefined without navigation.
 */
export function approvalSessionOpener(
  openSession: WebPluginSlotProps['openSession'],
  supportsSessionDestination: WebPluginSlotProps['supportsSessionDestination'],
): ((sessionId: string) => void) | undefined {
  if (openSession === undefined) return undefined;
  return (sessionId) => openSession(sessionId, supportsSessionDestination ? { destination: 'approval' } : undefined);
}
