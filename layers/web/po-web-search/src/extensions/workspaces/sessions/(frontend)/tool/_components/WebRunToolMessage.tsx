import { useT, type ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  Button,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  resultTextLines,
  toolTone,
} from '@agimon-ai/po-web-components';

import { webRunToolView } from '../_lib/webRunToolView';

/** Collapsed by default; `defaultExpanded` lets a story show the body. */
export function WebRunToolMessage(props: ToolMessageRenderProps & { defaultExpanded?: boolean }) {
  const { result, output, running, isError, defaultExpanded = false } = props;
  const t = useT();
  const view = webRunToolView(props, t);
  const access =
    view.access === 'cached'
      ? t('webSearch.access.cached', 'cached')
      : view.access === 'indexed'
        ? t('webSearch.access.indexed', 'indexed')
        : view.access === 'live'
          ? t('webSearch.access.live', 'live')
          : '';
  const label =
    access && view.sharedConversation
      ? t('webSearch.access.conversation', '{access} · with recent conversation', { access })
      : access;
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable defaultExpanded={defaultExpanded}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={t('webSearch.title', 'web search')}>
            <span data-testid="tool-call-web_run" className="min-w-0 flex-1 truncate text-po-text">
              {view.summary}
            </span>
            {label ? <span className="shrink-0 text-po-faint">{label}</span> : null}
          </MessageItemHeader>
          {expanded ? (
            <MessageItemBody data-testid="tool-result-web_run" className="flex flex-col gap-2">
              {running ? (
                <MessageItemStatus tone="running">{t('webSearch.searching', 'searching')}</MessageItemStatus>
              ) : null}
              {isError ? <MessageItemStatus tone="error">{t('webSearch.failed', 'failed')}</MessageItemStatus> : null}
              {!isError && view.sources.length > 0 ? (
                <ul aria-label={t('webSearch.sources', 'Sources')} className="flex flex-col gap-1">
                  {view.sources.map((source) => (
                    <li key={source.url} className="min-w-0 truncate">
                      <a
                        href={source.url}
                        target="_blank"
                        rel="noreferrer"
                        className="text-po-blue underline decoration-po-blue/50"
                      >
                        {source.label}
                      </a>
                    </li>
                  ))}
                </ul>
              ) : null}
              {resultTextLines(result, output).map((line, index) => (
                <span
                  key={`${String(index)}-${line}`}
                  className={`whitespace-pre-wrap break-words ${isError ? 'text-po-red' : 'text-po-dim'}`}
                >
                  {line}
                </span>
              ))}
              {isError && view.authFailure?.kind === 'sign_in_required' && props.openSettings ? (
                <div className="pt-1">
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-11"
                    data-testid="po-feature-sign-in-cta"
                    onClick={() => props.openSettings?.('providers', { anchor: 'openai-codex' })}
                  >
                    {t('webSearch.signInInProviders', 'Sign in to OpenAI Codex')}
                  </Button>
                </div>
              ) : null}
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}
