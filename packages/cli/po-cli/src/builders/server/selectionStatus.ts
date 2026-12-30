import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import { domainStatus } from '@agimon-ai/po-domain';
import { statusText } from '@agimon-ai/po-preset';
export function publishHeadlessSelectionStatus(
  setStatus: (source: string, text: string | undefined) => void,
  selection: PoHeadlessSelection,
): void {
  setStatus('po-preset', statusText(selection.preset, selection.domains, selection.profile));
  setStatus('po-domain', domainStatus(selection.domains));
  setStatus('po-profile', selection.profile);
}
