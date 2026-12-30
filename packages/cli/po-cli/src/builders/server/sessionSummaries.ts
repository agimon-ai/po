import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import type { PoSessionMemberStatus } from '@agimon-ai/po-core/hubChannel';

export interface SessionSummariesOptions {
  /** The hub's setter normalizes the text (trim, one line, 160 characters). */
  setSessionSummary(sessionId: string, summary: string | undefined): void;
  /** The hub's status setter normalizes text, stamps expiry unless passed, and returns the effective status. */
  setSessionStatus?(
    sessionId: string,
    input: { text?: string; busy?: boolean } | undefined,
    expiresAt?: string,
  ): PoSessionMemberStatus | undefined;
  /** The summary the hub now shows for a live session. */
  currentSummary(sessionId: string): string | undefined;
  records(): readonly OpenSessionRecord[];
  saveRecord(record: OpenSessionRecord): boolean | Promise<boolean>;
  patchSummary(id: string, summary: string | undefined): void;
  notice(message: string): void;
}

export interface SessionSummaries {
  /** Publishes a session's own summary and keeps the normalized line on its record. */
  publish(sessionId: string, summary: string | undefined): void;
  /** Publishes or clears a session's member-set status and persists it on its record. */
  publishStatus(
    sessionId: string,
    input: { text?: string; busy?: boolean } | undefined,
  ): Promise<{ status: PoSessionMemberStatus | null; persisted: boolean }>;
  /** Shows a revived session's recorded summary and unexpired member status again. */
  restore(record: OpenSessionRecord): void;
}

/** Fields only the record holds, which a revival under the same id must not drop when it rewrites the record. */
export function recordCarryOver(
  previous: OpenSessionRecord | undefined,
): Pick<OpenSessionRecord, 'summary' | 'memberStatus' | 'coordinator' | 'share'> {
  return {
    ...(previous?.summary === undefined ? {} : { summary: previous.summary }),
    ...(previous?.memberStatus === undefined ? {} : { memberStatus: previous.memberStatus }),
    ...(previous?.coordinator === undefined ? {} : { coordinator: previous.coordinator }),
    ...(previous?.share === undefined ? {} : { share: previous.share }),
  };
}

export function createSessionSummaries(options: SessionSummariesOptions): SessionSummaries {
  return {
    publish(sessionId, summary) {
      options.setSessionSummary(sessionId, summary);
      const record = options.records().find((entry) => entry.sessionId === sessionId);
      const next = options.currentSummary(sessionId);
      if (record === undefined || record.summary === next) return;
      options.patchSummary(sessionId, next);
    },
    async publishStatus(sessionId, input) {
      const next = options.setSessionStatus?.(sessionId, input);
      const status = next ?? null;
      const record = options.records().find((entry) => entry.sessionId === sessionId);
      if (record === undefined) return { status, persisted: false };
      if (record.memberStatus === undefined && next === undefined) return { status, persisted: true };
      const { memberStatus: _previous, ...rest } = record;
      const persisted = await options.saveRecord(next === undefined ? rest : { ...rest, memberStatus: next });
      if (!persisted) options.notice(`Session '${sessionId}' status could not be recorded.`);
      return { status, persisted };
    },
    restore(record) {
      if (record.summary !== undefined) options.setSessionSummary(record.sessionId, record.summary);
      const saved = record.memberStatus;
      if (saved === undefined) return;
      const expiry = Date.parse(saved.expiresAt);
      if (!Number.isFinite(expiry) || expiry <= Date.now()) return;
      options.setSessionStatus?.(
        record.sessionId,
        {
          ...(saved.text === undefined ? {} : { text: saved.text }),
          ...(saved.busy ? { busy: true } : {}),
        },
        saved.expiresAt,
      );
    },
  };
}
