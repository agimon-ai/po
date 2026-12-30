// Shared Claude Code session state + cursor-based sync (Cases 1–4).
// Logic ported from pi-claude-bridge verbatim; wrapped in a class so the
// previously module-global `sharedSession` is constructible/testable.

import type { Context } from '@earendil-works/pi-ai';
import {
  type AssistantRecord,
  type JsonlRecord,
  type UserRecord,
  createSession,
  deleteSession,
  getSessionPath,
  normalizeProjectPath,
  parseJsonlFile,
  serializeJsonl,
  repairToolPairing,
  Session,
} from 'cc-session-io';

import { PROVIDER_ID, convertPiMessages } from './convert.js';
import { NOOP_BRIDGE_LOGGER, type BridgeLogger } from './debug.js';
import type { SessionStoreHost } from './host.js';
import { readTailRecords } from './session-tail.js';
import { verifyWrittenSession } from './session-verify.js';

const textEncoder = new TextEncoder();

export interface SessionState {
  sessionId: string;
  cursor: number;
  cwd: string;
  needsRebuild?: boolean;
  forceRotate?: boolean;
}

export interface SyncResult {
  sessionId: string | null;
  path: 'clean-start' | 'empty-rebuild' | 'reuse' | 'append' | 'rebuild';
}

export type SyncDiagnostics = Record<string, string | number | boolean>;

/** Records as the API sees them: consecutive same-role records merge into one message. */
function apiMessages(records: readonly JsonlRecord[]): { role: string; blocks: Record<string, unknown>[] }[] {
  const out: { role: string; blocks: Record<string, unknown>[] }[] = [];
  for (const record of records) {
    if (record.type !== 'user' && record.type !== 'assistant') continue;
    const content = (record as UserRecord | AssistantRecord).message.content as unknown;
    const blocks =
      typeof content === 'string'
        ? [{ type: 'text', text: content }]
        : (content as Record<string, unknown>[]).map((block) => ({ ...block, cache_control: undefined }));
    const last = out.at(-1);
    if (last?.role === record.type) last.blocks.push(...blocks);
    else out.push({ role: record.type, blocks });
  }
  return out;
}

/** Where a rebuilt session first departs from the file the live CLI wrote. Shapes only, no content. */
export function firstSessionDifference(live: readonly JsonlRecord[], rebuilt: readonly JsonlRecord[]): SyncDiagnostics {
  const a = apiMessages(live);
  const b = apiMessages(rebuilt);
  const result: SyncDiagnostics = {
    liveMessages: a.length,
    rebuiltMessages: b.length,
    liveAttachments: live.filter((record) => record.type === 'attachment').length,
  };
  for (let m = 0; m < Math.min(a.length, b.length); m++) {
    if (a[m].role !== b[m].role) return { ...result, liveDiffMessage: m, liveDiffField: 'role' };
    for (let i = 0; i < Math.max(a[m].blocks.length, b[m].blocks.length); i++) {
      const x = a[m].blocks[i];
      const y = b[m].blocks[i];
      if (JSON.stringify(x) === JSON.stringify(y)) continue;
      const field =
        !x || !y
          ? 'count'
          : (Object.keys({ ...x, ...y }).find((key) => JSON.stringify(x[key]) !== JSON.stringify(y[key])) ??
            'key_order');
      return {
        ...result,
        liveDiffMessage: m,
        liveDiffBlock: i,
        liveDiffBlockType: String((x ?? y).type),
        liveDiffField: field,
      };
    }
  }
  return a.length === b.length
    ? { ...result, liveDiffMessage: -1 }
    : { ...result, liveDiffMessage: Math.min(a.length, b.length), liveDiffField: 'count' };
}

export type NotifyFn = (message: string, level: 'warning' | 'error') => void;

function safeRealpath(p: string, fs: SessionStoreHost['fs']): string {
  try {
    return fs.realpathSync(p);
  } catch (e) {
    return `<failed: ${(e as Error).message}>`;
  }
}

/** Size of a file, or null when it cannot be read (for example, a transcript not written yet). */
function safeFileSize(p: string, fs: SessionStoreHost['fs']): number | null {
  try {
    return fs.statSync(p).size;
  } catch {
    return null;
  }
}

