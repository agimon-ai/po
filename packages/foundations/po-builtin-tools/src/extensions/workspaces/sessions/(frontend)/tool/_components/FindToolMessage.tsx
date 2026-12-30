import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import { MessageItem, MessageItemHeader, toolTone } from '@agimon-ai/po-web-components';

import { findCallView } from '../_lib/builtinToolView';
import { ListingBody } from './ListingBody';

const LIMIT_KEY = 'resultLimitReached';
const LIMIT_UNIT = 'results';

/** The find tool's timeline item: `pattern · path · N results` over Pi's listing lines. */
export function FindToolMessage(props: ToolMessageRenderProps) {
  const t = useT();
  const view = findCallView(props.args, t);
  return (
    <MessageItem tone={toolTone({ running: props.running, isError: props.isError })} expandable>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - Tool identifier matches the invocation. */}
          <MessageItemHeader title="find">
            <span data-testid="tool-call-find" className="flex min-w-0 flex-1 items-center gap-2">
              <span className="min-w-0 truncate text-po-text" title={view.primary}>
                {view.primary}
              </span>
              {view.details.length > 0 ? (
                <span className="min-w-0 truncate text-po-faint" title={view.details.join(' · ')}>
                  · {view.details.join(' · ')}
                </span>
              ) : null}
            </span>
          </MessageItemHeader>
          {expanded ? (
            <ListingBody tool="find" limitKey={LIMIT_KEY} limitUnit={LIMIT_UNIT} expanded props={props} />
          ) : null}
        </>
      )}
    </MessageItem>
  );
}
