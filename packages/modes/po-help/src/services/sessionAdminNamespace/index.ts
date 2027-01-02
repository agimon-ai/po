import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { PO_HELP_WHEN, type SessionAdminHostService, type SessionAdminResolved } from '@agimon-ai/po-core/help';

import {
  parseReviewed,
  parseReviewedDomains,
  sessionAdminApproval,
  sessionDomainsApproval,
} from '../sessionAdminApproval';

const declarations = `declare const sessionAdmin: {
  /** Authorized destinations only. Omit workspaceId to use this session's workspace. */
  listWorkspaces(): Promise<readonly { id: string; name: string }[]>;
  /** Request one independent session. Wait for human approval. Trusted assistants require host-owner approval. Never retry an uncertain outcome. */
  create(input: { name: string; workspaceId?: string; profile?: string; assistant?: boolean; prompt?: string }): Promise<{
    sessionId: string; created: true;
    assistant: 'confirmed' | 'not_requested' | 'unconfirmed';
    prompt: 'sent' | 'not_requested' | 'not_sent' | 'unconfirmed';
  }>;
  /** Other open sessions of the host owner. */
  listSessions(): Promise<readonly { id: string; name: string; workspaceId: string; workspaceName: string }[]>;
  /** Replace every selected domain of another open session. Wait for host-owner approval. accepted means admitted; it may apply after that session's current work. */
  setDomains(input: { sessionId: string; domains: string[] }): Promise<{
    sessionId: string; domains: string[]; status: 'accepted' | 'unchanged';
  }>;
};`;

function sameRequest(a: SessionAdminResolved, b: SessionAdminResolved): boolean {
  return (
    a.fingerprint === b.fingerprint &&
    a.workspaceId === b.workspaceId &&
    a.workspaceName === b.workspaceName &&
    a.profile === b.profile &&
    a.assistant === b.assistant &&
    a.name === b.name &&
    a.prompt === b.prompt
  );
}

/** After creation, always report the existing session, even if Help was revoked during an await. */
async function execute(host: SessionAdminHostService, reviewed: SessionAdminResolved, check: () => void) {
  const { name, workspaceId, profile, assistant, prompt } = reviewed;
  const current = await host.resolve({ name, workspaceId, profile, assistant, prompt });
  if (!sameRequest(reviewed, current))
    throw new Error('Session destination or settings changed. Request fresh approval. Nothing ran.');
  check();
  const { sessionId } = await host.create(current);
  if (assistant) {
    try {
      check();
      await host.markAssistant(sessionId);
    } catch {
      return {
        sessionId,
        created: true,
        assistant: 'unconfirmed',
        prompt: prompt === undefined ? 'not_requested' : 'not_sent',
      };
    }
  }
  const result = { sessionId, created: true, assistant: assistant ? 'confirmed' : 'not_requested' };
  if (prompt === undefined) return { ...result, prompt: 'not_requested' };
  try {
    check();
  } catch {
    return { ...result, prompt: 'not_sent' };
  }
  try {
    await host.prompt(sessionId, prompt);
    return { ...result, prompt: 'sent' };
  } catch {
    return { ...result, prompt: 'unconfirmed' };
  }
}

export function sessionAdminNamespace(
  host: SessionAdminHostService,
  assertActive: () => void,
  sessionId: string,
): PoCodemodeNamespace {
  // Durable approvals own consumption across restarts. Also reject concurrent or repeated local dispatch.
  const consumed = new Set<string>();
  return {
    name: 'sessionAdmin',
    summary:
      'Help only. Request human approval to create an independent session or trusted assistant, or to change the domains of another open session.',
    declarations,
    when: PO_HELP_WHEN,
    access: {
      caller: 'main',
      effect: 'write',
      members: { listWorkspaces: { effect: 'read' }, listSessions: { effect: 'read' } },
    },
    approval: {
      create: sessionAdminApproval(host, assertActive),
      setDomains: sessionDomainsApproval(host, assertActive),
    },
    bind(run) {
      if (run.sessionId !== sessionId) throw new Error('Session administration belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const check = () => {
        run.signal.throwIfAborted();
        if (disposed || run.caller !== 'main' || run.background)
          throw new Error('Session administration requires an active foreground main agent.');
        assertActive();
      };
      const consume = (action: string): string => {
        const approval = run.approvedCall;
        if (!approval?.approvalId || !approval.strictArgs)
          throw new Error(action + ' requires human approval of the exact request.');
        if (consumed.has(approval.approvalId)) throw new Error('This approval has already been used. Do not retry.');
        consumed.add(approval.approvalId);
        return approval.approvalId;
      };
      return {
        async listSessions() {
          check();
          const sessions = await host.listSessions();
          check();
          return sessions.map(({ id, name, workspaceId, workspaceName }) => ({ id, name, workspaceId, workspaceName }));
        },
        async setDomains(input: unknown) {
          check();
          const approvalId = consume('A domain change');
          const reviewed = parseReviewedDomains(input);
          const { status } = await host.setDomains(reviewed, 'session-admin:' + approvalId);
          return { sessionId: reviewed.sessionId, domains: [...reviewed.domains], status };
        },
        async listWorkspaces() {
          check();
          const workspaces = await host.listWorkspaces();
          check();
          return workspaces.map(({ id, name }) => ({ id, name }));
        },
        async create(input: unknown) {
          check();
          consume('Session creation');
          return execute(host, parseReviewed(input), check);
        },
      };
    },
  };
}
