import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  Button,
  Markdown,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { loadSkillName, resultText, skillBody, skillPreview } from '../_lib/skillToolView';

/**
 * The instructions, opened on their first lines with an explicit Show more,
 * as the phone's Markdown pages a long body. A skill runs to hundreds of
 * lines; dropping all of them into the transcript at once buries the turn.
 */
function SkillBody({ body }: { body: string }) {
  const t = useT();
  const [full, setFull] = useState(false);
  const preview = skillPreview(body);
  const showAll = full || preview.hidden === 0;
  return (
    <MessageItemBody data-testid="tool-result-load_skill" className="flex flex-col gap-2">
      <Markdown text={showAll ? body : preview.text} />
      {showAll ? null : (
        <span className="flex items-center gap-2">
          <span className="text-sm text-po-dim">
            {t('skill.ui.moreLines', '{count} more lines', { count: preview.hidden })}
          </span>
          <Button variant="ghost" size="sm" onClick={() => setFull(true)}>
            {t('skill.ui.showMore', 'Show more')}
          </Button>
        </span>
      )}
    </MessageItemBody>
  );
}

/**
 * The load_skill tool's timeline item: the skill name in the header and, once
 * expanded, the instructions the agent read, frontmatter dropped. A missing
 * skill shows the tool's message in red instead.
 */
export function LoadSkillToolMessage({ args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const name = loadSkillName(args);
  const body = result === null || isError ? '' : skillBody(resultText(result, output));
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - Preserve the technical tool identifier. */}
          <MessageItemHeader title="load_skill">
            <span data-testid="tool-call-load_skill" className="flex min-w-0 flex-1 items-center gap-2">
              <span className="truncate text-po-text">{name}</span>
            </span>
          </MessageItemHeader>
          {!expanded ? null : isError ? (
            <MessageItemBody data-testid="tool-result-load_skill" className="flex flex-col">
              <span className="whitespace-pre-wrap break-words text-po-red">{resultText(result, output)}</span>
            </MessageItemBody>
          ) : result === null ? (
            running ? (
              <MessageItemBody data-testid="tool-result-load_skill">
                <MessageItemStatus tone="running">{t('skill.ui.running', 'running')}</MessageItemStatus>
              </MessageItemBody>
            ) : null
          ) : body.length === 0 ? null : (
            <SkillBody body={body} />
          )}
        </>
      )}
    </MessageItem>
  );
}
