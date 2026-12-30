import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { AuthPairingIdentity, AuthPairingRequest } from '@agimon-ai/po-core';
import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import type { PoAuditEntry as AuditEntry } from '@agimon-ai/po-core/serverPlugin';
import type { PoAuditEntry, PoHostTeamService, PoHostTeamSource } from '@agimon-ai/po-core/serverPlugin';

import { cliHost } from '../../bin/hostBootstrap';
import type { SessionShare } from './headlessServer';
import type { CallerAccess, HostTeam } from './headlessServer';

const getFs = () =>
  createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
    resolvePath: (base, target) => cliHost.path.resolve(base, target),
  });

export interface HostTeamOptions {
  /** Runs after the team that was read differs from the one before: someone joined, left or changed role. */
  onChange(): void;
  onNotice(message: string): void;
  /** Keeps one audit line durably. */
  audit(entry: PoAuditEntry): void;
}

export interface HostTeamState {
  /** What the sign-in server on this host registers into. */
  readonly service: PoHostTeamService;
  /** The installed issuer, independent of whether its owner or roster has been read. */
  issuer(): string | undefined;
  /**
   * The team `owner` owns, as last read. Undefined when no sign-in server runs here or the owner signed in
   * somewhere else. `loading` starts a read and admits nobody until it lands, and stays while they own several.
   */
  team(owner: { issuer: string; subject: string }): HostTeam | 'loading' | undefined;
  /**
   * A person's global settings as the sign-in server on this host keeps them. `left` when they are no longer on
   * `org`, undefined when they signed in somewhere else or no sign-in server runs here.
   */
  memberSettings(
    person: { issuer: string; subject: string },
    org: string,
  ): Promise<{ yaml: string } | 'left' | undefined>;
  /** Resolves only this source's one-use proof and rechecks the host's current owner team. */
  pairingAccount(proof: string, request: AuthPairingRequest): Promise<AuthPairingIdentity | undefined>;
  /** Only the active roster may attest a membership incarnation. */
  teamIncarnation(person: { issuer: string; subject: string; org: string }): number | undefined;
  /** Reads the current team again. A failed read admits nobody until a successful read. */
  refresh(): Promise<void>;
}

