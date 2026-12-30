import type {
  runBrowserCallback,
  TransientTabResolveContext,
  TransientTabResolveResult,
  SessionTransientTabRequest,
  WebPluginSlotProps,
  ChildConversationSpec,
} from '@agimon-ai/po-core/web';

import type { DynamicWorkflowSnapshot } from '../../../../../types/dynamicWorkflow';
import { workflowStatusLabel, WORKFLOW_STATUS } from '../_components/dynamicWorkflowPresentation';
import { live, readable } from './childWorkflow';
import { agentsOf, qualifyForOwningHost } from './dynamicWorkflowState';
import { splitHostQualifiedId } from './workflowActivity';

type Tab = Parameters<WebPluginSlotProps['openTransientTab']>[0];
type Locate = (id: string) => DynamicWorkflowSnapshot | null | undefined;
export function childRequest(runId: string, session?: true): SessionTransientTabRequest {
  return {
    version: 1,
    groupId: 'workflows',
    descriptor: { v: 1, kind: 'dynamic-workflow-agent', params: { runId, session: session === true } },
  };
}
export function dynamicResolver(
  read: Locate,
  subscribe: (notify: () => void) => () => void,
  channel: { channel: string; parse: (payload: unknown) => unknown; apply: (id: string, value: unknown) => void },
  tab: (id: string, session?: true) => Tab,
  message: () => string,
  runCallback: typeof runBrowserCallback,
) {
  return async (
    request: SessionTransientTabRequest,
    context: TransientTabResolveContext,
  ): Promise<TransientTabResolveResult> => {
    const { signal, slotProps, sessionId } = context;
    const reason = message();
    const fail = { status: 'unavailable', reason } as const;
    const { descriptor } = request;
    if (
      signal.aborted ||
      request.version !== 1 ||
      request.groupId !== 'workflows' ||
      descriptor?.v !== 1 ||
      descriptor.kind !== 'dynamic-workflow-agent' ||
      typeof descriptor.params?.runId !== 'string' ||
      typeof descriptor.params.session !== 'boolean'
    )
      return fail;
    const id = qualifyForOwningHost(descriptor.params.runId, splitHostQualifiedId(sessionId)?.hostId);
    const session = descriptor.params.session ? true : undefined;
    if (!id) return fail;
    const generation = slotProps.ownerLiveStatus?.authGeneration;
    const authorized = () => {
      const owner = slotProps.resolveSessionLiveStatus
        ? slotProps.resolveSessionLiveStatus(sessionId)
        : slotProps.ownerLiveStatus;
      const source = session ? slotProps.resolveSessionLiveStatus?.(id) : owner;
      return (
        readable(owner) &&
        readable(source) &&
        owner?.authGeneration === generation &&
        source?.authGeneration === generation
      );
    };
    if (!authorized()) return { status: 'denied', reason };
    if (!read(sessionId)) {
      const release = slotProps.holdSessionChannels?.(sessionId, (frame) => {
        if (frame.type !== channel.channel || !authorized() || signal.aborted) return;
        const value = channel.parse(frame.payload);
        if (value) channel.apply(sessionId, value);
      });
      try {
        if (!read(sessionId))
          await runCallback<void>(({ resolve }) => {
            const done = () => {
              resolve();
            };
            const unsubscribe = subscribe(() => {
              if (read(sessionId)) done();
            });
            const timeout = setTimeout(done, 5000);
            signal.addEventListener('abort', done, { once: true });
            if (signal.aborted || read(sessionId)) done();
            return () => {
              unsubscribe();
              signal.removeEventListener('abort', done);
              clearTimeout(timeout);
            };
          });
      } finally {
        release?.();
      }
    }
    if (signal.aborted) return fail;
    if (!authorized()) return { status: 'denied', reason };
    const snapshot = read(sessionId);
    if (!snapshot) return fail;
    const children = agentsOf(snapshot).filter((agent) => agent.runId === id);
    if (!children.some((agent) => agent.session === session))
      return children.length ? { status: 'stale-generation', reason } : fail;
    return { status: 'resolved', tab: tab(id, session) };
  };
}
export function dynamicSpec(
  props: WebPluginSlotProps,
  snapshot: DynamicWorkflowSnapshot | null | undefined,
  id: string,
  session: true | undefined,
  shortId: string,
  back: () => void,
  t: Parameters<typeof workflowStatusLabel>[0],
): ChildConversationSpec {
  const child = snapshot && agentsOf(snapshot).find((a) => a.runId === id && a.session === session);
  const sourceStatus = session ? props.resolveSessionLiveStatus?.(id) : props.ownerLiveStatus;
  const allowed =
    readable(props.ownerLiveStatus) &&
    readable(sourceStatus) &&
    sourceStatus?.authGeneration === props.ownerLiveStatus?.authGeneration;
  const connected = allowed && live(props.ownerLiveStatus) && live(sourceStatus);
  return {
    source: session ? { kind: 'session', sessionId: id } : { kind: 'thread', threadId: id },
    identity: {
      name: t('workflow.ui.agentTranscript', 'Agent transcript'),
      shortId,
      detail: allowed ? child?.workflow : undefined,
      phase: allowed ? child?.phase : undefined,
    },
    status:
      child && connected
        ? {
            label: workflowStatusLabel(t, child.status),
            tone: WORKFLOW_STATUS[child.status].tone,
            live: child.status === 'running',
          }
        : { label: t('workflow.ui.notLive', 'Not live'), tone: 'neutral' },
    back: { label: t('workflow.ui.dynamicBack', 'Dynamic workflow'), onPress: back },
    primaryAction:
      child && session && allowed && props.openSession
        ? {
            label: t('workflow.ui.openAgentSession', 'Open agent session'),
            onPress: () => {
              const now = props.resolveSessionLiveStatus?.(id);
              if (readable(now) && now?.authGeneration === sourceStatus?.authGeneration) props.openSession?.(id);
            },
          }
        : undefined,
    readOnly: {
      reason: t('workflow.ui.viewActivity', 'Viewing agent activity'),
      action: { label: t('workflow.ui.replyMain', 'Reply in main conversation'), onPress: () => props.openTab(null) },
    },
  };
}
