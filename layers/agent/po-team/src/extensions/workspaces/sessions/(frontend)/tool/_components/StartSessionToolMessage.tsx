import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  ArrowRightIcon,
  Button,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-web-components';

export function StartSessionToolMessage({
  args,
  result,
  output,
  running,
  isError,
  openSession,
}: ToolMessageRenderProps) {
  const t = useT();
  const details = result?.details;
  const sessionId =
    details && typeof details === 'object' && 'sessionId' in details && typeof details.sessionId === 'string'
      ? details.sessionId
      : '';
  const promptError =
    details && typeof details === 'object' && 'promptError' in details && typeof details.promptError === 'string'
      ? details.promptError.trim()
      : '';
  return (
    <MessageItem tone={toolTone({ running, isError })}>
      {/* no-untranslated-jsx: ignore - tool identifier */}
      <MessageItemHeader title="start_session">
        <span className="min-w-0 truncate font-semibold text-po-hi">
          {typeof args.name === 'string' ? args.name : ''}
        </span>
      </MessageItemHeader>
      <MessageItemBody className="flex flex-col gap-2">
        {typeof args.brief === 'string' ? (
          <p className="whitespace-pre-wrap break-words text-base text-po-text">{args.brief}</p>
        ) : null}
        {typeof args.workspaceId === 'string' ? (
          <p className="break-all text-sm text-po-dim">
            {t('team.ui.workspace', 'Workspace:')} <span className="font-mono">{args.workspaceId}</span>
          </p>
        ) : null}
        {isError ? (
          <p role="alert" className="whitespace-pre-wrap break-words text-base text-po-red">
            {output || t('team.ui.sessionCouldNotBeStarted', 'Session could not be started')}
          </p>
        ) : running ? (
          <MessageItemStatus tone="running">{t('team.ui.startingSession', 'Starting session')}</MessageItemStatus>
        ) : sessionId ? (
          <div className="flex flex-col gap-2">
            {promptError ? (
              <>
                <MessageItemStatus tone="error">
                  {t('team.ui.sessionStartedPromptFailed', 'Session started, first prompt failed')}
                </MessageItemStatus>
                <p
                  role="alert"
                  data-testid="start-session-prompt-error"
                  className="rounded-md border border-po-edge-yellow bg-po-tint-yellow px-3 py-2 text-sm break-words text-po-text"
                >
                  {promptError}
                </p>
              </>
            ) : (
              <MessageItemStatus tone="ok">{t('team.ui.sessionStarted', 'Session started')}</MessageItemStatus>
            )}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <p className="break-all font-mono text-sm text-po-dim">{sessionId}</p>
              {openSession ? (
                <Button
                  variant="link"
                  size="sm"
                  data-testid="tool-result-start-session-open"
                  onClick={() => openSession(sessionId)}
                  className="h-auto gap-1 px-0 text-sm text-po-green"
                >
                  {t('team.ui.openSession', 'Open session')}
                  <ArrowRightIcon aria-hidden className="size-3.5" />
                </Button>
              ) : null}
            </div>
          </div>
        ) : output ? (
          <p className="whitespace-pre-wrap break-words text-base text-po-dim">{output}</p>
        ) : null}
      </MessageItemBody>
    </MessageItem>
  );
}
