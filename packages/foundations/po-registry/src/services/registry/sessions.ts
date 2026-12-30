import type { RegistryOpenSession as Session, RegistryTransfer as Transfer } from '@agimon-ai/po-contract/registry';
import { and, eq, or } from 'drizzle-orm';

import type { Storage, Row } from './storage';

type Version = Pick<Session, 'generation' | 'revision'>;
function encode(s: Session): Row<'openSessions'> {
  return {
    ...s,
    parentSessionId: s.parentSessionId ?? null,
    coordinatorSessionId: s.coordinatorSessionId ?? null,
    groupingRoot: s.groupingRoot ?? null,
    repoRoot: s.repoRoot ?? null,
    groups: JSON.stringify(s.groups),
    assistantId: s.assistantId ?? null,
    assistantRevision: s.assistantRevision ?? null,
    appliedProfile: JSON.stringify(s.appliedProfile) ?? null,
    recovery: JSON.stringify(s.recovery),
    summary: s.summary ?? null,
  };
}
function decode(s: Row<'openSessions'>): Session {
  return {
    ...s,
    parentSessionId: s.parentSessionId ?? undefined,
    coordinatorSessionId: s.coordinatorSessionId ?? undefined,
    groupingRoot: s.groupingRoot ?? undefined,
    repoRoot: s.repoRoot ?? undefined,
    groups: JSON.parse(s.groups),
    assistantId: s.assistantId ?? undefined,
    assistantRevision: s.assistantRevision ?? undefined,
    appliedProfile: s.appliedProfile === null ? undefined : JSON.parse(s.appliedProfile),
    recovery: JSON.parse(s.recovery),
    summary: s.summary ?? undefined,
  };
}
function transfer(row: Row<'transfers'>): Transfer {
  return { ...row, state: row.state as Transfer['state'], manifest: JSON.parse(row.manifest) };
}
export function sessionRepositories(db: Storage, homeScope: string) {
  const { openSessions: s, transfers: t } = db.tables;
  const home = eq(s.homeScope, homeScope);
  const key = (id: string) => and(home, eq(s.sessionId, id));
  const fence = (id: string, v: Version) => and(key(id), eq(s.generation, v.generation), eq(s.revision, v.revision));
  const visible = or(eq(t.sourceHome, homeScope), eq(t.destHome, homeScope));
  const local = (r: Transfer) => r.sourceHome === homeScope || r.destHome === homeScope;
  return {
    sessions: {
      list: async () => (await db.openSessions.select(home)).map(decode),
      async get(sessionId: string) {
        const [r] = await db.openSessions.select(key(sessionId));
        return r ? decode(r) : null;
      },
      create: async (r: Session) => r.homeScope === homeScope && db.openSessions.insert(encode(r)),
      update: async (r: Session, v: Version) =>
        r.homeScope === homeScope &&
        (r.generation > v.generation || (r.generation === v.generation && r.revision > v.revision)) &&
        db.openSessions.update(encode(r), fence(r.sessionId, v)),
      remove: (sessionId: string, v: Version) => db.openSessions.remove(fence(sessionId, v)),
    },
    transfers: {
      list: async () => (await db.transfers.select(visible)).map(transfer),
      async get(id: string) {
        const [r] = await db.transfers.select(and(visible, eq(t.transferId, id)));
        return r ? transfer(r) : null;
      },
      create: async (r: Transfer) => local(r) && db.transfers.insert({ ...r, manifest: JSON.stringify(r.manifest) }),
      update: async (r: Transfer, state: Transfer['state']) =>
        local(r) &&
        db.transfers.update(
          { ...r, manifest: JSON.stringify(r.manifest) },
          and(
            eq(t.transferId, r.transferId),
            eq(t.sourceHome, r.sourceHome),
            eq(t.destHome, r.destHome),
            eq(t.sessionId, r.sessionId),
            eq(t.sourceGeneration, r.sourceGeneration),
            eq(t.state, state),
          ),
        ),
    },
  };
}
