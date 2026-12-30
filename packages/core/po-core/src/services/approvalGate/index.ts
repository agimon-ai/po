import { Check } from 'typebox/value';

import {
  PO_APPROVAL_TEXT_LIMITS,
  type PoApprovalDescription,
  type PoApprovalOperation,
  type PoApprovalPolicy,
  type PoApprovalService,
} from '../../schemas/approval';
import { PoApprovalArtifactsSchema, PoApprovalReportSchema } from '../../schemas/approvalPrompt';
import type { HostRef, ExecutionAdmission } from '../../schemas/remoteExecution';
import { sha256 } from '../runtimeIdentity';
import type { ApprovalGateInput, ApprovalGateResult } from './type';

export type { ApprovalGateInput, ApprovalGateResult } from './type';

/** Saved input above this size is refused rather than stored. */
export const APPROVAL_INPUT_LIMIT = 256 * 1024;

const {
  title: TITLE_LIMIT,
  source: SOURCE_LIMIT,
  summary: SUMMARY_LIMIT,
  details: DETAIL_LIMIT,
  label: LABEL_LIMIT,
  value: VALUE_LIMIT,
  content: CONTENT_LIMIT,
} = PO_APPROVAL_TEXT_LIMITS;

function clip(value: unknown, limit: number): string {
  const text = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/**
 * Bounded plain text, whatever the package's `describe` returned. `content` is kept verbatim, because the person
 * approves exactly that text: oversize content throws rather than being clipped.
 */
export function boundApprovalDescription(description: PoApprovalDescription, fallback: string): PoApprovalDescription {
  const details = Array.isArray(description?.details)
    ? description.details
        .slice(0, DETAIL_LIMIT)
        .map((detail) => ({ label: clip(detail?.label, LABEL_LIMIT), value: clip(detail?.value, VALUE_LIMIT) }))
        .filter((detail) => detail.label !== '' && detail.value !== '')
    : [];
  const content = description?.content;
  if (content !== undefined && typeof content !== 'string') throw new Error('its content is not text');
  if (content !== undefined && content.length > CONTENT_LIMIT)
    throw new Error(`its content is longer than ${CONTENT_LIMIT} characters`);
  const source = clip(description?.source, SOURCE_LIMIT);
  const report = description?.report;
  if (report !== undefined && (!Check(PoApprovalReportSchema, report) || !/\.html?$/iu.test(report.path)))
    throw new Error('its report is invalid');
  const artifacts = description?.artifacts;
  if (artifacts !== undefined && !Check(PoApprovalArtifactsSchema, artifacts))
    throw new Error('its artifact references are invalid');
  return {
    ...(source === '' ? {} : { source }),
    title: clip(description?.title, TITLE_LIMIT) || clip(fallback, TITLE_LIMIT),
    summary: clip(description?.summary, SUMMARY_LIMIT),
    ...(details.length === 0 ? {} : { details }),
    ...(content === undefined ? {} : { content }),
    ...(description?.evidenceRequired === true ? { evidenceRequired: true } : {}),
    ...(report === undefined ? {} : { report: { path: report.path, label: report.label } }),
    ...(artifacts === undefined ? {} : { artifacts: artifacts.map(({ path, label }) => ({ path, label })) }),
  };
}

/** A child or background run cannot elevate the session's host-set presence. */
export function isUnattended(
  input: Pick<ApprovalGateInput, 'background' | 'interaction'> & {
    readonly caller?: ApprovalGateInput['caller'] | 'fork-readonly';
  },
): boolean {
  return (
    input.caller === 'fork-readonly' ||
    input.caller === 'child' ||
    input.background === true ||
    input.interaction === 'unattended'
  );
}

/** Foreground sessions may queue approval regardless of presence; child and background calls may not. */
export function isApprovalUnavailable(
  policy: PoApprovalPolicy | undefined,
  input: Pick<ApprovalGateInput, 'caller' | 'background' | 'interaction'>,
): boolean {
  return (
    policy !== undefined && policy.requirement !== 'ask' && (input.caller === 'child' || input.background === true)
  );
}

/** Validates a declared approval policy requirement; rejects retired `soft-or-human` or unknown values fail-closed. */
export function validateApprovalPolicyRequirement(
  policy: PoApprovalPolicy | undefined,
  operationName: string,
): string | undefined {
  if (policy === undefined) return undefined;
  const requirement = (policy as { readonly requirement?: unknown }).requirement;
  if (requirement === 'human' || requirement === 'ask') return undefined;
  if (requirement === 'soft-or-human') {
    return `'${operationName}' declares retired approval policy 'soft-or-human'. Update the plugin to declare 'human' or 'ask'. Nothing ran.`;
  }
  return `'${operationName}' declares unsupported approval policy '${String(requirement)}'. Only 'human' or 'ask' is supported. Nothing ran.`;
}

function label(operation: PoApprovalOperation): string {
  return `'${operation.name}'`;
}

function refusalCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && code.length > 0 ? code : fallback;
}