/** The host's view of its owner's team: read from the sign-in server, held in memory, compared on every refresh. */
export function createHostTeam(options: HostTeamOptions): HostTeamState {
  let source: PoHostTeamSource | undefined;
  let owner: string | undefined;
  /** Undefined until read. `several` admits nobody. A roster with no org is an owner who owns no team. */
  let held:
    | { org: string; members: ReadonlyMap<string, { role: string; orgIncarnation?: number }> }
    | 'several'
    | undefined;
  let reading: Promise<void> = Promise.resolve();
  const read = (): Promise<void> => {
    reading = reading.then(async () => {
      const from = source;
      const wanted = owner;
      if (!from || wanted === undefined) return;
      try {
        const answer = await from.team(wanted);
        if (from !== source || wanted !== owner) return;
        const next =
          answer === 'several'
            ? answer
            : {
                org: answer?.org ?? '',
                members: new Map(
                  (answer?.members ?? [{ subject: wanted, role: 'owner' }]).map((member) => [member.subject, member]),
                ),
              };
        const print = (value: typeof held): string =>
          value === undefined || value === 'several' ? String(value) : JSON.stringify([value.org, [...value.members]]);
        const changed = print(next) !== print(held);
        held = next;
        if (!changed) return;
        if (next === 'several')
          options.onNotice(
            'The owner of this host owns more than one team, so no teammate is admitted. Keep one team to host it here.',
          );
        options.onChange();
      } catch (error) {
        if (from !== source || wanted !== owner) return;
        const changed = held !== undefined;
        held = undefined;
        if (changed) options.onChange();
        options.onNotice(`The team could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    return reading;
  };
  return {
    service: {
      setSource(next) {
        const replacing = source !== undefined;
        source = next;
        held = undefined;
        if (replacing) options.onChange();
        void read();
        return () => {
          if (source !== next) return;
          source = undefined;
          held = undefined;
          options.onChange();
        };
      },
      changed() {
        held = undefined;
        options.onChange();
        void read();
      },
      audit: (entry) => options.audit(entry),
    },
    issuer: () => source?.issuer,
    team(wanted) {
      if (!source || source.issuer !== wanted.issuer) return undefined;
      if (wanted.subject !== owner) {
        owner = wanted.subject;
        held = undefined;
        void read();
      }
      const team = held;
      if (team === undefined || team === 'several') return 'loading';
      return {
        issuer: source.issuer,
        org: team.org,
        size: team.members.size,
        role: (subject) => team.members.get(subject)?.role,
      };
    },
    teamIncarnation(person) {
      if (!held || held === 'several' || source?.issuer !== person.issuer || held.org !== person.org) return undefined;
      return held.members.get(person.subject)?.orgIncarnation;
    },
    async memberSettings(person, org) {
      if (!source?.settings || source.issuer !== person.issuer) return undefined;
      return (await source.settings(person.subject, org)) ?? 'left';
    },
    async pairingAccount(proof, request) {
      const from = source;
      const wanted = owner;
      if (!from?.pairingAccount || wanted === undefined) return undefined;
      const person = await from.pairingAccount(proof, request);
      if (!person || from !== source || wanted !== owner || person.issuer !== from.issuer) return undefined;
      await read();
      const team = held;
      if (
        from !== source ||
        wanted !== owner ||
        !team ||
        team === 'several' ||
        team.org !== person.org ||
        !team.members.has(person.subject)
      )
        return undefined;
      return { ...person };
    },
    refresh: read,
  };
}

/**
 * The host's audit log: one JSON line per entry, appended in order and readable only by the host's own user.
 * Count the active append as pending. Reject overload synchronously rather than losing audit records.
 */
export function createAuditLog(options: {
  file: string;
  append(file: string, line: string): Promise<void>;
  now(): Date;
  onNotice(message: string): void;
}): ((entry: PoAuditEntry) => void) & { sealAndFlush(): Promise<void> } {
  const maxRecords = 1024;
  const maxBytes = 4 * 1024 * 1024;
  let pending = 0;
  let bytes = 0;
  let sealed = false;
  let failures = 0;
  let writing: Promise<void> = Promise.resolve();
  const write = (entry: PoAuditEntry) => {
    if (sealed) throw new Error('Audit log is closing.');
    if (pending >= maxRecords) throw new Error('Audit queue full. Retry after pending writes drain.');
    const line = `${JSON.stringify({ at: options.now().toISOString(), ...entry })}\n`;
    const size = new TextEncoder().encode(line).byteLength;
    if (size > maxBytes - bytes) throw new Error('Audit queue byte limit exceeded.');
    pending++;
    bytes += size;
    writing = writing
      .then(() => options.append(options.file, line))
      .catch((error: unknown) => {
        failures++;
        options.onNotice(
          `The audit log could not be written: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        pending--;
        bytes -= size;
      });
  };
  return Object.assign(write, {
    async sealAndFlush() {
      sealed = true;
      await writing;
      if (failures) throw new Error(`Audit log incomplete: ${failures} failed writes.`);
    },
  });
}

/** The caller stamps of a paired device, as the remote runtime writes them: with its person on a team host. */
export function remoteCallerStamps(
  deviceId: string,
  access?: Exclude<CallerAccess, 'refused' | undefined>,
): Record<string, string> {
  return {
    'x-po-api-caller-locality': 'remote',
    'x-po-api-caller-device-id': deviceId,
    'x-po-api-caller-step-up': 'not-required',
    ...(access === undefined
      ? {}
      : {
          'x-po-api-caller-access': access.access,
          'x-po-api-caller-federation': JSON.stringify(access.caller),
        }),
  };
}

/** Whether the person is on the team as last read. An unread team has nobody on it. */
export function isOnTeam(
  team: HostTeam | 'loading' | undefined,
  person: { issuer: string; subject: string; org: string },
): boolean {
  return (
    team !== undefined &&
    team !== 'loading' &&
    team.issuer === person.issuer &&
    team.org === person.org &&
    team.role(person.subject) !== undefined
  );
}

/** Whether a paired device's person may see a session. A personal host names nobody, so every device may. */
export function deviceReaches(
  access: CallerAccess,
  deviceId: string,
  reaches: (stamps: Record<string, string>) => boolean,
): boolean {
  if (access === undefined) return true;
  return access !== 'refused' && reaches(remoteCallerStamps(deviceId, access));
}

/** What each session's starter shared, kept on the session's own record so it survives a restart. */
export function createSessionShares(
  records: { list(): readonly OpenSessionRecord[]; add(record: OpenSessionRecord): boolean | Promise<boolean> },
  all: () => readonly OpenSessionRecord[],
): {
  get(sessionId: string): SessionShare | undefined;
  set(sessionId: string, share: SessionShare): Promise<boolean>;
} {
  return {
    get: (sessionId) => all().find((record) => record.sessionId === sessionId)?.share,
    set: async (sessionId, share) => {
      const record = records.list().find((entry) => entry.sessionId === sessionId);
      if (record === undefined) return false;
      const { share: _previous, ...rest } = record;
      // Private with nobody named is the default, so it is kept as no share at all.
      return records.add(
        share.visibility === 'private' && share.interact.length === 0 && (share.view?.length ?? 0) === 0
          ? rest
          : { ...rest, share },
      );
    },
  };
}

const AUDIT_SEGMENT_BYTES = 64 * 1024 * 1024;

/** Only called inside the host's serial audit writer. Never remove sealed segments. */
async function rotateAuditIfNeeded(file: string, nextBytes: number): Promise<void> {
  let current;
  try {
    current = await getFs().lstat(file);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return;
    throw error;
  }
  if (!current.isFile()) throw new Error('Expected a regular audit file.');
  if (current.size + nextBytes <= AUDIT_SEGMENT_BYTES) return;
  const segment = file + '.' + Date.now() + '.' + crypto.randomUUID() + '.jsonl';
  await getFs().rename(file, segment);
}
export interface TeamHostPorts {
  /** The audit log's file, in the Po home. */
  auditFile: string;
  /** Opt in only with approval to retain all sealed files locally. */
  auditRotation?: 'retain-all';
  onNotice(message: string): void;
  /** The remote runtime once it is up: it knows the claimed team and each paired device's person. */
  remote(): { team(): HostTeam | 'loading' | undefined; callerAccess(deviceId: string): CallerAccess } | undefined;
  /** The protocol host once it listens. */
  cockpit():
    | { reauthorize(): void; reaches(stamps: Readonly<Record<string, string>>, sessionId: string): boolean }
    | undefined;
  /** How often the team is read again when nothing reported a change. */
  refreshMs?: number;
}

/** Each member is a plain function, safe to hand on by itself. */
export interface TeamHost {
  readonly service: PoHostTeamService;
  readonly issuer: HostTeamState['issuer'];
  readonly team: (owner: { issuer: string; subject: string }) => HostTeam | 'loading' | undefined;
  readonly memberSettings: HostTeamState['memberSettings'];
  readonly pairingAccount: HostTeamState['pairingAccount'];
  readonly audit: (entry: AuditEntry) => void;
  readonly teamMode: () => boolean;
  readonly teamIncarnation: HostTeamState['teamIncarnation'];
  readonly teamMember: (person: { issuer: string; subject: string; org: string }) => boolean;
  /** A teammate's phone hears only about the sessions that teammate can see. */
  readonly pushReaches: (deviceId: string, sessionId: string) => boolean;
  /** Canonical recipient identity for a paired push registration, or undefined when refused/unknown. */
  readonly pushRecipient: (deviceId: string) => string | undefined;
  readonly stop: () => void;
  readonly sealAndFlushAudit: () => Promise<void>;
}

/** Everything a host needs to admit a team: the team as read, the audit log, and the checks built on them. */
export function createTeamHost(ports: TeamHostPorts): TeamHost {
  const onNotice = (message: string): void => ports.onNotice(message);
  const audit = createAuditLog({
    file: ports.auditFile,
    append: async (file, line) => {
      if (ports.auditRotation === 'retain-all')
        await rotateAuditIfNeeded(file, new TextEncoder().encode(line).byteLength);
      await getFs().appendFile(file, line, { mode: 0o600 });
    },
    now: () => new Date(),
    onNotice,
  });
  // A teammate removed from the team loses every open connection at the next read, not at their next request.
  const team = createHostTeam({ onChange: () => ports.cockpit()?.reauthorize(), onNotice, audit });
  const timer = setInterval(() => void team.refresh(), ports.refreshMs ?? 60_000);
  timer.unref();
  return {
    service: team.service,
    issuer: () => team.issuer(),
    team: (owner) => team.team(owner),
    memberSettings: (person, org) => team.memberSettings(person, org),
    pairingAccount: (proof, request) => team.pairingAccount(proof, request),
    audit: (entry) => audit(entry),
    teamMode: () => ports.remote()?.team() !== undefined,
    teamIncarnation: (person) => team.teamIncarnation(person),
    teamMember: (person) => isOnTeam(ports.remote()?.team(), person),
    pushReaches: (deviceId, sessionId) =>
      deviceReaches(
        ports.remote()?.callerAccess(deviceId),
        deviceId,
        (stamps) => ports.cockpit()?.reaches(stamps, sessionId) === true,
      ),
    pushRecipient: (deviceId) => {
      const remote = ports.remote();
      if (!remote) return undefined;
      const access = remote.callerAccess(deviceId);
      if (access === 'refused') return undefined;
      if (access === undefined || access.access === 'owner') return 'host:owner';
      return `member:${access.caller.principal.issuer}\0${access.caller.principal.subject}`;
    },
    stop: () => clearInterval(timer),
    sealAndFlushAudit: () => audit.sealAndFlush(),
  };
}
