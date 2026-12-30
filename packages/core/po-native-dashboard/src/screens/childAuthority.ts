import {
  isReadAuthorized,
  type NativeTemplateChildConversationProps,
  type SessionLiveStatus,
} from '@agimon-ai/po-core/native';
import { threadStoreKey } from '@agimon-ai/po-web-dashboard/core';

export function childTranscriptIdentity({
  ownerSessionId,
  spec: { source },
}: Pick<NativeTemplateChildConversationProps, 'ownerSessionId' | 'spec'>) {
  const contentSessionId = source.kind === 'thread' ? ownerSessionId : source.sessionId;
  const transcriptKey = source.kind === 'thread' ? threadStoreKey(ownerSessionId, source.threadId) : source.sessionId;
  return { contentSessionId, transcriptKey };
}
function live(status: SessionLiveStatus | undefined) {
  return status?.freshness === 'live' && status.connection === 'connected';
}
export function childHost(id: string) {
  return id.includes('/') ? id.slice(0, id.indexOf('/')) : '';
}
/** Also called at action time: stale sheet callbacks must not outlive the original grants. */
export function childAccess(props: NativeTemplateChildConversationProps) {
  const {
    ownerLiveStatus: owner,
    childSourceLiveStatus: source,
    slotProps,
    ownerSessionId,
    foreground,
    offline,
  } = props;
  const { contentSessionId } = childTranscriptIdentity(props);
  const resolve = slotProps?.resolveSessionLiveStatus;
  const currentOwner = resolve ? resolve(ownerSessionId) : owner;
  const currentSource = resolve ? resolve(contentSessionId) : source;
  const readable = Boolean(
    foreground &&
    contentSessionId &&
    ownerSessionId &&
    childHost(ownerSessionId) === childHost(contentSessionId) &&
    (!slotProps || slotProps.sessionId === ownerSessionId) &&
    isReadAuthorized(owner) &&
    isReadAuthorized(source) &&
    isReadAuthorized(currentOwner) &&
    isReadAuthorized(currentSource) &&
    currentOwner?.authGeneration === owner.authGeneration &&
    currentSource?.authGeneration === source.authGeneration,
  );
  const yaml = props.spec.steer?.draftTarget.kind === 'yaml-step' && props.spec.source.kind === 'session';
  const sourceAllowed = (status: SessionLiveStatus | undefined) =>
    status?.authorization === 'interactive' || (yaml && status?.authorization === 'read-only');
  const interactive =
    readable &&
    !offline &&
    slotProps?.canInteract === true &&
    slotProps.surfaceVisible !== false &&
    owner.authorization === 'interactive' &&
    currentOwner?.authorization === 'interactive' &&
    sourceAllowed(source) &&
    sourceAllowed(currentSource) &&
    [owner, currentOwner, source, currentSource].every(live);
  return {
    readable,
    interactive,
    revoked: [owner, currentOwner, source, currentSource].some((s) => s?.authorization === 'denied'),
  };
}