/** The thrown message as a clause, so the appended ". Nothing ran." never doubles its full stop. */
function detail(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\.$/u, '');
}

/**
 * The one admission rule for direct tools and code-mode members. Resolves `{ ok: true }` only when the operation
 * may run now. A person-gated call is recorded and resolves `pending` at once; it runs later, once approved.
 * A refusal carries the message the agent sees. Never throws for a refusal.
 */
export async function gateApproval(input: ApprovalGateInput): Promise<ApprovalGateResult> {
  const { policy, operation } = input;
  if (policy === undefined) return { ok: true };
  const policyError = validateApprovalPolicyRequirement(policy, operation.name);
  if (policyError !== undefined) return { ok: false, reason: policyError, code: 'gate/invalid_policy' };
  const cancelled: ApprovalGateResult = {
    ok: false,
    code: 'gate/cancelled',
    reason: `${label(operation)} was cancelled. Nothing ran.`,
  };
  const stopped = (): boolean => input.signal?.aborted === true;
  if (stopped()) return cancelled;
  if (policy.requirement === 'ask' && isUnattended(input)) return { ok: true };
  const positional = input.argumentFormat === 'positional';
  const detach = (value: unknown): unknown => {
    const json = JSON.stringify(value ?? null);
    if (new TextEncoder().encode(json).byteLength > APPROVAL_INPUT_LIMIT)
      throw Object.assign(new Error(`its input is larger than ${APPROVAL_INPUT_LIMIT} bytes`), {
        code: 'gate/input_too_large',
      });
    return JSON.parse(json);
  };
  const argumentList = (): unknown[] => {
    const saved = detach(input.arguments);
    if (!positional) return [saved];
    if (operation.kind !== 'codemode' || !Array.isArray(saved))
      throw new Error('positional arguments must be a code-mode argument list');
    return saved;
  };
  if (policy.applies !== undefined) {
    let applies: boolean;
    try {
      applies = await policy.applies(input.input, {
        get arguments() {
          return argumentList();
        },
        delegated: input.caller === 'child' || input.background === true,
      });
    } catch (error) {
      return {
        ok: false,
        code: refusalCode(error, 'gate/invalid_policy'),
        reason: `${label(operation)} could not be checked for approval: ${detail(error)}. Nothing ran.`,
      };
    }
    if (stopped()) return cancelled;
    if (applies === false) return { ok: true };
  }
  if (isApprovalUnavailable(policy, input)) {
    return {
      ok: false,
      code: input.caller === 'child' ? 'gate/subagent_refused' : 'gate/background_refused',
      reason: `${label(operation)} needs a person's approval and cannot request it from a subagent or background script. Nothing ran. Ask the main agent to request approval in its own session.`,
    };
  }
  const service: PoApprovalService | undefined = input.service;
  if (service === undefined) {
    return policy.requirement === 'ask'
      ? { ok: true }
      : {
          ok: false,
          code: 'gate/service_unavailable',
          reason: `${label(operation)} needs a person's approval, but approvals are not available in this session. Nothing ran.`,
        };
  }
  let saved: unknown;
  let args: unknown[];
  try {
    args = argumentList();
    saved = positional ? args : args[0];
    if (policy.resolve !== undefined) {
      const resolved = await policy.resolve(args);
      if (!Array.isArray(resolved) || (!positional && resolved.length !== 1))
        throw new Error('its resolved arguments are not a valid list');
      args = detach(resolved) as unknown[];
      saved = positional ? args : args[0];
    }
  } catch (error) {
    return {
      ok: false,
      code: refusalCode(error, 'gate/invalid_policy'),
      reason: `${label(operation)} cannot wait for approval: ${detail(error)}. Nothing ran.`,
    };
  }
  let description: PoApprovalDescription;
  let correlationId: string | undefined;
  let conflictKey: string | undefined;
  try {
    if (typeof policy.correlationId === 'function') {
      const detached = JSON.parse(JSON.stringify(args)) as unknown[];
      correlationId = policy.correlationId(detached[0], detached);
    } else correlationId = policy.correlationId;
    if (typeof policy.conflictKey === 'function') {
      const detached = JSON.parse(JSON.stringify(args)) as unknown[];
      conflictKey = policy.conflictKey(detached[0], detached);
    } else {
      conflictKey = policy.conflictKey;
    }
    description = boundApprovalDescription(
      await policy.describe(policy.resolve === undefined ? input.input : args[0], {
        arguments: JSON.parse(JSON.stringify(args)) as unknown[],
      }),
      operation.name,
    );
    if (policy.ownerOnly === true) description = { ...description, ownerOnly: true };
    if (policy.verifyDevice === true) description = { ...description, verifyDevice: true };
    if (policy.waitForDecision === true) description = { ...description, waitForDecision: true };
  } catch (error) {
    return {
      ok: false,
      code: refusalCode(error, 'gate/invalid_policy'),
      reason: `${label(operation)} could not be described for approval: ${detail(error)}. Nothing ran.`,
    };
  }
  if (stopped()) return cancelled;
  try {
    const { id } = await service.submit({
      sessionId: input.sessionId,
      toolCallId: input.toolCallId,
      operation,
      requirement: policy.requirement,
      description,
      input: saved,
      ...(correlationId === undefined ? {} : { correlationId }),
      ...(conflictKey === undefined ? {} : { conflictKey }),
      ...(policy.conflictCode === undefined ? {} : { conflictCode: policy.conflictCode }),
      ...(input.argumentFormat === undefined ? {} : { argumentFormat: input.argumentFormat }),
      ...(input.environmentBinding ? { environmentBinding: input.environmentBinding } : {}),
    });
    const waiting = `${label(operation)} is waiting for the person's approval (id ${id}). Nothing ran yet.`;
    return policy.waitForDecision === true
      ? {
          ok: false,
          pending: true,
          approvalId: id,
          waitForDecision: true,
          reason: `${waiting} End this turn now. Po will resume the agent loop automatically when the person decides. Do not poll or call ${label(operation)} again.`,
        }
      : {
          ok: false,
          pending: true,
          approvalId: id,
          reason: `${waiting} Keep working; the result arrives as a message once they decide. Do not call it again.`,
        };
  } catch (error) {
    return {
      ok: false,
      code: refusalCode(error, 'gate/submit_failed'),
      reason: `${label(operation)} could not request approval: ${detail(error)}. Nothing ran.`,
    };
  }
}

