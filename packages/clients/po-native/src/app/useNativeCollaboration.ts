import { t } from '@agimon-ai/po-core/native';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import {
  PoSessionConsultContract,
  type SessionConsultRef,
  PoSessionCollaborationAddressedContract,
  type SessionCollaborationSummaryRef,
  type SessionCollaborationAddressedRef,
  PoSessionCollaborationContract,
  PoSessionCollaborationDataContract,
  PoSessionCollaborationDeliveryContract,
  type ProtocolClient,
  type SessionCollaborationDataRef,
  type SessionCollaborationDeliveryRef,
  type SessionCollaborationRef,
} from '@agimon-ai/po-core/sessionProtocol';
import type { SessionScreenProps } from '@agimon-ai/po-native-dashboard';
import {
  createComposerRequestId,
  composerPayloadDigest,
  hasOtherSessionActor,
  railSummaries,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { getDocumentAsync } from 'expo-document-picker';
import { File } from 'expo-file-system';
import { useEffect, useState, useMemo } from 'react';

import { hostedTeam } from '../services/accountClient';
import { apiTransportForHost } from '../services/apiTransport';
import { nativeComposerDrafts, type NativeDraftScope } from '../services/nativeComposerDrafts';
import { collaborationClients } from '../services/sessionRuntime';
import { nativeConsult } from './nativeConsult';
import type { SharingAccess } from './SessionSharingRoute';

type Collaboration = NonNullable<SessionScreenProps['collaboration']> & {
  scope: NativeDraftScope;
  consult?: ReturnType<typeof nativeConsult>;
  handoff: 'owner' | 'cloud' | 'unavailable';
  targeted: (text: string) => boolean;
  submit: (message: string, targetOperationId?: string, draft?: string) => Promise<boolean>;
};
type Attachment = { name: string; stagedId: string; expiresAt: number };
type Binding = { client: ProtocolClient; localId: string };

type Summary = Awaited<ReturnType<SessionCollaborationSummaryRef['readSummary']>>;
async function roster(scope: NativeDraftScope, mode: Summary['hostMode']) {
  if (mode === 'personal' || !scope.workspaceId) return;
  const account = await hostedTeam();
  if (!account) return;
  const team = await account.client.read();
  const id = (subject: string) => JSON.stringify([account.issuer, subject]);
  const self = team.people.find((person) => person.you);
  if (!self || (scope.accountKey.userId !== 'host:owner' && id(self.userId) !== scope.accountKey.userId)) return;
  let owner: string | undefined;
  let wholeTeam = mode === 'cloud';
  if (mode === 'cloud') {
    if (scope.accountKey.orgId !== team.id) return;
  } else {
    const response = await apiTransportForHost(scope.hostId)(
      '/api/workspaces/' +
        encodeURIComponent(scope.workspaceId) +
        '/sessions/' +
        encodeURIComponent(scope.sessionId) +
        '/access',
      { method: 'GET' },
    );
    if (!response.ok) return;
    const access = (await response.json()) as SharingAccess;
    if (access.owner?.issuer !== account.issuer || access.owner.org !== team.id) return;
    owner = id(access.owner.subject);
    wholeTeam = access.visibility === 'team';
  }
  return {
    mode,
    owner,
    wholeTeam,
    name: team.name,
    people: team.people.map((person) => ({
      id: id(person.userId),
      name: team.people.some((other) => other !== person && other.name === person.name) ? person.email : person.name,
    })),
  };
}

function peopleSubmission(scope: NativeDraftScope, message: string, files: Attachment[]) {
  const createdAt = Date.now();
  const { audienceRevision, participationRevision } = scope;
  const clientRequestId = createComposerRequestId();
  const expiresAt = createdAt + 3600000;
  const payloadDigest = composerPayloadDigest(
    {
      ...scope,
      schemaVersion: 2,
      destination: 'people_only',
      clientRequestId,
      createdAt,
      expiresAt,
      targetProfileId: null,
      targetProfileVersion: null,
      quotes: [],
      attachments: files.map(({ stagedId, expiresAt }) => ({ stagedId, expiresAt, stagingScope: 'people_only' })),
    },
    message,
  );
  return {
    message,
    clientRequestId,
    expiresAt,
    payloadDigest,
    audienceRevision,
    participationRevision,
    quotes: [],
    stagedIds: files.map((file) => file.stagedId),
  };
}

// One lifetime per focused binding. Never put human events into the assistant transcript store.
export function watchPeople(
  source: Binding,
  hostId: string,
  workspaceId: string,
  orgId: string | null,
  update: (value: Collaboration | undefined) => void,
  associated = false,
  qualifiedId = source.localId,
  partition?: string,
) {
  const { client, localId: sessionId } = source;
  let data: SessionCollaborationDataRef | undefined;
  let journal: SessionCollaborationRef | undefined;
  let delivery: SessionCollaborationDeliveryRef | undefined;
  const leaseId = createComposerRequestId();
  let renewAt = 0;
  let consult: SessionConsultRef | undefined;
  let requested = false;
  let addressed: SessionCollaborationAddressedRef | undefined;
  let team: Awaited<ReturnType<typeof roster>>;
  const picks = { assistant: new Map<string, string>(), people_only: new Map<string, string>() };
  const recipients = (kind: keyof typeof picks, text: string) =>
    [...picks[kind]]
      .filter(([, token]) =>
        text
          .split(token)
          .slice(1)
          .some((rest) => !rest || /^\s/u.test(rest)),
      )
      .map(([id]) => id);
  let scope: NativeDraftScope | undefined;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let files: Attachment[] = [];
  let selected = false;
  let busy = false;
  let value = '';
  let error: string | undefined;
  let publish = () => {};
  let version = 0;
  const cancel = (file: Attachment) => {
    void data?.cancelHumanAttachment({ stagedId: file.stagedId }).catch(() => {});
  };
  const clear = () => {
    version++;
    files.forEach(cancel);
    files = [];
  };
  const failed = () => {
    error = t('native.app.notSent', 'Not sent. Reconnect and try again.');
    publish();
  };
  const refresh = async () => {
    try {
      data ??= await client.get(PoSessionCollaborationDataContract, { sessionId });
      if (stopped) {
        data.release();
        return;
      }
      const room = await data.readRoom({});
      if (stopped) return;
      journal ??= await client.get(PoSessionCollaborationContract, { sessionId });
      if (stopped) {
        journal.release();
        return;
      }
      const { events } = await journal.readPeopleJournalPage({ limit: 50 });
      if (stopped) return;
      const { actorId, audienceRevision, participationRevision } = room;
      if (
        !scope ||
        scope.accountKey.userId !== actorId ||
        scope.audienceRevision !== audienceRevision ||
        scope.participationRevision !== participationRevision
      ) {
        clear();
        busy = false;
        error = undefined;
        selected = false;
        team = undefined;
        picks.assistant.clear();
        picks.people_only.clear();
        update(undefined);
        scope = {
          partition,
          hostId,
          workspaceId,
          sessionId,
          accountKey: { userId: actorId, orgId },
          destination: 'people_only',
          audienceRevision,
          participationRevision,
        };
        value = (await nativeComposerDrafts.load(scope).catch(() => undefined)) ?? '';
        if (stopped) return;
      }
      const current = scope;
      const active = () => !stopped && current === scope;
      const deliver = async (
        action:
          | { kind: 'assistant'; message: string; draft?: string; targetOperationId?: string }
          | { kind: 'share'; eventId: string; body: string }
          | { kind: 'people_only'; message: string },
      ) => {
        if (!active() || busy || !room.canInteract || (action.kind !== 'people_only' && room.state !== 'on'))
          return false;
        busy = true;
        publish();
        try {
          delivery ??= await client.get(PoSessionCollaborationDeliveryContract, { sessionId });
          if (stopped) {
            delivery.release();
            return false;
          }
          if (!active()) return false;
          const ref = delivery;
          const recipientIds =
            action.kind === 'share'
              ? []
              : recipients(
                  action.kind,
                  action.kind === 'assistant' ? (action.draft ?? action.message) : action.message,
                );
          if (recipientIds.length) {
            addressed ??= await client.get(PoSessionCollaborationAddressedContract, { sessionId });
            if (stopped) addressed.release();
            if (!active()) return false;
          }
          const request = action.kind === 'people_only' ? peopleSubmission(current, action.message, files) : undefined;
          const clientRequestId = request?.clientRequestId ?? createComposerRequestId();
          const expiresAt = request?.expiresAt ?? Date.now() + 3600000;
          const base = { clientRequestId, expiresAt, audienceRevision, participationRevision };
          const digest = (...parts: unknown[]) =>
            sha256(
              JSON.stringify([
                sessionId,
                clientRequestId,
                expiresAt,
                audienceRevision,
                participationRevision,
                action.kind,
                ...parts,
                ...(recipientIds.length ? ['addressed', recipientIds, null] : []),
              ]),
            );
          try {
            if (action.kind === 'share') {
              const excerptDigest = sha256(action.body);
              await ref.shareHumanMessageWithAssistant({
                ...base,
                sourceEventId: action.eventId,
                excerptDigest,
                payloadDigest: digest(action.eventId, excerptDigest),
              });
            } else if (action.kind === 'assistant') {
              const intent = action.targetOperationId
                ? { intent: 'steer' as const, targetOperationId: action.targetOperationId }
                : { intent: 'next_run' as const };
              const payloadDigest = digest(intent.intent, action.targetOperationId ?? null, action.message, [], []);
              const submission = {
                ...base,
                ...intent,
                message: action.message,
                payloadDigest,
                stagedIds: [],
                quotes: [],
              };
              if (recipientIds.length) await addressed!.submitArbitrated({ ...submission, recipientIds });
              else await ref.submitArbitrated(submission);
            } else if (request) {
              if (recipientIds.length)
                await addressed!.postHumanMessage({
                  ...request,
                  recipientIds,
                  payloadDigest: digest(request.message, request.stagedIds, request.quotes),
                });
              else await ref.postHumanMessage(request);
            }
          } catch {
            if (!active()) return false;
            const receipt = await ref.lookupReceipt({ clientRequestId, expiresAt });
            if (receipt.status !== 'admitted') return false;
          }
          if (active() && action.kind !== 'share') picks[action.kind].clear();
          return active();
        } catch {
          return false;
        } finally {
          if (active()) {
            busy = false;
            publish();
          }
        }
      };
      const snapshot = railSummaries.state.get(qualifiedId);
      const allowed = () => {
        const mode = railSummaries.state.get(qualifiedId)?.hostMode;
        return (
          active() &&
          orgId === null &&
          (mode === 'team' || mode === 'personal') &&
          client.connected &&
          room.canInteract &&
          room.state === 'on'
        );
      };
      if (!requested && allowed()) {
        requested = true;
        void client
          .get(PoSessionConsultContract, { sessionId })
          .then((ref) => {
            if (stopped) ref.release();
            else {
              consult = ref;
              publish();
            }
          })
          .catch(() => {});
      }
      if (room.canInteract && Date.now() >= renewAt) {
        renewAt = Date.now() + 15000;
        void journal.heartbeatPresenceLease({ leaseId }).catch(() => {});
      }
      const entries = [...events]
        .sort((a, b) => a.sequence - b.sequence)
        .map((event) => ({
          id: event.eventId,
          mine: event.actorId === actorId,
          author:
            event.actorId === actorId ? t('native.people.you', 'You') : t('native.people.participant', 'Participant'),
          text: event.body,
          ...(event.actorId === actorId && room.canInteract && room.state === 'on'
            ? { share: () => deliver({ kind: 'share', eventId: event.eventId, body: event.body }) }
            : {}),
          time: new Date(event.createdAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
        }));
      const change = (text: string) => {
        value = text;
        publish();
        void nativeComposerDrafts.save(current, text).catch(() => {
          if (active()) failed();
        });
      };
      const attach = async () => {
        if (!active() || busy || !room.canInteract || !data) return;
        const attempt = version;
        busy = true;
        publish();
        try {
          const picked = await getDocumentAsync({ multiple: false });
          if (picked.canceled || !active() || attempt !== version) return;
          const asset = picked.assets[0]!;
          const file = new File(asset.uri);
          if (file.size > 1048576) throw new Error('size');
          const base64 = await file.base64();
          if (!active() || attempt !== version) return;
          const staged = await data.stageHumanAttachment({
            fileName: asset.name,
            mediaType:
              asset.mimeType && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu.test(asset.mimeType)
                ? asset.mimeType
                : 'application/octet-stream',
            base64,
          });
          const attachment = { ...staged, name: asset.name };
          if (!active() || attempt !== version) {
            cancel(attachment);
            return;
          }
          files = [...files, attachment];
          error = undefined;
        } catch {
          if (active()) failed();
        } finally {
          if (active()) {
            busy = false;
            publish();
          }
        }
      };
      const send = async () => {
        if (!active() || busy || !room.canInteract || !value.trim()) return;
        const ok = await deliver({ kind: 'people_only', message: value.trim() });
        if (!active()) return;
        if (!ok) {
          failed();
          return;
        }
        files = [];
        error = undefined;
        change('');
      };
      publish = () => {
        const roster = snapshot?.hostMode === team?.mode ? team : undefined;
        const admitted = new Set([
          actorId,
          roster?.owner,
          ...(snapshot?.grantActorIds ?? []),
          ...(snapshot?.activeActorIds ?? []),
        ]);
        const members = roster?.people.filter((person) => roster.wholeTeam || admitted.has(person.id)) ?? [];
        if (active())
          update({
            scope: current,
            handoff:
              orgId !== null || snapshot?.hostMode === 'cloud'
                ? 'cloud'
                : allowed() && room.canOwnSession
                  ? 'owner'
                  : 'unavailable',
            consult: consult && allowed() ? nativeConsult(consult, current, allowed, () => publish()) : undefined,
            targeted: (text) => recipients('assistant', text).length > 0,
            submit: (message, targetOperationId, draft) =>
              deliver({ kind: 'assistant', message, targetOperationId, draft }),
            team: associated || orgId !== null || actorId !== 'host:owner' || events.some((e) => e.actorId !== actorId),
            people: {
              hasOtherMember: hasOtherSessionActor(snapshot, actorId) || members.length > 1,
              entries,
              directory:
                snapshot && roster
                  ? {
                      audience: roster.wholeTeam ? roster.name : undefined,
                      active: snapshot.activeActorIds.length,
                      present: members
                        .filter((person) => snapshot.presentActorIds.includes(person.id))
                        .map((person) => person.name),
                      members: members.map((person) => person.name),
                      outside:
                        snapshot.grantActorIds && !roster.wholeTeam
                          ? roster.people.filter((person) => !admitted.has(person.id)).map((person) => person.name)
                          : [],
                      pick: (label, token, privateNote) => {
                        const person = members.find((person) => person.name === label);
                        if (active() && person && person.id !== actorId)
                          picks[privateNote ? 'people_only' : 'assistant'].set(person.id, token);
                      },
                    }
                  : undefined,
              selected,
              assistantOff: room.state !== 'on',
              pendingOff: room.state === 'pending-off',
              setParticipation:
                room.canOwnSession && room.canInteract && room.state !== 'pending-off'
                  ? async (state: 'on' | 'off') => {
                      if (!active() || busy || !journal || state === room.state) return false;
                      busy = true;
                      publish();
                      try {
                        await journal.setAssistantParticipation({ state, expectedRevision: participationRevision });
                        return active();
                      } catch {
                        return false;
                      } finally {
                        if (active()) {
                          busy = false;
                          publish();
                        }
                      }
                    }
                  : undefined,
              disabled: busy || !room.canInteract,
              value,
              error,
              onChangeText: (text) => {
                if (active() && !busy) change(text);
              },
              onSend: send,
              onAttach: attach,
              onSelect: (next) => {
                if (!active() || busy) return;
                clear();
                selected = next;
                publish();
              },
              attachments: files.map((file) => ({
                id: file.stagedId,
                name: file.name,
                remove: () => {
                  if (active() && !busy) {
                    cancel(file);
                    files = files.filter((item) => item !== file);
                    publish();
                  }
                },
              })),
            },
          });
      };
      publish();
      if (snapshot && snapshot.hostMode !== team?.mode) {
        void roster(current, snapshot.hostMode)
          .then((result) => {
            if (active() && result) {
              team = result;
              publish();
            }
          })
          .catch(() => {});
      }
    } catch {
      if (stopped) return;
      clear();
      scope = undefined;
      update(undefined);
      if (!data) return;
    }
    if (!stopped) timer = setTimeout(refresh, 5000);
  };
  void refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clear();
    consult?.release();
    addressed?.release();
    delivery?.release();
    journal?.release();
    data?.release();
  };
}

export function useNativeCollaboration(
  sessionId: string,
  active: boolean,
  hostId: string | undefined,
  workspaceId: string | undefined,
  orgId: string | undefined,
  associated: boolean,
  generation: number,
  epoch: number,
  partition?: string,
) {
  const source = useStore(collaborationClients, (state) => state[sessionId]);
  const lifetime = useMemo(
    () => ({ source, active, hostId, workspaceId, orgId, associated, generation, epoch, partition }),
    [source, active, hostId, workspaceId, orgId, associated, generation, epoch, partition],
  );
  const [result, setResult] = useState<{ lifetime: typeof lifetime; value: Collaboration | undefined }>();
  useEffect(() => {
    if (!source || !active || !hostId || !workspaceId) return;
    return watchPeople(
      source,
      hostId,
      workspaceId,
      orgId ?? null,
      (value) => setResult({ lifetime, value }),
      associated,
      sessionId,
      partition,
    );
  }, [lifetime]);
  return result?.lifetime === lifetime ? result.value : undefined;
}
