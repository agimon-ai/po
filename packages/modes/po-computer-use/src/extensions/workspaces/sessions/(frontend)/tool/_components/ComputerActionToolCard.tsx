import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import { MessageItem, MessageItemHeader, toolTone } from '@agimon-ai/po-web-components';

import { computerActionCallParts, computerToolTitle } from '../_lib/computerToolView';
import { ComputerResultBody, computerResultExpandable } from './ComputerResultBody';

/**
 * The computer_action tool's timeline item: the action and the element it
 * targets in the header, the outcome as one line beneath. The action is what
 * Po did, so it stays whole; the element ref truncates first.
 */
export function ComputerActionToolCard(props: ToolMessageRenderProps) {
  const { toolName, args, running, isError } = props;
  const [kind, ...target] = computerActionCallParts(args);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={computerResultExpandable(props)}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={computerToolTitle(toolName)}>
            <span data-testid={`tool-call-${toolName}`} className="flex min-w-0 flex-1 items-baseline gap-2">
              {kind === undefined ? null : <span className="min-w-0 shrink truncate text-po-text">{kind}</span>}
              {target.length > 0 ? <span className="min-w-0 truncate text-po-dim">{target.join(' ')}</span> : null}
            </span>
          </MessageItemHeader>
          <ComputerResultBody props={props} expanded={expanded} />
        </>
      )}
    </MessageItem>
  );
}
