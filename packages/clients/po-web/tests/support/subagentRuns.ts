import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createLiveValue } from '@agimon-ai/po-contract';
import type { JsonValue } from '@agimon-ai/po-contract/json';
import type { PoChildThread } from '@agimon-ai/po-core/childSession';
import type { SessionServiceState } from '@agimon-ai/po-core/sessionProtocol';

// The host serves child transcripts separately from the fleet's direct events.
const TEMP_ROOT_PREFIX = 'po-team';
const SCOPE_KEY_HASH_LENGTH = 16;
const RUN_STATUS_FILE_NAME = 'status.json';

let teamTempRoot = os.tmpdir();
let publishRuns: ((sessionId: string, payload: unknown) => void) | undefined;
const statuses = new Map<string, Map<string, Record<string, unknown>>>();

/** Points test run fixtures at the same isolated temporary root as the spawned hub. */
export function setTeamRunsTempRoot(root: string, publish?: (sessionId: string, payload: unknown) => void): void {
  teamTempRoot = root;
  publishRuns = publish;
}

/** The po-team runs directory a hub will watch for this session id. */
export function runsDirFor(sessionId: string): string {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('This platform has no uid to scope po-team runs by.');
  const scopeKey = createHash('sha256').update(sessionId.trim()).digest('hex').slice(0, SCOPE_KEY_HASH_LENGTH);
  return path.join(teamTempRoot, `${TEMP_ROOT_PREFIX}-uid-${String(uid)}`, 'sessions', scopeKey, 'runs');
}

export function publishRunStatuses(sessionId: string): void {
  const runs = [...(statuses.get(sessionId)?.values() ?? [])].map((status) => {
    const rawState = typeof status.state === 'string' ? status.state : 'queued';
    const state = rawState === 'completed' ? 'done' : rawState;
    return { ...status, state, rawState, tail: Array.isArray(status.tail) ? status.tail : [] };
  });
  publishRuns?.(sessionId, { runs });
}

/** Writes one run status the way po-team's status writer would. */
export function writeRunStatus(sessionId: string, status: Record<string, unknown>): void {
  const runDir = path.join(runsDirFor(sessionId), String(status.runId));
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, RUN_STATUS_FILE_NAME), JSON.stringify(status));
  const sessionStatuses = statuses.get(sessionId) ?? new Map<string, Record<string, unknown>>();
  sessionStatuses.set(String(status.runId), status);
  statuses.set(sessionId, sessionStatuses);
  publishRunStatuses(sessionId);
}

/** Removes the whole scope a test polluted, session dir included. */
export function removeRunsScope(sessionId: string): void {
  fs.rmSync(path.dirname(runsDirFor(sessionId)), { recursive: true, force: true });
  for (const status of statuses.get(sessionId)?.values() ?? []) {
    if (typeof status.sessionFile === 'string') journals.delete(status.sessionFile);
  }
  statuses.delete(sessionId);
  publishRunStatuses(sessionId);
}

const JOURNAL_DIR_NAME = 'journals';

type JournalEntry = Record<string, JsonValue>;

function createJournal(initial: JournalEntry[]) {
  const entries = initial.map((entry, index) => ({ ...entry, seq: index + 1 }));
  const state = createLiveValue<SessionServiceState>({ snapshot: { fastMode: false, locked: false } });
  const thread: PoChildThread = {
    state,
    async readTranscriptPage() {
      return {
        entries: [...entries],
        context: [],
        generation: 0,
        revision: entries.length,
        startCursor: entries.length ? '1' : null,
        endCursor: entries.length ? String(entries.length) : null,
        olderCursor: null,
        newerCursor: null,
      };
    },
  };
  return {
    thread,
    append(next: JournalEntry[]) {
      const events = next.map((item) => {
        const sequence = entries.length + 1;
        const entry = { ...item, seq: sequence };
        entries.push(entry);
        return { sequence, frame: { type: 'entry_appended', entry, transcriptCursor: String(sequence) } };
      });
      state.replace({
        snapshot: state.value.snapshot,
        presentation: { revision: entries.length, events, projections: [], dropped: 0 },
      });
    },
  };
}

const journals = new Map<string, ReturnType<typeof createJournal>>();

export function runThread(sessionId: string, runId: string): PoChildThread | undefined {
  const file = statuses.get(sessionId)?.get(runId)?.sessionFile;
  return typeof file === 'string' ? journals.get(file)?.thread : undefined;
}

/** One journal line the way Pi's SessionManager writes a message entry. */
export function journalEntry(id: string, message: JournalEntry): JournalEntry {
  return { type: 'message', id, parentId: null, timestamp: new Date().toISOString(), message };
}

/**
 * Writes a run's own Pi session journal, header first, and returns its path:
 * the value a run status carries as `sessionFile`. It lives under the same
 * session scope so removeRunsScope takes it away with the runs.
 */
export function writeRunJournal(sessionId: string, runId: string, entries: JournalEntry[]): string {
  const dir = path.join(path.dirname(runsDirFor(sessionId)), JOURNAL_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${runId}.jsonl`);
  const header = { type: 'session', version: 1, id: runId, timestamp: new Date().toISOString(), cwd: '/workspace' };
  fs.writeFileSync(file, [header, ...entries].map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  journals.set(file, createJournal(entries));
  return file;
}

/** Appends lines the way a live child session would, one whole entry at a time. */
export function appendRunJournal(file: string, entries: JournalEntry[]): void {
  fs.appendFileSync(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  journals.get(file)?.append(entries);
}

const AGENTS_DIR_NAME = 'agents';

/** Writes one agent definition under the hub's own Pi agent dir, where discovery reads user agents. */
export function writeAgentDefinition(agentDir: string, name: string, description: string): string {
  const dir = path.join(agentDir, AGENTS_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.md`);
  fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\nYou review code.\n`);
  return file;
}
