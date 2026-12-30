import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import { MessageItem, MessageItemHeader, toolTone } from '@agimon-ai/po-web-components';

import { computerExecCallSummary, computerExecPathParts } from '../_lib/computerToolView';
import { ComputerResultBody, computerResultExpandable } from './ComputerResultBody';

/**
 * The computer_exec tool's timeline item: the script path in the header, the
 * run laid out beneath it (figures, return value, first logs, final window).
 * A long path loses its folder first, so the script name stays readable.
 */
export function ComputerExecToolCard(props: ToolMessageRenderProps) {
  const { toolName, args, running, isError } = props;
  const path = computerExecPathParts(computerExecCallSummary(args));
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={computerResultExpandable(props)}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={toolName}>
            <span data-testid={`tool-call-${toolName}`} className="flex min-w-0 flex-1 items-baseline">
              {path.folder.length > 0 ? <span className="min-w-0 truncate text-po-dim">{path.folder}</span> : null}
              <span className="max-w-full shrink-0 truncate text-po-text">{path.name}</span>
            </span>
          </MessageItemHeader>
          <ComputerResultBody props={props} expanded={expanded} />
        </>
      )}
    </MessageItem>
  );
}
