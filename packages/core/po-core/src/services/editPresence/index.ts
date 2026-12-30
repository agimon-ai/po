import type {
  PoEditPresence,
  PoEditPresenceAgent,
  PoEditPresenceEntry,
  PoEditPresenceLedger,
} from '../../schemas/packageApi';

/** One workspace's live editors and the agents that encountered their files. Paths arrive canonicalized by file-edit. */
export function createEditPresence(): PoEditPresence {
  const edits: PoEditPresenceLedger = new Map();
  const touches = new Map<string, Map<string, PoEditPresenceAgent>>();
  const liveEditors = (file: string): PoEditPresenceEntry[] => {
    const entries = edits.get(file);
    if (!entries) return [];
    for (const [key, entry] of entries) if (!entry.agent.isLive()) entries.delete(key);
    if (entries.size === 0) edits.delete(file);
    return [...entries.values()];
  };
  const touch = (file: string, agent: PoEditPresenceAgent): readonly PoEditPresenceEntry[] => {
    const agents = touches.get(file) ?? new Map<string, PoEditPresenceAgent>();
    agents.set(agent.key, agent);
    touches.set(file, agents);
    return liveEditors(file)
      .filter((entry) => entry.agent.key !== agent.key)
      .sort((a, b) => b.at - a.at);
  };
  return {
    touch,
    record(file, entry) {
      const entries = edits.get(file) ?? new Map<string, PoEditPresenceEntry>();
      entries.set(entry.agent.key, entry);
      edits.set(file, entries);
      touch(file, entry.agent);
    },
    forget(agentKey) {
      for (const ledger of [edits, touches]) {
        for (const [file, entries] of ledger) {
          entries.delete(agentKey);
          if (entries.size === 0) ledger.delete(file);
        }
      }
    },
    canCommunicate(sourceSessionId, targetSessionId) {
      if (sourceSessionId === targetSessionId) return false;
      for (const file of edits.keys()) {
        const writers = liveEditors(file);
        const agents = [...(touches.get(file)?.values() ?? [])].filter((agent) => agent.isLive());
        const editedBy = (id: string) => writers.some((entry) => entry.agent.contact === id);
        const touchedBy = (id: string) => agents.some((agent) => agent.contact === id);
        if (
          (editedBy(sourceSessionId) && touchedBy(targetSessionId)) ||
          (editedBy(targetSessionId) && touchedBy(sourceSessionId))
        )
          return true;
      }
      return false;
    },
    clear() {
      edits.clear();
      touches.clear();
    },
  };
}