/** Construct from trusted, current placement state. Only display-safe metadata, never the admission body. */
export interface ExecutionApprovalBinding {
  readonly sessionId: string;
  readonly attemptId: string;
  /** SHA-256 of the authenticated authority and exact admission, including inputs. */
  readonly actionDigest: string;
  readonly requestingPersonId: string;
  readonly callingHost: HostRef;
  readonly destinationHost: HostRef;
  readonly workspaceId: string;
  readonly kind: ExecutionAdmission['kind'];
  readonly revision: string;
  readonly capabilities: readonly string[];
  readonly durationMs: number;
  readonly dataExposure: string;
  readonly crossPerson: boolean;
}

function executionGrant(b: ExecutionApprovalBinding) {
  const host = ({ networkId, hostId }: HostRef) => ({ networkId, hostId });
  const {
    sessionId,
    attemptId,
    actionDigest,
    requestingPersonId,
    workspaceId,
    kind,
    revision,
    durationMs,
    dataExposure,
    crossPerson,
  } = b;
  const callingHost = host(b.callingHost);
  const destinationHost = host(b.destinationHost);
  if (!Array.isArray(b.capabilities)) throw new Error('Missing execution capabilities');
  const capabilities = [...b.capabilities];
  if (
    ![
      sessionId,
      attemptId,
      requestingPersonId,
      callingHost.networkId,
      callingHost.hostId,
      destinationHost.networkId,
      destinationHost.hostId,
      workspaceId,
      revision,
      dataExposure,
      ...capabilities,
    ].every((v) => typeof v === 'string' && v.trim()) ||
    typeof actionDigest !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(actionDigest) ||
    !['session', 'child', 'workflow'].includes(kind) ||
    !Number.isSafeInteger(durationMs) ||
    durationMs <= 0 ||
    typeof crossPerson !== 'boolean'
  )
    throw new Error('Incomplete execution approval');
  const content = JSON.stringify(
    {
      sessionId,
      attemptId,
      actionDigest,
      requestingPersonId,
      callingHost,
      destinationHost,
      workspaceId,
      kind,
      revision,
      capabilities,
      durationMs,
      dataExposure,
      crossPerson,
    },
    null,
    2,
  );
  const key = {
    sessionId,
    owner: '@agimon-ai/po-network',
    operationName: 'placement.admit',
    pin: 'po-execution-v1:' + sha256(content),
  };
  return { key, content };
}

