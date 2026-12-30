import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import {
  parsePoSessionWorkflowStep,
  parseStoredAssistant,
  type PoAppliedProfileIdentity,
  type PoSessionMemberStatus,
} from '@agimon-ai/po-core/hubChannel';
import { parsePoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { normalizeSessionGroupName } from '@agimon-ai/po-core/sessionProtocol';
import type { Path } from 'effect';

import { parseSessionShare } from '../sessionAccess';

type IsAbsolute = Path.Path['isAbsolute'];

/** The id becomes a journal filename, so it is constrained exactly as SQLite storage constrains it. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function parseRecord(value: unknown, isAbsolute: IsAbsolute): OpenSessionRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { sessionId, workspaceId, cwd, name, createdAt } = value;
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return undefined;
  if (typeof workspaceId !== 'string' || workspaceId === '') return undefined;
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return undefined;
  if (typeof name !== 'string' || typeof createdAt !== 'string') return undefined;
  const parentSessionId = optionalText(value.parentSessionId);
  const sessionProvenance = optionalText(value.sessionProvenance);
  const workflowStep = parsePoSessionWorkflowStep(value.workflowStep);
  const summary = optionalText(value.summary);
  const memberStatus = parseMemberStatus(value.memberStatus);
  const bot = parseStoredAssistant(value.bot);
  const botRevision =
    typeof value.botRevision === 'number' && Number.isInteger(value.botRevision) && value.botRevision >= 0
      ? value.botRevision
      : 0;
  const coordinator = parseCoordinator(value.coordinator);
  const appliedProfile = parseAppliedProfile(value.appliedProfile, isAbsolute);
  // Unattributed reads as the local owner, so a damaged starter drops the session rather than promote it.
  const startedBy = parsePoSessionStarter(value.startedBy);
  if (value.startedBy !== undefined && startedBy === undefined) return undefined;
  // A damaged share reads as none, which is private.
  const share = parseSessionShare(value.share);
  if (value.interaction !== undefined && value.interaction !== 'interactive' && value.interaction !== 'unattended')
    return undefined;
  if (value.requireCodeMode !== undefined && typeof value.requireCodeMode !== 'boolean') return undefined;
  const repoRoot = optionalText(value.repoRoot);
  const groupingRoot = optionalText(value.groupingRoot);
  if (value.repoRoot !== undefined && (!repoRoot || !isAbsolute(repoRoot))) return undefined;
  if (value.groupingRoot !== undefined && (!groupingRoot || !isAbsolute(groupingRoot))) return undefined;
  return {
    sessionId,
    workspaceId,
    cwd,
    ...(repoRoot === undefined ? {} : { repoRoot }),
    ...(groupingRoot === undefined ? {} : { groupingRoot }),
    name,
    createdAt,
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(sessionProvenance === undefined ? {} : { sessionProvenance }),
    ...(workflowStep === undefined ? {} : { workflowStep }),
    ...(value.requireCodeMode ? { requireCodeMode: true } : {}),
    ...(value.interaction === undefined ? {} : { interaction: value.interaction }),
    ...(startedBy === undefined ? {} : { startedBy }),
    ...(share === undefined ? {} : { share }),
    ...(Array.isArray(value.groups)
      ? {
          groups: [
            ...new Set(
              value.groups
                .filter((group): group is string => typeof group === 'string')
                .map(normalizeSessionGroupName)
                .filter((group) => group !== ''),
            ),
          ],
        }
      : {}),
    ...(bot === undefined ? (botRevision > 0 ? { botRevision } : {}) : { bot, botRevision }),
    ...(bot !== undefined && value.botRevision === botRevision && value.idleAssistantRevision === botRevision
      ? { idleAssistantRevision: botRevision }
      : {}),
    ...(summary === undefined ? {} : { summary }),
    ...(memberStatus === undefined ? {} : { memberStatus }),
    ...(coordinator === undefined ? {} : { coordinator }),
    ...(appliedProfile === undefined ? {} : { appliedProfile }),
  };
}

/** A malformed member status is dropped, not the whole record. */
function parseMemberStatus(value: unknown): PoSessionMemberStatus | undefined {
  if (!isRecord(value)) return undefined;
  const expiresAt = optionalText(value.expiresAt);
  if (expiresAt === undefined || !Number.isFinite(Date.parse(expiresAt))) return undefined;
  if (value.text !== undefined && optionalText(value.text) === undefined) return undefined;
  if (value.busy !== undefined && value.busy !== true) return undefined;
  const text = optionalText(value.text);
  const busy = value.busy === true ? (true as const) : undefined;
  if (text === undefined && busy === undefined) return undefined;
  return {
    ...(text === undefined ? {} : { text }),
    ...(busy === undefined ? {} : { busy }),
    expiresAt,
  };
}

/** A malformed applied profile binding is dropped, not the whole record; missing binding reads as unattributed. */
function parseAppliedProfile(value: unknown, isAbsolute: IsAbsolute): PoAppliedProfileIdentity | undefined {
  if (!isRecord(value)) return undefined;
  const name = optionalText(value.name);
  const sourceId = optionalText(value.sourceId);
  const origin = value.origin;
  if (
    name === undefined ||
    sourceId === undefined ||
    (origin !== 'personal' && origin !== 'repository' && origin !== 'plugin')
  )
    return undefined;
  const sourceRoot = optionalText(value.sourceRoot);
  if (origin === 'repository' && (sourceRoot === undefined || !isAbsolute(sourceRoot))) return undefined;
  if (value.sourceRoot !== undefined && (sourceRoot === undefined || !isAbsolute(sourceRoot))) return undefined;
  const bindingKey =
    value.bindingKey === null
      ? null
      : typeof value.bindingKey === 'string' && value.bindingKey.trim() !== ''
        ? value.bindingKey
        : undefined;
  const catalogDigest =
    origin === 'personal' && typeof value.catalogDigest === 'string' && /^[a-f0-9]{64}$/u.test(value.catalogDigest)
      ? value.catalogDigest
      : undefined;
  return {
    name,
    origin,
    sourceId,
    ...(sourceRoot === undefined ? {} : { sourceRoot }),
    ...(bindingKey === undefined ? {} : { bindingKey }),
    ...(catalogDigest === undefined ? {} : { catalogDigest }),
  };
}

/** A malformed persona is dropped, not the whole record: the session itself still restores. */
function parseCoordinator(value: unknown): OpenSessionRecord['coordinator'] {
  if (!isRecord(value)) return undefined;
  const profile = optionalText(value.profile);
  const name = optionalText(value.name);
  const model = optionalText(value.model);
  if (profile === undefined || name === undefined) return undefined;
  return { profile, name, ...(model === undefined ? {} : { model }) };
}

export function assertOpenSessionRecord(isAbsolute: IsAbsolute, record: OpenSessionRecord): void {
  if (!SESSION_ID_PATTERN.test(record.sessionId)) throw new Error(`Invalid session id '${record.sessionId}'.`);
  if (record.requireCodeMode !== undefined && typeof record.requireCodeMode !== 'boolean')
    throw new Error('Invalid workflow code-mode requirement.');
  if (record.interaction !== undefined && record.interaction !== 'interactive' && record.interaction !== 'unattended')
    throw new Error('Invalid session interaction.');
  if (record.startedBy !== undefined && parsePoSessionStarter(record.startedBy) === undefined)
    throw new Error('Invalid session starter.');
  if (record.share !== undefined && parseSessionShare(record.share) === undefined)
    throw new Error('Invalid session share.');
  for (const directory of [record.cwd, record.repoRoot, record.groupingRoot]) {
    if (directory !== undefined && !isAbsolute(directory)) throw new Error('Session directories must be absolute.');
  }
}
