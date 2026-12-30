import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-web-components';

import { resultText, searchQuery, skillMatches } from '../_lib/skillToolView';

/**
 * The search_skills tool's timeline item: the query (or "all skills") and the
 * match count in the header and, once expanded, each match by name with its
 * description.
 */
export function SearchSkillsToolMessage({ args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const query = searchQuery(args);
  const matches = result === null || isError ? [] : skillMatches(result, output);
  const count =
    result === null || isError ? undefined : `${matches.length} ${matches.length === 1 ? 'skill' : 'skills'}`;
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - Preserve the technical tool identifier. */}
          <MessageItemHeader title="search_skills">
            <span data-testid="tool-call-search_skills" className="flex min-w-0 flex-1 items-center gap-2">
              {query === undefined ? (
                <span className="truncate text-po-dim">{t('skill.ui.allSkills', 'all skills')}</span>
              ) : (
                <span className="truncate text-po-text">{query}</span>
              )}
              {count !== undefined ? <span className="shrink-0 text-po-faint">· {count}</span> : null}
            </span>
          </MessageItemHeader>
          {!expanded ? null : isError ? (
            <MessageItemBody data-testid="tool-result-search_skills" className="flex flex-col">
              <span className="whitespace-pre-wrap break-words text-po-red">{resultText(result, output)}</span>
            </MessageItemBody>
          ) : result === null ? (
            running ? (
              <MessageItemBody data-testid="tool-result-search_skills">
                <MessageItemStatus tone="running">{t('skill.ui.running', 'running')}</MessageItemStatus>
              </MessageItemBody>
            ) : null
          ) : matches.length === 0 ? (
            <MessageItemBody data-testid="tool-result-search_skills">
              <span className="text-po-dim">{t('skill.ui.noSkillsMatch', 'No skills match.')}</span>
            </MessageItemBody>
          ) : (
            <MessageItemBody data-testid="tool-result-search_skills" className="flex flex-col gap-2">
              {matches.map((match) => (
                <span key={match.name} className="flex flex-col">
                  <span className="font-semibold text-po-hi">{match.name}</span>
                  {match.description.length > 0 ? (
                    <span className="text-sm text-po-dim">{match.description}</span>
                  ) : null}
                </span>
              ))}
            </MessageItemBody>
          )}
        </>
      )}
    </MessageItem>
  );
}