function debugSessionPaths(
  label: string,
  cwd: string,
  jsonlPath: string,
  host: SessionStoreHost,
  logger: Pick<BridgeLogger, 'debug'>,
): void {
  const env = host.env();
  const realCwd = safeRealpath(cwd, host.fs);
  const fileSize = safeFileSize(jsonlPath, host.fs);
  const fileExists = fileSize != null;
  logger.debug(`${label}: cwd=${cwd}`);
  if (realCwd !== cwd)
    logger.debug(`${label}: realpath(cwd)=${realCwd} (DIFFERS — symlink-resolved path is what CC SDK uses)`);
  logger.debug(`${label}: jsonlPath=${jsonlPath}`);
  logger.debug(`${label}: fileExists=${fileExists}${fileSize != null ? ` size=${fileSize}` : ''}`);
  logger.debug(`${label}: env.CLAUDE_CONFIG_DIR=${env.CLAUDE_CONFIG_DIR ?? '(unset)'} HOME=${env.HOME ?? '(unset)'}`);
}

/** Open only a confirmed tail; the file prefix is intentionally not inspected. */
function openTailSession(sessionId: string, cwd: string, host: SessionStoreHost, model?: string): Session | undefined {
  const projectPath = normalizeProjectPath(cwd);
  const jsonlPath = getSessionPath(sessionId, projectPath, host.env().CLAUDE_CONFIG_DIR);
  const tail = readTailRecords(jsonlPath, host.fs);
  if (!tail) return undefined;
  const newest = tail.records
    .filter((record): record is UserRecord | AssistantRecord => record.type === 'user' || record.type === 'assistant')
    .at(-1);
  if (!newest) return undefined;
  // Metadata follows the newest message, not the omitted head. Session.save
  // appends pending records and chains from the tail without rewriting it.
  return new Session({
    sessionId,
    projectPath,
    jsonlPath,
    records: tail.records,
    fileExists: true,
    slug: newest.slug,
    cwd: newest.cwd,
    version: newest.version,
    gitBranch: newest.gitBranch,
    ...(model ? { model } : {}),
  });
}

/** Content of the newest response: the CLI writes one response as several records sharing a message id. */
function lastResponseContent(session: Session | undefined): unknown[] | undefined {
  const records = session?.messages ?? [];
  const last = records.at(-1);
  if (last?.type !== 'assistant') return undefined;
  let start = records.length - 1;
  while (start > 0) {
    const previous = records[start - 1];
    if (previous.type !== 'assistant' || previous.message.id !== last.message.id) break;
    start--;
  }
  return records.slice(start).flatMap((record) => (record as AssistantRecord).message.content);
}
function importBatch(session: Session, messages: Parameters<Session['importMessages']>[0]): void {
  const start = session.messages.length;
  session.importMessages(messages);
  const records = session.messages.slice(start);
  if (
    records.length !== messages.length ||
    records.some((record, index) => record.type !== messages[index].role || record.sessionId !== session.sessionId)
  )
    throw new Error('Session import record correspondence mismatch');
  // importMessages rebuilds image and tool_result blocks in its own shape and key
  // order; restore ours so the record bytes match what the CLI writes live.
  messages.forEach((message, index) => {
    if (
      message.role === 'user' &&
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === 'image' || block.type === 'tool_result')
    ) {
      const record = records[index];
      if (record.type !== 'user') throw new Error('Import record correspondence mismatch');
      record.message.content = message.content;
    }
  });
}

type SessionMessages = Parameters<Session['importMessages']>[0];

function convertForImport(
  messages: Context['messages'],
  customToolNameToSdk?: Map<string, string>,
  modelId?: string,
  logger: Pick<BridgeLogger, 'debug'> = NOOP_BRIDGE_LOGGER,
): SessionMessages {
  const { anthropicMessages, sanitizedIds } = convertPiMessages(messages, customToolNameToSdk, modelId);

  logger.debug(`convertForImport: ${messages.length} pi msgs → ${anthropicMessages.length} anthropic msgs`);
  logger.debug(
    `convertForImport: imported roles:`,
    anthropicMessages
      .map((m, i) => {
        const c = m.content;
        if (typeof c === 'string') return `[${i}]${m.role}:text`;
        if (Array.isArray(c)) return `[${i}]${m.role}:${c.map((b: { type: string }) => b.type).join('+')}`;
        return `[${i}]${m.role}:?`;
      })
      .join(' '),
  );
  if (sanitizedIds.size > 0) {
    logger.debug(
      `convertForImport: sanitized ${sanitizedIds.size} tool IDs:`,
      [...sanitizedIds.entries()].map(([orig, clean]) => (orig === clean ? orig : `${orig}→${clean}`)).join(', '),
    );
  }
  const repaired = repairToolPairing(anthropicMessages);
  if (repaired.length !== anthropicMessages.length) {
    logger.debug(`convertForImport: repairToolPairing ${anthropicMessages.length} → ${repaired.length} msgs`);
  }
  return repaired;
}

