import {
  APPROVAL_INPUT_LIMIT,
  PO_APPROVAL_TEXT_LIMITS,
  type PoApprovalDescription,
  type PoApprovalPolicy,
} from '@agimon-ai/po-core/approval';
import type {
  SessionAdminDomainsRequest,
  SessionAdminDomainsResolved,
  SessionAdminHostService,
  SessionAdminRequest,
  SessionAdminResolved,
} from '@agimon-ai/po-core/help';

const APPROVAL_SOURCE = 'Session admin';
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const REQUEST_KEYS: readonly string[] = Object.freeze(['name', 'workspaceId', 'profile', 'assistant', 'prompt']);
const REVIEWED_KEYS: readonly string[] = Object.freeze([
  'name',
  'workspaceId',
  'workspaceName',
  'profile',
  'assistant',
  'prompt',
  'fingerprint',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new Error(`${label} includes unsupported field '${key}'.`);
  }
}

/** Ensures a single-line detail field can be displayed verbatim without clipping or whitespace changes. */
function parseReviewableField(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`${field} must be a non-empty string.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new Error(`${field} must not be empty.`);
  if (hasControlChar(trimmed)) throw new Error(`${field} contains control characters and cannot be reviewed in full.`);
  if (trimmed.replace(/\s+/gu, ' ') !== trimmed)
    throw new Error(`${field} contains irregular whitespace and cannot be reviewed in full.`);
  if (trimmed.length > PO_APPROVAL_TEXT_LIMITS.value)
    throw new Error(`${field} exceeds ${PO_APPROVAL_TEXT_LIMITS.value} characters and cannot be reviewed in full.`);
  return trimmed;
}

/** Validates an optional verbatim initial prompt without truncating or rewriting whitespace. */
function parsePrompt(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error('Initial prompt must be a string.');
  if (value.trim().length === 0) throw new Error('Initial prompt must not be empty. Omit prompt to send no message.');
  if (value.length > PO_APPROVAL_TEXT_LIMITS.content)
    throw new Error(
      `Initial prompt exceeds ${PO_APPROVAL_TEXT_LIMITS.content} characters and cannot be reviewed in full.`,
    );
  return value;
}

function parseRequest(args: readonly unknown[]): SessionAdminRequest & { readonly assistant: boolean } {
  if (args.length !== 1) throw new Error('sessionAdmin.create expects a single request object.');
  const raw = args[0];
  if (!isPlainRecord(raw)) throw new Error('sessionAdmin.create expects a request object.');
  rejectUnknownKeys(raw, REQUEST_KEYS, 'Session creation request');

  const name = parseReviewableField(raw.name, 'Session name');
  const workspaceId = raw.workspaceId === undefined ? undefined : parseReviewableField(raw.workspaceId, 'Workspace ID');
  const profile = raw.profile === undefined ? undefined : parseReviewableField(raw.profile, 'Profile');
  if (raw.assistant !== undefined && typeof raw.assistant !== 'boolean')
    throw new Error('assistant must be a boolean.');
  const assistant = raw.assistant ?? false;
  const prompt = parsePrompt(raw.prompt);

  return {
    name,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(profile === undefined ? {} : { profile }),
    assistant,
    ...(prompt === undefined ? {} : { prompt }),
  };
}

/** Validates a resolved session creation snapshot saved for human approval and replayed once approved. */
export function parseReviewed(value: unknown): SessionAdminResolved {
  if (!isPlainRecord(value)) throw new Error('Reviewed session creation request must be an object.');
  rejectUnknownKeys(value, REVIEWED_KEYS, 'Reviewed session creation request');

  const name = parseReviewableField(value.name, 'Session name');
  const workspaceId = parseReviewableField(value.workspaceId, 'Workspace ID');
  const workspaceName = parseReviewableField(value.workspaceName, 'Workspace name');
  const profile = value.profile === undefined ? undefined : parseReviewableField(value.profile, 'Profile');
  if (typeof value.assistant !== 'boolean') throw new Error('Reviewed trusted status must be a boolean.');
  const prompt = parsePrompt(value.prompt);
  if (typeof value.fingerprint !== 'string' || value.fingerprint.trim().length === 0)
    throw new Error('Reviewed session creation request is missing a valid fingerprint.');

  return {
    name,
    workspaceId,
    workspaceName,
    ...(profile === undefined ? {} : { profile }),
    assistant: value.assistant,
    ...(prompt === undefined ? {} : { prompt }),
    fingerprint: value.fingerprint,
  };
}

function assertResolvedMatchesRequest(
  request: SessionAdminRequest & { readonly assistant: boolean },
  reviewed: SessionAdminResolved,
): void {
  if (reviewed.name !== request.name) throw new Error('Resolved session name did not match the requested name.');
  if (request.workspaceId !== undefined && reviewed.workspaceId !== request.workspaceId)
    throw new Error('Resolved workspace did not match the requested workspace.');
  if (request.profile !== undefined && reviewed.profile !== request.profile)
    throw new Error('Resolved profile did not match the requested profile.');
  if (reviewed.assistant !== request.assistant)
    throw new Error('Resolved trusted assistant status did not match the request.');
  if (reviewed.prompt !== request.prompt) throw new Error('Resolved initial prompt did not match the request.');
}

function assertWithinStorageLimit(reviewed: SessionAdminResolved): void {
  const bytes = new TextEncoder().encode(JSON.stringify([reviewed])).byteLength;
  if (bytes > APPROVAL_INPUT_LIMIT) throw new Error('Session creation request is too large to save for human review.');
}

function describeReviewed(reviewed: SessionAdminResolved): PoApprovalDescription {
  const summary = reviewed.assistant
    ? 'Creates a new independent session as a trusted assistant. A trusted assistant can act autonomously on this host without asking before each turn. Only the host owner can approve this request.'
    : 'Creates a new independent ordinary session in the reviewed workspace. It will not be designated as a trusted assistant.';
  return {
    source: APPROVAL_SOURCE,
    title: reviewed.assistant ? 'Create trusted assistant session' : 'Create session',
    summary,
    details: [
      { label: 'Session name', value: reviewed.name },
      { label: 'Destination', value: reviewed.workspaceName },
      { label: 'Workspace ID', value: reviewed.workspaceId },
      { label: 'Profile', value: reviewed.profile ?? 'Workspace default' },
      {
        label: 'Trusted status',
        value: reviewed.assistant ? 'Trusted assistant (autonomous)' : 'Ordinary session',
      },
      {
        label: 'Initial prompt',
        value: reviewed.prompt === undefined ? 'No initial prompt.' : 'Included below',
      },
    ],
    ...(reviewed.prompt === undefined ? {} : { content: reviewed.prompt }),
  };
}

/**
 * Durable human approval policy for `sessionAdmin.create`.
 * Resolves exact defaults before queueing and enforces host-owner approval so trusted assistant
 * designation always requires verified owner approval.
 */
export function sessionAdminApproval(host: SessionAdminHostService, assertActive: () => void): PoApprovalPolicy {
  return {
    requirement: 'human',
    ownerOnly: true,
    verifyDevice: true,
    resolve: async (args) => {
      assertActive();
      const request = parseRequest(args);
      const resolved = await host.resolve(request);
      assertActive();
      const reviewed = parseReviewed(resolved);
      assertResolvedMatchesRequest(request, reviewed);
      assertWithinStorageLimit(reviewed);
      return [reviewed];
    },
    describe: (input, context) => {
      assertActive();
      if (context?.arguments !== undefined && context.arguments.length !== 1)
        throw new Error('Reviewed session creation arguments must contain one entry.');
      const candidate = context?.arguments !== undefined ? context.arguments[0] : input;
      return describeReviewed(parseReviewed(candidate));
    },
  };
}

const DOMAIN_KEYS: readonly string[] = Object.freeze(['sessionId', 'domains']);
const REVIEWED_DOMAIN_KEYS: readonly string[] = Object.freeze([
  ...DOMAIN_KEYS,
  'sessionName',
  'workspaceId',
  'workspaceName',
  'currentDomains',
]);

const listDomains = (names: readonly string[]): string => names.join(', ') || 'None';

/** Names are shown on one card line, so a list that would be cut is refused instead. */
function parseDomains(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new Error(field + ' must be a list of domain names.');
  const names = value.map((name) => parseReviewableField(name, field));
  if (new Set(names).size !== names.length) throw new Error(field + ' must not repeat a name.');
  if (names.length > 0) parseReviewableField(listDomains(names), field);
  return names;
}

function parseDomainsRequest(args: readonly unknown[]): SessionAdminDomainsRequest {
  const [raw] = args;
  if (args.length !== 1 || !isPlainRecord(raw))
    throw new Error('sessionAdmin.setDomains expects one { sessionId, domains } object.');
  rejectUnknownKeys(raw, DOMAIN_KEYS, 'Domain change request');
  return {
    sessionId: parseReviewableField(raw.sessionId, 'Session ID'),
    domains: parseDomains(raw.domains, 'Domains'),
  };
}

/** Validates the domain change saved for human approval and replayed once approved. */
export function parseReviewedDomains(value: unknown): SessionAdminDomainsResolved {
  if (!isPlainRecord(value)) throw new Error('Reviewed domain change must be an object.');
  rejectUnknownKeys(value, REVIEWED_DOMAIN_KEYS, 'Reviewed domain change');
  return {
    sessionId: parseReviewableField(value.sessionId, 'Session ID'),
    sessionName: parseReviewableField(value.sessionName, 'Session name'),
    workspaceId: parseReviewableField(value.workspaceId, 'Workspace ID'),
    workspaceName: parseReviewableField(value.workspaceName, 'Workspace name'),
    currentDomains: parseDomains(value.currentDomains, 'Current domains'),
    domains: parseDomains(value.domains, 'Domains'),
  };
}

/** Durable host-owner approval for sessionAdmin.setDomains, showing the selection before and after. */
export function sessionDomainsApproval(host: SessionAdminHostService, assertActive: () => void): PoApprovalPolicy {
  return {
    requirement: 'human',
    ownerOnly: true,
    verifyDevice: true,
    resolve: async (args) => {
      assertActive();
      const resolved = await host.resolveDomains(parseDomainsRequest(args));
      assertActive();
      return [parseReviewedDomains(resolved)];
    },
    describe: (input, context) => {
      assertActive();
      const reviewed = parseReviewedDomains(context?.arguments === undefined ? input : context.arguments[0]);
      return {
        source: APPROVAL_SOURCE,
        title: "Change another session's domains",
        summary:
          'Replaces the domains selected in this open session, which changes the skills, tools and MCP servers it loads. Other sessions and domains.yaml do not change.',
        details: [
          { label: 'Session', value: reviewed.sessionName },
          { label: 'Session ID', value: reviewed.sessionId },
          { label: 'Workspace', value: reviewed.workspaceName },
          { label: 'Domains now', value: listDomains(reviewed.currentDomains) },
          { label: 'Domains after', value: listDomains(reviewed.domains) },
        ],
      };
    },
  };
}
