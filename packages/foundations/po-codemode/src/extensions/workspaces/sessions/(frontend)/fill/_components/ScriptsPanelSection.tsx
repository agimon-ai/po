import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Badge, Button, ChevronDownIcon, ChevronRightIcon, Dot, LiveDuration } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import { scriptInspectorTab } from '../../_components/ScriptInspectorPanel';
import { ScriptStopButton } from '../../_components/ScriptStopButton';
import { activeRecentScripts, scriptStopUiState } from '../../_lib/backgroundScriptsFeed';
import { backgroundScripts, requestScriptStop } from '../../_lib/backgroundScriptsStore';
import {
  formatRelativeAge,
  scriptActivitySubtitle,
  scriptDisplayName,
  scriptOutcomePresentation,
} from '../../_lib/scriptFormat';

/**
 * Background scripts section rendered inside RunnersPanel's optional `runner.panel` slot.
 * Shows live scripts first and collapses retained recent scripts behind one disclosure.
 */
export function ScriptsPanelSection({
  sessionId,
  canInteract: rawCanInteract,
  sendSessionFrame,
  openTransientTab,
}: WebPluginSlotProps) {
  const t = useT();
  const canInteract = rawCanInteract === true;
  const [recentExpanded, setRecentExpanded] = useState(false);
  const session = useStore(backgroundScripts.store, (state) => backgroundScripts.select(state, sessionId));
  const now = Date.now();
  const recent = activeRecentScripts(session, now);

  if (session.scripts.length === 0 && recent.length === 0) return null;

  const runningCount = session.scripts.length;
  const summaryParts: string[] = [];
  if (runningCount > 0) summaryParts.push(t('codemode.ui.runningCount', '{count} running', { count: runningCount }));
  if (recent.length > 0) summaryParts.push(t('codemode.ui.recentCount', '{count} recent', { count: recent.length }));

  return (
    <div data-testid="scripts-panel-section" className="flex flex-col gap-1 px-3 py-2 @lg:px-6">
      <div className="flex items-center justify-between gap-2 px-1">
        <span className="text-xs font-medium tracking-wide text-po-dim uppercase">
          {t('codemode.ui.backgroundScriptsHeading', 'Background scripts')}
        </span>
        <span className="text-xs text-po-dim">{summaryParts.join(' · ')}</span>
      </div>

      {session.scripts.map((script) => {
        const stopState = scriptStopUiState(session, script);
        const name = scriptDisplayName(script.label, t);
        const subtitle = scriptActivitySubtitle(script, t);
        const canInspect = script.inspectable === true && sessionId !== null;
        const canStop = sessionId !== null && canInteract && script.status === 'running';

        const rowBody = (
          <>
            <Dot tone="yellow" pulse={script.status === 'running'} />
            <span className="min-w-0 flex-1 truncate text-left text-sm font-semibold text-po-hi" title={script.label}>
              {name}
            </span>
            <span className="hidden shrink-0 text-xs text-po-dim @md:inline">{subtitle}</span>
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
          </>
        );

        return (
          <div
            key={script.id}
            data-testid={`scripts-panel-live-${script.id}`}
            className="flex min-w-0 flex-col gap-1 rounded-md hover:bg-po-panel"
          >
            <div className="flex min-w-0 items-center gap-1">
              {canInspect ? (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid={`scripts-panel-open-${script.id}`}
                  onClick={() => openTransientTab(scriptInspectorTab(script))}
                  className="min-w-0 flex-1 justify-start gap-2 px-1.5 hover:bg-transparent"
                >
                  {rowBody}
                </Button>
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-2 px-1.5 py-1">{rowBody}</div>
              )}
              {canStop && stopState !== 'retry' ? (
                <ScriptStopButton
                  name={name}
                  stopping={stopState === 'stopping'}
                  variant="ghost"
                  data-testid={`scripts-panel-stop-${script.id}`}
                  onStop={() => requestScriptStop(sendSessionFrame, sessionId, script.id)}
                />
              ) : null}
            </div>
            {canStop && stopState === 'retry' ? (
              <div className="flex flex-wrap items-center justify-between gap-1.5 px-2 pb-1">
                <Badge tone="red" size="xs">
                  {t('codemode.ui.couldNotStopLabel', 'Could not stop')}
                </Badge>
                <ScriptStopButton
                  name={name}
                  stopping={false}
                  retry
                  data-testid={`scripts-panel-stop-${script.id}`}
                  onStop={() => requestScriptStop(sendSessionFrame, sessionId, script.id)}
                />
              </div>
            ) : null}
          </div>
        );
      })}

      {recent.length > 0 ? (
        <div data-testid="scripts-panel-recent" className="flex flex-col gap-0.5">
          <Button
            variant="ghost"
            size="xs"
            data-testid="scripts-panel-recent-toggle"
            aria-expanded={recentExpanded}
            onClick={() => setRecentExpanded((open) => !open)}
            className="h-7 justify-start gap-1.5 px-1.5 text-xs text-po-dim"
          >
            {recentExpanded ? (
              <ChevronDownIcon aria-hidden className="size-3.5" />
            ) : (
              <ChevronRightIcon aria-hidden className="size-3.5" />
            )}
            <span>{t('codemode.ui.recentScriptsCount', 'Recent scripts ({count})', { count: recent.length })}</span>
          </Button>
          {recentExpanded ? (
            <div data-testid="scripts-panel-recent-list" className="flex flex-col gap-0.5 pl-2">
              {recent.map((entry) => {
                const name = scriptDisplayName(entry.label, t);
                const outcome = scriptOutcomePresentation(entry.outcome, t);
                const age = formatRelativeAge(entry.endedAt, now, t);
                const callsLabel =
                  entry.callsCount !== undefined
                    ? entry.callsCount === 1
                      ? t('codemode.ui.callCountOne', '{count} call', { count: 1 })
                      : t('codemode.ui.callCount', '{count} calls', { count: entry.callsCount })
                    : '';
                const meta = [callsLabel, age].filter((part) => part !== '').join(' · ');
                const canInspect = entry.inspectable && sessionId !== null;
                const inner = (
                  <>
                    <Dot tone={outcome.dotTone} size="xs" />
                    <span className="min-w-0 flex-1 truncate text-left text-sm font-medium text-po-hi">{name}</span>
                    <Badge tone={outcome.webBadgeTone} size="xs">
                      {outcome.label}
                    </Badge>
                    {meta ? <span className="shrink-0 text-xs text-po-dim">{meta}</span> : null}
                    {canInspect ? <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-po-dim" /> : null}
                  </>
                );
                return canInspect ? (
                  <Button
                    key={entry.id}
                    variant="ghost"
                    size="sm"
                    data-testid={`scripts-panel-recent-${entry.id}`}
                    onClick={() => openTransientTab(scriptInspectorTab(entry))}
                    className="min-w-0 justify-start gap-2 px-1.5"
                  >
                    {inner}
                  </Button>
                ) : (
                  <div
                    key={entry.id}
                    data-testid={`scripts-panel-recent-${entry.id}`}
                    className="flex min-w-0 items-center gap-2 px-1.5 py-1"
                  >
                    {inner}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