interface MessageGroup {
  role: string;
  signature: string[];
  /** First and last index of the group's messages in the source list. */
  start: number;
  end: number;
}

/** What a block says, minus tool inputs and results: the live CLI's copy of those is the one the cache holds. */
function blockSignature(block: Record<string, unknown>): string {
  if (block.type === 'text') return `text:${String(block.text)}`;
  if (block.type === 'tool_use') return `tool_use:${String(block.id)}:${String(block.name)}`;
  if (block.type === 'tool_result') return `tool_result:${String(block.tool_use_id)}`;
  if (block.type === 'image') return `image:${JSON.stringify(block.source)}`;
  return String(block.type);
}

/** Messages as the API merges them. Meta records ride along without a signature: only the CLI writes them. */
function groupMessages(entries: { role: string; content: unknown; meta: boolean; index: number }[]): MessageGroup[] {
  const groups: MessageGroup[] = [];
  for (const entry of entries) {
    const blocks =
      typeof entry.content === 'string'
        ? [{ type: 'text', text: entry.content }]
        : (entry.content as Record<string, unknown>[]);
    const signature = entry.meta ? [] : blocks.map(blockSignature);
    const last = groups.at(-1);
    if (last?.role === entry.role) {
      last.signature.push(...signature);
      last.end = entry.index;
    } else groups.push({ role: entry.role, signature, start: entry.index, end: entry.index });
  }
  return groups;
}

interface LiveCarry {
  /** Live records kept verbatim: everything before this index. */
  cut: number;
  /** Converted messages still to import: everything from this index. */
  start: number;
  groups: number;
}

/**
 * The longest prefix of the live session that says what the converted history
 * says. Carrying those records verbatim keeps what only the CLI writes (image
 * source notes, normalized tool inputs) so a rebuild resumes on the cached prefix.
 */
function planLiveCarry(live: readonly JsonlRecord[], wanted: SessionMessages): LiveCarry | undefined {
  const liveGroups = groupMessages(
    live.flatMap((record, index) =>
      record.type === 'user' || record.type === 'assistant'
        ? [
            {
              role: record.type,
              content: (record as UserRecord | AssistantRecord).message.content,
              meta: (record as UserRecord).isMeta === true,
              index,
            },
          ]
        : [],
    ),
  );
  const wantedGroups = groupMessages(
    wanted.map((message, index) => ({ role: message.role, content: message.content, meta: false, index })),
  );
  let groups = 0;
  while (
    groups < Math.min(liveGroups.length, wantedGroups.length) &&
    liveGroups[groups].role === wantedGroups[groups].role &&
    JSON.stringify(liveGroups[groups].signature) === JSON.stringify(wantedGroups[groups].signature)
  )
    groups++;
  // The rest imports on its own, so it must not pair with a tool_use left in the carried part.
  const startOf = (count: number) => wantedGroups[count]?.start ?? wanted.length;
  while (groups > 0) {
    const rest = wanted.slice(startOf(groups));
    if (JSON.stringify(repairToolPairing(rest)) === JSON.stringify(rest)) break;
    groups--;
  }
  return groups === 0 ? undefined : { cut: liveGroups[groups - 1].end + 1, start: startOf(groups), groups };
}

/** A rotated session gets fresh uuids so it never shares a chain with the orphaned file. */
function carriedRecords(live: readonly JsonlRecord[], cut: number, rotate: boolean): JsonlRecord[] {
  const kept = live.slice(0, cut);
  if (!rotate) return kept;
  const ids = new Map(
    kept.flatMap((record) => (typeof record.uuid === 'string' ? [[record.uuid, crypto.randomUUID()]] : [])),
  );
  return kept.map(
    (record) =>
      Object.fromEntries(
        Object.entries(record).map(([key, value]) => [
          key,
          /uuid$/i.test(key) && typeof value === 'string' ? (ids.get(value) ?? value) : value,
        ]),
      ) as JsonlRecord,
  );
}

