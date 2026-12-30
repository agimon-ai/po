import {
  isReadAuthorized,
  useT,
  type ChildConversationAction,
  type ChildConversationSpec,
} from '@agimon-ai/po-core/web';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-web-components';
import { useEffect, useId, useRef, useState } from 'react';

import { splitHostId } from '../../lib/hostIdentity';
import { childDraftKey, childDraftStore, updateChildDraft, type DraftScope } from '../../stores/childDraftStore';
import { useSessionLiveStatus } from '../../stores/sessionLiveStatusStore';
import { threadStoreKey } from '../../stores/threadStore';
import { ChildGuidanceComposer } from './ChildGuidanceComposer';
import { ChildTranscriptSurfaceContext, childTranscriptCapabilities } from './ChildTranscriptSurface';
import {
  releaseResponseActivitySurface,
  responseActivityStoreFor,
  ResponseActivitySheet,
} from './quiet/ResponseActivitySheet';
import { SessionTranscriptView } from './SessionTranscriptView';
import { ThreadView, type ChildTranscriptPresentation } from './ThreadView';

export interface ChildConversationProps extends ChildTranscriptPresentation {
  ownerSessionId: string;
  spec: ChildConversationSpec;
  watch: (sessionId: string) => () => void;
  variant?: 'quiet' | 'classic';
  focused?: boolean;
  surfaceId?: string;
  presentation?: 'docked' | 'modal';
  container?: HTMLElement | null;
}
export function ChildConversation(props: ChildConversationProps) {
  const { ownerSessionId, spec } = props;
  const t = useT();
  const instance = useId();
  const [refreshFrom, setRefreshFrom] = useState<string>();
  const contentSessionId = spec.source.kind === 'session' ? spec.source.sessionId : ownerSessionId;
  const owner = useSessionLiveStatus(ownerSessionId);
  const source = useSessionLiveStatus(contentSessionId);
  if (
    !owner ||
    !source ||
    !isReadAuthorized(owner) ||
    !isReadAuthorized(source) ||
    splitHostId(ownerSessionId)?.hostId !== splitHostId(contentSessionId)?.hostId
  )
    return (
      <div role="status" className="p-4 text-po-dim">
        {spec.back ? <Button onClick={spec.back.onPress}>{spec.back.label}</Button> : null}
        {t('webDashboard.child.unavailable', 'Conversation unavailable')}
      </div>
    );
  const storeKey =
    spec.source.kind === 'thread' ? threadStoreKey(ownerSessionId, spec.source.threadId) : contentSessionId;
  const scope: DraftScope = {
    ownerSessionId,
    contentSessionId,
    generation: owner.authGeneration,
    sourceGeneration: source.authGeneration,
    target: spec.steer?.draftTarget ?? { hostId: '', kind: 'team-run', key: storeKey },
  };
  const interactive =
    owner.authorization === 'interactive' &&
    (source.authorization === 'interactive' ||
      (scope.target.kind === 'yaml-step' && source.authorization === 'read-only'));
  return (
    <ConversationSurface
      key={JSON.stringify([storeKey, childDraftKey(scope)])}
      {...props}
      refreshFrom={refreshFrom}
      onRefreshFrom={setRefreshFrom}
      interactive={interactive}
      scope={scope}
      storeKey={storeKey}
      surfaceId={props.surfaceId ?? instance}
    />
  );
}
function ConversationSurface({
  ownerSessionId,
  spec,
  watch,
  variant = 'classic',
  focused = true,
  presentation,
  container,
  renderTurn,
  showThinking,
  scrollerClassName,
  replyPortrait,
  scope,
  interactive,
  refreshFrom,
  onRefreshFrom,
  storeKey,
  surfaceId,
}: ChildConversationProps & {
  scope: DraftScope;
  refreshFrom?: string;
  onRefreshFrom: (key?: string) => void;
  interactive: boolean;
  storeKey: string;
  surfaceId: string;
}) {
  const t = useT();
  const [details, setDetails] = useState(false);
  const [confirm, setConfirm] = useState<ChildConversationAction>();
  const input = useRef<HTMLTextAreaElement>(null);
  const quiet = variant === 'quiet';
  const steer = interactive && !spec.readOnly ? spec.steer : undefined;
  const capabilities = childTranscriptCapabilities(true, !!steer && focused && !steer.disabledReason);
  const transcript = { renderTurn, showThinking, scrollerClassName, replyPortrait, capabilities };
  useEffect(() => () => releaseResponseActivitySurface(surfaceId), [surfaceId]);
  const escape = () => {
    const activity = responseActivityStoreFor(surfaceId);
    if (confirm) setConfirm(undefined);
    else if (activity.state) activity.setState(() => null);
    else if (details) setDetails(false);
    else if (focused && interactive)
      setConfirm(spec.menu?.find((action) => action.tone === 'danger' && action.confirm && !action.disabled));
  };
  const onQuote = (text: string) => {
    if (!capabilities.allowQuote) return;
    const draft = childDraftStore.state.get(childDraftKey(scope))?.draft;
    if (draft?.pending || draft?.held || draft?.conflict) return;
    updateChildDraft(scope, {
      text: [
        draft?.text,
        text
          .split('\n')
          .map((line) => '> ' + line)
          .join('\n') + '\n',
      ]
        .filter(Boolean)
        .join('\n'),
    });
    input.current?.focus();
  };
  const identity = spec.identity;
  const action = spec.menu?.find(
    (item) =>
      item.id === confirm?.id &&
      item.confirm?.title === confirm.confirm?.title &&
      item.confirm?.description === confirm.confirm?.description &&
      item.confirm?.confirmLabel === confirm.confirm?.confirmLabel,
  );
  const invoke = (item: ChildConversationAction) => {
    if (item.disabled || !interactive || !focused) return;
    if (item.confirm) setConfirm(item);
    else void item.onPress();
  };
  return (
    <ChildTranscriptSurfaceContext.Provider
      value={{ surfaceId, storeKey, ownerSessionId, source: spec.source, capabilities, onQuote }}
    >
      <section
        className="flex min-h-0 min-w-0 flex-1"
        aria-label={identity.name}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !e.defaultPrevented && (confirm || details)) {
            e.stopPropagation();
            escape();
          }
        }}
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-2">
            {spec.back ? (
              <Button size="sm" variant="ghost" onClick={spec.back.onPress}>
                {spec.back.label}
              </Button>
            ) : null}
            {/* Same words as the tab that opened it: name, then role, then the short id. */}
            <h2 className="flex min-w-0 flex-1 items-center gap-2 text-base font-semibold text-po-hi">
              <span className="truncate">{identity.name}</span>
              {identity.role ? (
                <span className="min-w-0 shrink truncate font-normal text-po-dim">· {identity.role}</span>
              ) : null}
              <span className="shrink-0 font-mono text-sm font-normal text-po-dim">{identity.shortId}</span>
            </h2>
            {spec.status ? (
              <span className={spec.status.tone === 'error' ? 'text-po-red' : 'text-po-dim'}>{spec.status.label}</span>
            ) : null}
            {spec.primaryAction ? (
              <Button size="sm" onClick={spec.primaryAction.onPress}>
                {spec.primaryAction.label}
              </Button>
            ) : null}
            {spec.details || identity.detail || identity.phase ? (
              <Button
                size="sm"
                variant="ghost"
                aria-haspopup="dialog"
                aria-expanded={details}
                onClick={() => setDetails(true)}
              >
                {t('webDashboard.child.details', 'Details')}
              </Button>
            ) : null}
            {spec.menu?.length ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon-md" aria-label={t('webDashboard.child.actions', 'Actions')}>
                    <KebabIcon className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  {spec.menu.map((item) => (
                    <DropdownMenuItem
                      key={item.id}
                      disabled={item.disabled || !interactive || !focused}
                      onSelect={() => invoke(item)}
                    >
                      {item.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </header>
          <Sheet
            modal={!container}
            open={details}
            onOpenChange={(next) => {
              if (!next) setDetails(false);
            }}
          >
            <SheetContent
              data-testid="child-details-sheet"
              container={container ?? undefined}
              contained={!!container}
              aria-describedby={undefined}
            >
              <SheetHeader closeLabel={t('webDashboard.child.closeDetails', 'Close details')}>
                <div className="flex min-w-0 flex-col">
                  <SheetTitle>{identity.role ? identity.name + ' · ' + identity.role : identity.name}</SheetTitle>
                  {identity.phase || identity.detail || spec.status ? (
                    <SheetDescription className="truncate">
                      {[spec.status?.label, identity.phase, identity.detail].filter(Boolean).join(' · ')}
                    </SheetDescription>
                  ) : null}
                </div>
              </SheetHeader>
              <SheetBody className="gap-4 py-4">{spec.details}</SheetBody>
            </SheetContent>
          </Sheet>
          {action?.confirm ? (
            <div role="alert" className="flex flex-wrap items-center gap-2 border-y border-po-border p-3">
              <strong>{action.confirm.title}</strong>
              {action.confirm.description}
              <Button onClick={() => setConfirm(undefined)}>
                {action.confirm.cancelLabel ?? t('webDashboard.child.cancel', 'Cancel')}
              </Button>
              <Button
                variant="danger"
                disabled={action.disabled || !interactive || !focused}
                onClick={() => {
                  setConfirm(undefined);
                  void action.onPress();
                }}
              >
                {action.confirm.confirmLabel}
              </Button>
            </div>
          ) : null}
          {spec.notice ? (
            <div role="status" className="px-3 py-2 text-po-hi">
              {spec.notice.text}{' '}
              {spec.notice.action ? (
                <Button onClick={spec.notice.action.onPress}>{spec.notice.action.label}</Button>
              ) : null}
            </div>
          ) : null}
          {spec.source.kind === 'thread' ? (
            <ThreadView {...transcript} sessionId={ownerSessionId} threadId={spec.source.threadId} />
          ) : (
            <SessionTranscriptView {...transcript} sessionId={spec.source.sessionId} watch={watch} />
          )}
          {spec.footer}
          {steer ? (
            <ChildGuidanceComposer
              refreshFrom={refreshFrom}
              onRefreshFrom={onRefreshFrom}
              scope={scope}
              steer={steer}
              quiet={quiet}
              locked={!focused}
              inputRef={input}
              onEscape={escape}
            />
          ) : (
            <div className="px-4 py-3 text-po-dim">
              {spec.readOnly?.reason ?? t('webDashboard.child.readOnly', 'Read-only')}{' '}
              {spec.readOnly?.action ? (
                <Button onClick={spec.readOnly.action.onPress}>{spec.readOnly.action.label}</Button>
              ) : null}
            </div>
          )}
        </div>
        {quiet ? (
          <ResponseActivitySheet
            presentation={presentation}
            container={presentation === 'modal' ? container : undefined}
          />
        ) : null}
      </section>
    </ChildTranscriptSurfaceContext.Provider>
  );
}
