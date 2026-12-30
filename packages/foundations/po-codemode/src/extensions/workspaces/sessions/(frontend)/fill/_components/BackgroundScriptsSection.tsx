import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Badge, Button, ChevronRightIcon, Dot, LiveDuration } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import { scriptInspectorTab } from '../../_components/ScriptInspectorPanel';
import { ScriptStopButton } from '../../_components/ScriptStopButton';
import { scriptStopUiState } from '../../_lib/backgroundScriptsFeed';
import { backgroundScripts, requestScriptStop } from '../../_lib/backgroundScriptsStore';
import { scriptActivitySubtitle, scriptDisplayName } from '../../_lib/scriptFormat';

/**
 * The session's live background `exec` scripts, ordered above shell runners in
 * the dock's Runners group. Rows become clickable inspector openers only when
 * `script.inspectable === true`; Stop remains available on legacy hosts too.
 */
export function BackgroundScriptsSection({
  sessionId,
  canInteract: rawCanInteract,
  sendSessionFrame,
  openTransientTab,
}: WebPluginSlotProps) {
  const t = useT();
  const canInteract = rawCanInteract === true;
  const session = useStore(backgroundScripts.store, (state) => backgroundScripts.select(state, sessionId));
  if (session.scripts.length === 0) return null;
  return (
    <div data-testid="activity-background-scripts" className="flex flex-col gap-0.5">
      {session.scripts.map((script) => {
        const stopState = scriptStopUiState(session, script);
        const name = scriptDisplayName(script.label, t);
        const subtitle = scriptActivitySubtitle(script, t);
        const canInspect = script.inspectable === true && sessionId !== null;
        const canStop = sessionId !== null && canInteract && script.status === 'running';

        const inner = (
          <>
            <span className="flex min-w-0 items-center gap-1.5">
              <Dot tone="yellow" pulse={script.status === 'running'} />
              <span
                className="min-w-0 flex-1 truncate text-left text-base font-semibold text-po-hi"
                title={script.label}
              >
                {name}
              </span>
              {script.status === 'reporting' ? (
                <span className="shrink-0 text-xs text-po-dim">
                  {t('codemode.ui.wrappingUpProgress', 'Wrapping up…')}
                </span>
              ) : (
                <LiveDuration
                  label={t('codemode.ui.up', 'up')}
                  since={Date.parse(script.startedAt)}
                  className="shrink-0 text-xs text-po-dim"
                />
              )}
              {canInspect ? <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-po-dim" /> : null}
            </span>
            <span className="truncate pl-3 text-left text-xs text-po-dim">{subtitle}</span>
          </>
        );

        return (
          <div
            key={script.id}
            data-testid={`activity-background-script-${script.id}`}
            className="flex min-w-0 flex-col gap-1 rounded-md hover:bg-po-panel"
          >
            <div className="flex min-w-0 items-start gap-1">
              {canInspect ? (
                <Button
                  variant="ghost"
                  size="card"
                  data-testid={`activity-background-script-open-${script.id}`}
                  aria-label={t('codemode.ui.inspectScriptName', 'Inspect script: {name}', { name })}
                  onClick={() => openTransientTab(scriptInspectorTab(script))}
                  className="min-w-0 flex-1 flex-col items-stretch gap-0.5 rounded-md px-1 py-1 hover:bg-transparent"
                >
                  {inner}
                </Button>
              ) : (
                <div className="flex min-w-0 flex-1 flex-col gap-0.5 px-1 py-1">{inner}</div>
              )}
              {canStop && stopState !== 'retry' ? (
                <ScriptStopButton
                  name={name}
                  stopping={stopState === 'stopping'}
                  variant="ghost"
                  data-testid={`activity-background-script-stop-${script.id}`}
                  className="mt-1 shrink-0"
                  onStop={() => requestScriptStop(sendSessionFrame, sessionId, script.id)}
                />
              ) : null}
            </div>
            {canStop && stopState === 'retry' ? (
              <div
                data-testid={`activity-background-script-retry-${script.id}`}
                className="flex flex-wrap items-center justify-between gap-1.5 px-1 pb-1 pl-4"
              >
                <Badge tone="red" size="xs">
                  {t('codemode.ui.couldNotStopLabel', 'Could not stop')}
                </Badge>
                <ScriptStopButton
                  name={name}
                  stopping={false}
                  retry
                  data-testid={`activity-background-script-stop-${script.id}`}
                  onStop={() => requestScriptStop(sendSessionFrame, sessionId, script.id)}
                />
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
