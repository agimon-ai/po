import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import { MessageItem, MessageItemHeader, toolTone } from '@agimon-ai/po-web-components';

import { computerToolTitle } from '../_lib/computerToolView';
import { ComputerResultBody, computerResultExpandable } from './ComputerResultBody';

/**
 * The computer_state tool's timeline item: the observed window in the header,
 * the observation laid out beneath it (window, element count, element list).
 * The shell owns the frame, the outcome tone, the status badge, and the toggle.
 */
export function ComputerStateToolCard(props: ToolMessageRenderProps) {
  const { toolName, running, isError } = props;
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={computerResultExpandable(props)}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={computerToolTitle(toolName)}>
            <span data-testid={`tool-call-${toolName}`} className="min-w-0 flex-1 truncate text-po-text" />
          </MessageItemHeader>
          <ComputerResultBody props={props} expanded={expanded} />
        </>
      )}
    </MessageItem>
  );
}
