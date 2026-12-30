import type { PoSessionPeerDescription, PoSessionPeerGraph } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it } from 'vitest';

import { type AuditContactCallerContext, resolveAuditContact } from '../src/services/contactResolver';

function peerGraph(peers: PoSessionPeerGraph['peers']): PoSessionPeerGraph {
  return { peers };
}

function peerDesc(sessionId: string, name = sessionId): PoSessionPeerDescription {
  return { sessionId, name, sharedGroups: [] };
}

function makeComm(ids: string[]) {
  const idSet = new Set(ids);
  return {
    readPeerGraph: () =>
      peerGraph(
        ids.map((id) => ({
          sessionId: id,
          name: id,
          capabilities: { configured: [] },
        })),
      ),
    describePeer: (peerId: string) => (idSet.has(peerId) ? peerDesc(peerId) : undefined),
  };
}

function baseContext(overrides: Partial<AuditContactCallerContext> = {}): AuditContactCallerContext {
  return {
    sessionId: 'sess-caller',
    caller: 'main',
    activeTeamRunIds: new Set(['run-active']),
    permissions: { teamAsk: true, networkAsk: true, feedbackAsk: true, escalateParent: true },
    communication: makeComm(['sess-peer', 'sess-other-parent']),
    ...overrides,
  };
}