export class SessionStore {
  private state: SessionState | null = null;
  private notify?: NotifyFn;
  private host: SessionStoreHost;
  private logger: Pick<BridgeLogger, 'debug' | 'diagDump'> & Partial<Pick<BridgeLogger, 'warn'>>;
  committedSnapshot?: ReadonlyMap<string, string>;
  committedEntryIndex?: ReadonlyMap<string, string>;
  private owner: string | undefined;
  private inputHashes: string[] = [];
  private inputPolicy = '';
  private stagedHashes: string[] = [];
  /** Why the last sync took its path; cache diagnostics only, never content. */
  lastSyncDiagnostics: SyncDiagnostics = {};

  constructor(
    notify: NotifyFn | undefined,
    host: SessionStoreHost,
    logger: Pick<BridgeLogger, 'debug' | 'diagDump'> & Partial<Pick<BridgeLogger, 'warn'>> = NOOP_BRIDGE_LOGGER,
  ) {
    this.notify = notify;
    this.host = host;
    this.logger = logger;
  }

  get current(): SessionState | null {
    return this.state;
  }

  clear(): void {
    this.committedSnapshot = undefined;
    this.committedEntryIndex = undefined;
    this.state = null;
    this.inputHashes = [];
    this.inputPolicy = '';
    this.stagedHashes = [];
  }

  /** Force a rebuild on the next sync, keeping the same session id. */
  markRebuild(): void {
    if (this.state) this.state = { ...this.state, needsRebuild: true };
  }

  /** Force a rebuild with a rotated id (post-abort: avoid racing an orphaned writer). */
  markAborted(): void {
    if (this.state) this.state = { ...this.state, needsRebuild: true, forceRotate: true };
  }

  /** Drop the post-abort rotation after a clean interrupt; the rebuild stays. */
  keepAfterAbort(): void {
    if (this.state) this.state = { ...this.state, needsRebuild: true, forceRotate: false };
  }

  /** Move the cursor forward after messages were handled outside sync(). */
  advanceCursor(cursor: number): void {
    if (this.state) this.state.cursor = cursor;
  }

  /** Record the session a completed query ended on. */
  commit(
    sessionId: string,
    cursor: number,
    cwd: string,
    owner = this.owner,
    snapshot?: ReadonlyMap<string, string>,
    entryIndex?: ReadonlyMap<string, string>,
  ): void {
    this.committedSnapshot = snapshot;
    this.committedEntryIndex = entryIndex;
    this.owner = owner;
    if (this.stagedHashes.length >= cursor && this.inputHashes.length < cursor)
      this.inputHashes = this.stagedHashes.slice(0, cursor);
    this.state = { sessionId, cursor, cwd };
  }

  private hashes(messages: Context['messages'], map?: Map<string, string>, model?: string): string[] {
    return messages.map((message) =>
      this.host.sha256Hex(
        JSON.stringify(
          convertPiMessages([message], map, model).anthropicMessages.map(({ role, content }) => ({ role, content })),
        ),
      ),
    );
  }

  private policy(map?: Map<string, string>, model?: string): string {
    // oxlint-disable-next-line typescript/require-array-sort-compare -- Keep the imported policy fingerprint's default UTF-16 ordering.
    return JSON.stringify([model, [...(map ?? [])].sort()]);
  }

  matchesPrefix(
    messages: Context['messages'],
    map?: Map<string, string>,
    model?: string,
    cwd = this.state?.cwd,
    owner = this.owner,
  ): boolean {
    return this.matchesHashes(this.hashes(messages, map, model), this.policy(map, model), cwd, owner);
  }

  private matchesHashes(hashes: string[], policy: string, cwd: string | undefined, owner?: string): boolean {
    return (
      this.owner === owner &&
      (!this.state || this.state.cwd === cwd) &&
      !this.state?.needsRebuild &&
      !this.state?.forceRotate &&
      (this.state?.cursor ?? this.inputHashes.length) === this.inputHashes.length &&
      this.inputPolicy === policy &&
      this.inputHashes.every((hash, index) => hashes[index] === hash)
    );
  }

