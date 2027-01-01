import { toPoHeadlessToolResult, type PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoSessionPeerDescription } from '@agimon-ai/po-core/hubChannel';
import { sendSessionMessage } from '@agimon-ai/po-network';
import { type PoSessionDeliveryMetadata, type PoSessionDeliveryService } from '@agimon-ai/po-session';

import { STEER_WARNING } from '../../schemas/team/intercom';
import { invalidRequest } from '../errors';
import {
  parseTeamToolParams,
  TeamToolParamsSchema,
  validateMessage,
  type NativeTeamRuntime,
} from '../nativeTeamChannel';
import { clean } from '../teamRoster';

/**
 * Finds the peer a `to` value names: its session ID first, then its session
 * name, ignoring case, so an agent can use the name a person typed. A name two
 * peers share is refused with their IDs rather than guessed.
 */
function resolvePeer(peers: readonly PoSessionPeerDescription[], to: string): PoSessionPeerDescription | undefined {
  const byId = peers.find((peer) => peer.sessionId === to);
  if (byId !== undefined) return byId;
  const wanted = to.toLowerCase();
  const named = peers.filter((peer) => peer.name.trim().toLowerCase() === wanted);
  if (named.length > 1)
    throw invalidRequest(
      `${String(named.length)} sessions are named "${to}".`,
      `Send to one session ID: ${named.map((peer) => peer.sessionId).join(', ')}.`,
    );
  return named[0];
}

function describePeerLine(peer: PoSessionPeerDescription): string {
  const details = [
    `session ${peer.sessionId}`,
    ...(peer.profile === undefined ? [] : [`profile ${clean(peer.profile)}`]),
    ...(peer.sharedGroups.length === 0 ? [] : [`shared groups: ${peer.sharedGroups.map(clean).join(', ')}`]),
    ...(peer.status?.busy ? ['busy'] : []),
    // Text another session wrote: quoted as data on one line, the same shape as the coordinator roster.
    ...(peer.summary ? [`summary ${JSON.stringify(clean(peer.summary))}`] : []),
    ...(peer.status?.text ? [`status ${JSON.stringify(clean(peer.status.text))}`] : []),
  ];
  const name = clean(peer.name) || peer.sessionId;
  return `- ${name} (${details.join('; ')}): use send`;
}

export function createHeadlessIntercomTool(
  channel: NativeTeamRuntime,
  sessions?: {
    sessionId: string;
    /** True while code mode is bound: sessions are then messaged through the `network` namespace, not here. */
    viaNetwork?: () => boolean;
    name?: () => string | undefined;
    peers: () => readonly PoSessionPeerDescription[];
    canCommunicate: (sessionId: string) => boolean;
    delivery: () => PoSessionDeliveryService | undefined;
    metadataFor?: (sessionId: string) => PoSessionDeliveryMetadata | undefined;
  },
): PoHeadlessTool<typeof TeamToolParamsSchema> {
  return {
    name: 'intercom',
    effect: 'session',
    label: 'Intercom',
    mainAgentOnly: true,
    description:
      'Push clear work outcomes to active agents and related live sessions: results, blockers, decisions. No greetings, thanks, or chit-chat.',
    parameters: TeamToolParamsSchema,
    promptGuidelines: [
      STEER_WARNING,
      'Send only new progress, blockers, or decisions. Do not repeat task briefs or delegation instructions.',
      'Use file-edit notices for overlapping editors, or members for explicit session relationships. Session peers use send, not ask/reply. Contact only when coordination is needed; no acknowledgement is required.',
      'When code mode offers the network namespace, message sessions with network.send, network.ask and network.reply instead; intercom then reaches only your team.',
    ],
    executionMode: 'serial',
    async execute(toolCallId, parameters, signal, onUpdate) {
      signal?.throwIfAborted();
      const params = parseTeamToolParams(parameters);
      const viaNetwork = sessions?.viaNetwork?.() === true;
      const peers = channel.current() === undefined ? [] : (sessions?.peers() ?? []);
      const to = params.to?.trim();
      const knownId = channel.current() !== undefined && to !== undefined && sessions?.canCommunicate(to) === true;
      // An agent on this session's own team keeps its name; a session only answers to a name the team does not use.
      const teamMember =
        to !== undefined &&
        channel.snapshot().members.some((member) => member.name === to) &&
        !knownId &&
        !peers.some((peer) => peer.sessionId === to);
      const peer =
        sessions === undefined || to === undefined || teamMember
          ? undefined
          : knownId
            ? peers.find((candidate) => candidate.sessionId === to)
            : resolvePeer(peers, to);
      const recipientId = knownId ? to : peer?.sessionId;
      if (viaNetwork && (recipientId !== undefined || to?.startsWith('peer/')))
        throw invalidRequest(
          'Sessions are messaged through the network namespace.',
          'Use network.send or network.ask in exec.',
        );
      if (sessions !== undefined && to?.startsWith('peer/') && recipientId === undefined)
        throw invalidRequest('Remote session is not in a linked shared group.', 'Use members to find current peers.');
      if (sessions !== undefined && recipientId !== undefined) {
        const remote = recipientId.startsWith('peer/');
        const metadata = remote ? sessions.metadataFor?.(recipientId) : undefined;
        if (remote && (metadata === undefined || !sessions.canCommunicate(recipientId)))
          throw invalidRequest('Remote session is not in a linked shared group.', 'Use members to find current peers.');
        // ponytail: without code mode, session peers get durable sends only; the network namespace carries ask/reply.
        if (params.action !== 'send')
          throw invalidRequest('Session peers support send only.', 'Use send with the session name or ID.');
        const message = validateMessage(params.message);
        const delivery = sessions.delivery();
        if (delivery === undefined) throw new Error('Session delivery is unavailable.');
        const senderName = sessions.name?.()?.trim() || sessions.sessionId;
        const toName = peer?.name.trim() || recipientId;
        const deliveryId = `intercom:${sessions.sessionId}:${toolCallId}`;
        // The same lane, frame and budget as network.send, so switching tools cannot dodge either.
        const receipt = await sendSessionMessage({
          delivery,
          deliveryId,
          recipient: recipientId,
          text: message,
          urgent: params.urgent,
          senderName,
          self: metadata?.sourceReference ?? sessions.sessionId,
          group: metadata,
        });
        return {
          content: [
            { type: 'text', text: `Message ${params.urgent ? 'sent urgently to' : 'queued for'} session ${toName}.` },
          ],
          details: { ...receipt, to: recipientId, toName, sender: senderName },
        };
      }
      const result = toPoHeadlessToolResult(
        await channel.execute(
          toolCallId,
          parameters,
          signal,
          onUpdate && ((partial) => onUpdate(toPoHeadlessToolResult(partial))),
        ),
      );
      if (params.action !== 'members' || peers.length === 0 || viaNetwork) return result;
      return {
        ...result,
        content: [...result.content, { type: 'text', text: peers.map(describePeerLine).join('\n') }],
        details: {
          members: [
            ...channel.snapshot().members,
            ...peers.map((peer) => ({ name: peer.name || peer.sessionId, sessionId: peer.sessionId, role: 'session' })),
          ],
        },
      };
    },
  };
}