/** Queue an owner decision. Retain the returned approval ID alongside the attempt across disconnects. */
export async function requestExecutionApproval(
  service: PoApprovalService | undefined,
  binding: ExecutionApprovalBinding,
): Promise<ApprovalGateResult> {
  const { key, content } = executionGrant(binding);
  return gateApproval({
    service,
    sessionId: key.sessionId,
    toolCallId: binding.attemptId,
    operation: { kind: 'grant', name: key.operationName },
    input: key,
    arguments: key,
    policy: {
      requirement: 'human',
      ownerOnly: true,
      describe: () => ({
        title: 'Approve remote execution?',
        summary: binding.crossPerson
          ? 'Review a cross-person execution request.'
          : 'Review a remote execution request.',
        content,
      }),
    },
  });
}

/** Non-consuming. A positive check is not permission to launch. */
export async function checkExecutionApproval(
  service: PoApprovalService | undefined,
  binding: ExecutionApprovalBinding,
  approvalId: string,
): Promise<boolean> {
  if (!approvalId?.trim() || !service?.checkHookGrants) return false;
  const [approved] = await service.checkHookGrants([{ ...executionGrant(binding).key, approvalId }], {
    requireInteractiveOwner: true,
  });
  return approved === true;
}

/** Spend once at admission. The destination must also fence live authorization, consent and compatibility at commit. */
export async function commitExecutionApproval(
  service: PoApprovalService | undefined,
  binding: ExecutionApprovalBinding,
  approvalId: string,
): Promise<boolean> {
  if (!approvalId?.trim() || !service?.commitHookGrants) return false;
  return service.commitHookGrants([{ ...executionGrant(binding).key, approvalId }], { requireInteractiveOwner: true });
}