  /** Which matchesHashes condition failed, checked in the same order. */
  private mismatchReason(hashes: string[], policy: string, cwd: string, owner?: string): string {
    if (!this.state && this.inputHashes.length === 0) return 'first';
    if (this.owner !== owner) return 'owner';
    if (this.state && this.state.cwd !== cwd) return 'cwd';
    if (this.state?.forceRotate) return 'aborted';
    if (this.state?.needsRebuild) return 'marked';
    if ((this.state?.cursor ?? this.inputHashes.length) !== this.inputHashes.length) return 'cursor';
    if (this.inputPolicy !== policy) return 'policy';
    if (this.inputHashes.some((hash, index) => hashes[index] !== hash)) return 'history';
    return 'none';
  }

  /** Tail not yet handled by the live query (including busy steering). */
  unacceptedTail(messages: Context['messages']): Context['messages'] {
    return messages.slice(this.inputHashes.length);
  }

  accept(messages: Context['messages'], map?: Map<string, string>, model?: string): void {
    this.inputHashes = this.hashes(messages, map, model);
    this.stagedHashes = this.inputHashes;
    this.inputPolicy = this.policy(map, model);
    this.advanceCursor(messages.length);
  }

  sync(
    messages: Context['messages'],
    cwd: string,
    customToolNameToSdk?: Map<string, string>,
    modelId?: string,
    owner?: string,
  ): SyncResult {
    const hashes = this.hashes(messages, customToolNameToSdk, modelId);
    const policy = this.policy(customToolNameToSdk, modelId);
    const appendOnly = this.matchesHashes(hashes, policy, cwd, owner);
    const firstChangedMessage = this.inputHashes.findIndex((hash, index) => hashes[index] !== hash);
    this.lastSyncDiagnostics = {
      syncReason: this.mismatchReason(hashes, policy, cwd, owner),
      messageCount: messages.length,
      previousCursor: this.state?.cursor ?? -1,
      acceptedMessages: this.inputHashes.length,
      firstChangedMessage,
    };
    this.stagedHashes = hashes;
    // Detach rather than deleting/rebuilding a foreign owner or project file.
    if (this.owner !== owner || (this.state && this.state.cwd !== cwd)) this.state = null;
    this.owner = owner;
    const priorMessages = messages.slice(0, -1);

    // REUSE path
    if (this.state && appendOnly && priorMessages.length >= this.state.cursor) {
      const missed = priorMessages.slice(this.state.cursor);
      // Only an assistant turn claude-bridge produced is already in the CC
      // session; one from another provider (model swap) must be rebuilt in.
      const trailingAssistantOnly =
        missed.length === 1 &&
        (missed[0] as { role?: string }).role === 'assistant' &&
        (missed[0] as { provider?: string }).provider === PROVIDER_ID;
      const trailingConfirmed =
        trailingAssistantOnly &&
        (() => {
          try {
            const session = openTailSession(this.state!.sessionId, cwd, this.host, modelId);
            const owned = convertPiMessages(missed, customToolNameToSdk, modelId).anthropicMessages[0];
            return (
              session!.messages.every((record) => record.sessionId === this.state!.sessionId) &&
              owned?.role === 'assistant' &&
              JSON.stringify(lastResponseContent(session)) === JSON.stringify(owned.content)
            );
          } catch {
            return false;
          }
        })();
      if (missed.length === 0 || trailingConfirmed) {
        if (trailingConfirmed) {
          this.state = {
            ...this.state,
            cursor: priorMessages.length,
            cwd,
          };
        }
        this.inputHashes = hashes.slice(0, this.state.cursor);
        this.inputPolicy = policy;
        this.logger.debug(
          `Case 3: ${trailingAssistantOnly ? 'advanced cursor past trailing assistant, ' : ''}resuming session ${this.state.sessionId.slice(0, 8)}, cursor=${this.state.cursor}`,
        );
        this.logger.debug(`syncResult: path=reuse sessionId=${this.state.sessionId} cursor=${this.state.cursor}`);
        return { sessionId: this.state.sessionId, path: 'reuse' };
      }
      const leading = missed[0];
      if (
        appendOnly &&
        leading?.role === 'assistant' &&
        leading.provider === PROVIDER_ID &&
        leading.model === modelId &&
        leading.stopReason === 'stop'
      ) {
        let session: Session | undefined;
        try {
          session = openTailSession(this.state.sessionId, cwd, this.host, modelId);
        } catch {
          this.logger.debug('append: unreadable session, rebuilding from the host transcript');
        }
        const owned = convertPiMessages([leading], customToolNameToSdk, modelId).anthropicMessages[0];
        const tail = convertPiMessages(missed.slice(1), customToolNameToSdk, modelId).anthropicMessages;
        // Only append a closed tail after a confirmed SDK-owned response. A tool
        // result requiring older pairing, changed prefix or abort still rebuilds.
        if (
          session &&
          session.sessionId === this.state.sessionId &&
          session.messages.every((record) => record.sessionId === this.state!.sessionId) &&
          owned?.role === 'assistant' &&
          JSON.stringify(lastResponseContent(session)) === JSON.stringify(owned.content) &&
          tail.length > 0 &&
          JSON.stringify(repairToolPairing(tail)) === JSON.stringify(tail)
        ) {
          importBatch(session, tail);
          try {
            session.save();
          } catch (error) {
            this.markRebuild();
            throw error;
          }
          this.state = { ...this.state, cursor: priorMessages.length };
          this.inputHashes = hashes.slice(0, priorMessages.length);
          this.inputPolicy = policy;
          this.logger.debug(`syncResult: path=append sessionId=${session.sessionId} added=${tail.length}`);
          return { sessionId: session.sessionId, path: 'append' };
        }
      }
    }

    // REBUILD path
    if (this.lastSyncDiagnostics.syncReason === 'none')
      this.lastSyncDiagnostics.syncReason = !this.state
        ? 'detached'
        : priorMessages.length < this.state.cursor
          ? 'shorter'
          : 'tail-not-appendable';
    if (priorMessages.length === 0) {
      this.state = null;
      this.inputHashes = hashes;
      this.inputPolicy = policy;
      this.logger.debug(`Case 1: clean start, ${messages.length} total messages`);
      this.logger.debug(`syncResult: path=clean-start`);
      return { sessionId: null, path: 'clean-start' };
    }

    const previousSessionId = this.state?.sessionId;
    const previousCursor = this.state?.cursor ?? 0;
    const preserveId = previousSessionId !== undefined && !this.state?.forceRotate;
    let liveRecords: JsonlRecord[] | undefined;
    if (previousSessionId !== undefined) {
      try {
        liveRecords = parseJsonlFile(
          getSessionPath(previousSessionId, normalizeProjectPath(cwd), this.host.env().CLAUDE_CONFIG_DIR),
        );
      } catch {
        this.lastSyncDiagnostics.liveUnreadable = true;
      }
    }
    if (preserveId) {
      deleteSession(previousSessionId!, cwd, this.host.env().CLAUDE_CONFIG_DIR);
    }
    const createOptions = {
      projectPath: cwd,
      claudeDir: this.host.env().CLAUDE_CONFIG_DIR,
      ...(preserveId ? { sessionId: previousSessionId } : {}),
      ...(modelId ? { model: modelId } : {}),
    };
    let session = createSession(createOptions);
    const wanted = convertForImport(priorMessages, customToolNameToSdk, modelId, this.logger);
    // Same conversion policy and an unforeign file: the live CLI records still describe this history.
    const plan =
      liveRecords &&
      this.inputPolicy === policy &&
      liveRecords.every(
        (record) => (record.type !== 'user' && record.type !== 'assistant') || record.sessionId === previousSessionId,
      )
        ? planLiveCarry(liveRecords, wanted)
        : undefined;
    let rest = wanted;
    if (plan) {
      try {
        for (const record of carriedRecords(liveRecords!, plan.cut, !preserveId)) session.dangerousAppendRecord(record);
        session.save();
        const newest = session.messages.at(-1)!;
        // Reopen over the carried file so the import chains from its newest record.
        session = new Session({
          sessionId: session.sessionId,
          projectPath: session.projectPath,
          jsonlPath: session.jsonlPath,
          records: [...session.records],
          fileExists: true,
          slug: newest.slug,
          cwd: newest.cwd,
          version: newest.version,
          gitBranch: newest.gitBranch,
          ...(modelId ? { model: modelId } : {}),
        });
        rest = wanted.slice(plan.start);
        Object.assign(this.lastSyncDiagnostics, { liveCarriedMessages: plan.groups, liveCarriedRecords: plan.cut });
      } catch (error) {
        this.logger.debug(`rebuild: live prefix not carried: ${(error as Error).message}`);
        this.lastSyncDiagnostics.liveCarryFailed = true;
        deleteSession(session.sessionId, cwd, this.host.env().CLAUDE_CONFIG_DIR);
        session = createSession({ ...createOptions, sessionId: session.sessionId });
      }
    }
    if (rest.length) importBatch(session, rest);
    session.save();
    const imported = session.messages.length;
    if (liveRecords) Object.assign(this.lastSyncDiagnostics, firstSessionDifference(liveRecords, session.records));
    // Priors that convert to nothing (e.g. pi's system prompt carried as a
    // `system`-role message ahead of the first prompt) leave no records, and
    // cc-session-io's save() writes no file for an empty session. Resuming
    // that id fails with "No conversation found", so start clean instead.
    if (imported === 0 || !this.host.fs.existsSync(session.jsonlPath)) {
      this.logger.debug(
        `Case 1 empty-rebuild: ${priorMessages.length} prior msgs → ${imported} records, file ${this.host.fs.existsSync(session.jsonlPath) ? 'present' : 'missing'}; starting clean instead of resuming ${session.sessionId.slice(0, 8)}`,
      );
      if (imported > 0)
        this.verify(
          session.jsonlPath,
          session.sessionId,
          textEncoder.encode(serializeJsonl([...session.records])).byteLength,
          cwd,
        );
      this.state = null;
      return { sessionId: null, path: 'empty-rebuild' };
    }
    this.verify(
      session.jsonlPath,
      session.sessionId,
      textEncoder.encode(serializeJsonl([...session.records])).byteLength,
      cwd,
    );
    this.inputHashes = hashes.slice(0, priorMessages.length);
    this.inputPolicy = policy;
    this.state = {
      sessionId: session.sessionId,
      cursor: priorMessages.length,
      cwd,
    };
    if (previousSessionId === undefined) {
      this.logger.debug(
        `Case 2: first turn with ${priorMessages.length} prior messages → session ${session.sessionId.slice(0, 8)}, ${session.messages.length} records`,
      );
    } else if (preserveId) {
      const missedCount = priorMessages.length - previousCursor;
      this.logger.debug(
        `Case 4: ${missedCount} missed messages, ${priorMessages.length} total → rewrote session ${session.sessionId.slice(0, 8)} (same id), ${session.messages.length} records`,
      );
    } else {
      this.logger.debug(
        `Case 4 post-abort: ${priorMessages.length} total → new session ${session.sessionId.slice(0, 8)} (was ${previousSessionId.slice(0, 8)}, rotated to avoid race with orphan writer), ${session.messages.length} records`,
      );
    }
    debugSessionPaths(`${session.sessionId.slice(0, 8)}`, cwd, session.jsonlPath, this.host, this.logger);
    this.logger.debug(
      `syncResult: path=rebuild sessionId=${session.sessionId} priors=${priorMessages.length} ${previousSessionId === undefined ? 'first' : preserveId ? 'preserved' : 'rotated-post-abort'}`,
    );
    return { sessionId: session.sessionId, path: 'rebuild' };
  }

  private verify(jsonlPath: string, expectedSessionId: string, expectedBytes: number, cwd: string): void {
    const claudeConfigDir = this.host.env().CLAUDE_CONFIG_DIR;
    const warnings = verifyWrittenSession(jsonlPath, expectedSessionId, expectedBytes, this.host.fs);
    for (const msg of warnings) {
      (this.logger.warn ?? this.logger.debug)(`WARNING session verify: ${msg}`);
      this.notify?.(
        `Session file issue: ${msg}\n` +
          `cwd=${cwd} realpath=${safeRealpath(cwd, this.host.fs)} CLAUDE_CONFIG_DIR=${claudeConfigDir ?? '(unset)'}\n` +
          `Please copy and paste this message into a new issue. Check LogSink service po-claude-bridge for diagnostics.`,
        'warning',
      );
      this.logger.diagDump('session_verify_fail', {
        msg,
        jsonlPath,
        cwd,
        realpath: safeRealpath(cwd, this.host.fs),
        claudeConfigDir: claudeConfigDir ?? null,
      });
    }
  }
}
