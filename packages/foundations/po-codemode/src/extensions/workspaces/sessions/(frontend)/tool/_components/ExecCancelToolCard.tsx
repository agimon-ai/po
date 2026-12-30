import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import { MessageItem, MessageItemHeader } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import { backgroundScripts } from '../../_lib/backgroundScriptsStore';
import { execCancelToolName, execCancelView } from '../_lib/execToolView';

/** The exec_cancel tool's timeline item: which script the agent stopped and where the stop landed, never a raw id. */
export function ExecCancelToolCard({ args, result, running, isError, sessionId }: ToolMessageRenderProps) {
  const t = useT();
  const session = useStore(backgroundScripts.store, (state) => backgroundScripts.select(state, sessionId));
  const view = execCancelView(args, result, { running, isError, scripts: session.scripts }, t);
  return (
    <MessageItem tone={view.tone}>
      <MessageItemHeader title={execCancelToolName} {...(view.badge === undefined ? {} : { badge: view.badge })}>
        <span data-testid={`tool-call-${execCancelToolName}`} className="min-w-0 flex-1 truncate text-po-text">
          {view.summary}
        </span>
        {view.reason === undefined ? null : (
          <span className="min-w-0 shrink truncate text-sm text-po-dim" title={view.reason}>
            {view.reason}
          </span>
        )}
      </MessageItemHeader>
    </MessageItem>
  );
}