describe('resolveAuditContact', () => {
  it('returns self guidance for the calling session', () => {
    const hint = resolveAuditContact({ kind: 'assistant', sessionId: 'sess-caller' }, baseContext());
    expect(hint).toMatchObject({ channel: 'self', available: true, target: 'sess-caller', reason: 'self' });
  });

  it('suggests team.ask only for a verified active child run when permitted', () => {
    const active = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-child', parentSessionId: 'sess-caller', runId: 'run-active' },
      baseContext(),
    );
    expect(active).toMatchObject({ channel: 'team.ask', available: true, target: 'run-active' });

    const inactive = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-child', parentSessionId: 'sess-caller', runId: 'run-stopped' },
      baseContext(),
    );
    expect(inactive).toMatchObject({ channel: 'unavailable', available: false, reason: 'child_run_inactive' });

    const denied = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-child', parentSessionId: 'sess-caller', runId: 'run-active' },
      baseContext({ permissions: { teamAsk: false, networkAsk: true, feedbackAsk: true } }),
    );
    expect(denied).toMatchObject({ channel: 'unavailable', available: false, reason: 'team_ask_unavailable' });
  });

  it('treats same-session runId actors as owned children rather than self', () => {
    const hint = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-caller', runId: 'run-active' },
      baseContext({ activeTeamRunIds: ['run-active'] }),
    );
    expect(hint).toMatchObject({ channel: 'team.ask', available: true, target: 'run-active' });
  });

  it('suggests network.ask to the exact parent for another session child when eligible', () => {
    const hint = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-foreign-child', parentSessionId: 'sess-other-parent', runId: 'run-9' },
      baseContext(),
    );
    expect(hint).toMatchObject({
      channel: 'network.ask',
      available: true,
      target: 'sess-other-parent',
      reason: 'peer_parent',
    });

    const unreachable = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-foreign-child', parentSessionId: 'sess-gone', runId: 'run-9' },
      baseContext(),
    );
    expect(unreachable).toMatchObject({ channel: 'unavailable', available: false, reason: 'peer_unavailable' });
  });

  it('suggests network.ask to the exact historical peer or trusted assistant', () => {
    const peer = resolveAuditContact({ kind: 'assistant', sessionId: 'sess-peer' }, baseContext());
    expect(peer).toMatchObject({
      channel: 'network.ask',
      available: true,
      target: 'sess-peer',
      reason: 'eligible_peer',
    });

    const trusted = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-peer', trusted: true, profileRef: 'prof-1' },
      baseContext(),
    );
    expect(trusted).toMatchObject({
      channel: 'network.ask',
      available: true,
      target: 'sess-peer',
      reason: 'trusted_assistant',
    });
  });

  it('never substitutes a different session sharing the same profileRef', () => {
    const hint = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-stopped', profileRef: 'prof-shared' },
      baseContext({
        communication: {
          readPeerGraph: () =>
            peerGraph([
              {
                sessionId: 'sess-replacement',
                name: 'replacement',
                profile: { id: 'prof-shared', label: 'Shared Profile' },
                capabilities: { configured: [] },
              },
            ]),
          describePeer: (id) => (id === 'sess-replacement' ? peerDesc(id) : undefined),
        },
      }),
    );
    expect(hint).toMatchObject({ channel: 'unavailable', available: false, reason: 'peer_unavailable' });
  });

  it('fails closed when peer discovery is missing, disagrees, or throws', () => {
    const noComm = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-peer' },
      baseContext({ communication: undefined }),
    );
    expect(noComm).toMatchObject({ channel: 'unavailable', available: false, reason: 'peer_unavailable' });

    const disagrees = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-peer' },
      baseContext({
        communication: {
          readPeerGraph: () => peerGraph([{ sessionId: 'sess-peer', name: 'peer', capabilities: { configured: [] } }]),
          describePeer: () => undefined,
        },
      }),
    );
    expect(disagrees).toMatchObject({ channel: 'unavailable', available: false, reason: 'peer_unavailable' });

    const throws = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-peer' },
      baseContext({
        communication: {
          readPeerGraph: () => {
            throw new Error('boom');
          },
          describePeer: () => peerDesc('sess-peer'),
        },
      }),
    );
    expect(throws).toMatchObject({ channel: 'unavailable', available: false, reason: 'peer_unavailable' });
  });

  it('revokes peer contact when networkAsk permission is removed', () => {
    const hint = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-peer' },
      baseContext({ permissions: { teamAsk: true, networkAsk: false, feedbackAsk: true } }),
    );
    expect(hint).toMatchObject({ channel: 'unavailable', available: false, reason: 'network_ask_unavailable' });
  });

  it('handles verified human actors via feedback.ask when permitted', () => {
    const allowed = resolveAuditContact({ kind: 'human', profileId: 'human-1' }, baseContext());
    expect(allowed).toMatchObject({ channel: 'feedback.ask', available: true, reason: 'verified_human' });
    expect(allowed.target).toBeUndefined();

    const denied = resolveAuditContact(
      { kind: 'human', profileId: 'human-1' },
      baseContext({ permissions: { feedbackAsk: false } }),
    );
    expect(denied).toMatchObject({ channel: 'unavailable', available: false, reason: 'feedback_unavailable' });
  });

  it('escalates restricted child callers to parent instead of suggesting prohibited channels', () => {
    const peer = resolveAuditContact({ kind: 'assistant', sessionId: 'sess-peer' }, baseContext({ caller: 'child' }));
    expect(peer).toMatchObject({ channel: 'parent', available: true, reason: 'restricted_caller' });

    const human = resolveAuditContact({ kind: 'human', profileId: 'human-1' }, baseContext({ caller: 'child' }));
    expect(human).toMatchObject({ channel: 'parent', available: true, reason: 'restricted_caller' });

    const child = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-child', parentSessionId: 'sess-caller', runId: 'run-active' },
      baseContext({ caller: 'child' }),
    );
    expect(child).toMatchObject({ channel: 'parent', available: true, reason: 'restricted_caller' });

    const noEscalate = resolveAuditContact(
      { kind: 'assistant', sessionId: 'sess-peer' },
      baseContext({ caller: 'child', permissions: { escalateParent: false } }),
    );
    expect(noEscalate).toMatchObject({ channel: 'unavailable', available: false, reason: 'restricted_caller' });
  });

  it('never fabricates contacts for system or unknown actors', () => {
    expect(resolveAuditContact({ kind: 'system', service: 'scheduler' }, baseContext())).toMatchObject({
      channel: 'unavailable',
      available: false,
      reason: 'system_actor',
    });
    expect(resolveAuditContact({ kind: 'unknown' }, baseContext())).toMatchObject({
      channel: 'unavailable',
      available: false,
      reason: 'unknown_actor',
    });
  });
});
