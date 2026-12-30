import type { ChildConversationSpec, WebPluginSlotProps, t as Translate } from '@agimon-ai/po-core/web';
import { useLayoutEffect, useEffect, useRef, useState } from 'react';

import type { SubagentRun, RunControlV2 } from '../../../../../types/webSubagents';
import { canControl } from './control';
import { agentDisplay, agentTabLabel } from './format';

export function useChildRun(
  t: typeof Translate,
  host: Pick<WebPluginSlotProps, 'canInteract' | 'surfaceVisible' | 'ownerLiveStatus' | 'updateTransientTabLabel'>,
  sessionId: string | null,
  run: SubagentRun | undefined,
  display: { shortId: string; label: string } | undefined,
  tabId: string,
  controls: RunControlV2,
  live: boolean,
  stopping: boolean,
  uncertain: boolean,
) {
  const [error, setError] = useState<string>();
  const current = useRef(host);
  useLayoutEffect(() => {
    current.current = host;
    return () => {
      current.current = { canInteract: false };
    };
  }, [host]);
  const canInteract = () =>
    canControl(current.current) &&
    current.current.ownerLiveStatus?.authGeneration === host.ownerLiveStatus?.authGeneration;
  const label = run && display ? agentTabLabel(run, display.label) : undefined;
  const update = host.updateTransientTabLabel;
  useEffect(() => {
    if (label) update?.(tabId, label);
  }, [label, tabId, update]);
  if (!run || !display || !sessionId) return undefined;
  const who = agentDisplay(run);
  const target =
    live && !stopping && canControl(host) ? controls.resolveTarget({ sessionId, runId: run.runId }) : undefined;
  const stop = t('team.ui.stop', 'Stop');
  const warning = uncertain ? t('team.ui.control.stopUnknown', 'Stop is unconfirmed. Check the run status.') : error;
  const spec: ChildConversationSpec = {
    source: { kind: 'thread', threadId: run.runId },
    identity: { name: who.name, role: who.role, avatarSeed: who.seed, shortId: display.shortId },
    notice: warning
      ? { tone: 'warning', text: warning }
      : stopping
        ? { tone: 'neutral', text: t('team.ui.stopping', 'Stopping…') }
        : undefined,
    readOnly:
      !target && !stopping
        ? { reason: t('team.ui.guidanceIsUnavailableForThisRun', 'Guidance is unavailable for this run.') }
        : undefined,
    menu: target
      ? [
          {
            id: 'stop',
            label: stop,
            tone: 'danger',
            confirm: {
              title: t('team.ui.control.confirm', 'Stop {name}?', { name: target.label }),
              description: t('team.ui.control.noUndo', 'This cannot be undone.'),
              confirmLabel: stop,
            },
            onPress: async () => {
              const result = await controls.stopWithOutcome({ ...target, canInteract });
              setError(result.status === 'refused' ? result.error : undefined);
            },
          },
        ]
      : undefined,
    steer: target?.canSteer
      ? {
          draftTarget: {
            kind: 'team-run',
            hostId: sessionId.includes('/') ? sessionId.split('/')[0]! : 'local',
            key: run.runId,
          },
          placeholder: t('team.ui.control.guide', 'Guide {name}…', { name: target.label }),
          send: (message) => controls.steerWithOutcome({ ...target, message, canInteract }),
        }
      : undefined,
  };
  return spec;
}
