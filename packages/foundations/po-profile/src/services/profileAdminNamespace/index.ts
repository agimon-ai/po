import { parseProfileObjectives, parseProfileRoutines } from '@agimon-ai/po-config/profiles';
import {
  PO_APPROVAL_TEXT_LIMITS,
  type PoApprovalDescription,
  type PoApprovalPolicy,
} from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { Check } from 'typebox/value';

import { ProfileAdminError } from '../../dataTypes/profileAdminErrors';
import {
  CreateProfileSchema,
  EditDefaultSchema,
  EditProfileBatchSchema,
  MemoryWriteSchema,
  ScriptPromoteSchema,
} from '../../schemas/apiContracts';
import type { ManagementProfileDetail, ManagementScriptSource } from '../../types/profileManagement';
import { unwrap } from '../profileAdmin';
import type { ProfileAdmin, ProfileAdminCall, ProfileAdminClient } from '../profileAdmin/type';
import { validateProfileAvatar } from '../profileCreation';
import {
  ROUTINE_APPROVAL,
  editManagementBatchResponse,
  listManagementCatalog,
  managementProfileResponse,
  managementStatusResponse,
} from '../profileManagement';
import type { ProfileAdminNamespaceOptions, ProfileDeleteReview } from './type';

const MARKER = 'profileReview';
const NOTHING_RAN = 'Nothing ran.';

const OBJECTIVE_TYPE = `type ProfileObjective = {
  readonly id: string;
  readonly measure: string;
  readonly unit: string;
  readonly target: number;
  readonly doneCondition: string;
  readonly requiredEvidence: string;
} & (
  | { readonly deadline: string; readonly window?: never }
  | {
      readonly deadline?: never;
      readonly window: { readonly period: 'daily' | 'weekly' | 'monthly'; readonly timeZone: string };
    }
);`;

// po-assistant-terminology: ignore - Profile management returns the legacy assistant flag wire key.
const SESSION_TYPE = `interface ManagementProfileSession {
  readonly sessionId: string;
  readonly workspaceId?: string;
  // po-assistant-terminology: ignore - existing profile session wire field
  readonly bot: boolean;
  readonly nextCheckInAt?: number;
  readonly nextEventAt?: number;
}`;

const DECLARATIONS = `type ProfileRoutine = {
  id: string;
  objective: string;
  checks: string[];
  kpis?: { id: string; action: string; target: number; window: 'daily'; timezone: string; objectiveRef?: {ownerType:'position'|'organization'|'workspace';ownerId:string;objectiveId:string};metricRef?:{sourceId:string;metricId:string} }[];
};

${OBJECTIVE_TYPE}
type ProfileSection = 'identity' | 'persona' | 'playbook' | 'settings';
type ProfileReadOnlyReason = 'repository' | 'plugin' | 'unsupported' | 'role';
type ProfileOriginLabel = 'personal' | 'repository' | 'plugin';
type ProfileKindLabel = 'discovered' | 'explicit' | 'contributed';
type PersonaTextLabel = 'profile.md' | 'SOUL.md' | 'AGENTS.md' | 'Plugin persona';
type ProfileTenantScope = 'org' | 'member';

interface ManagementIdentity {
  readonly name?: string;
  readonly icon?: string;
  readonly role?: string;
  readonly contact?: string;
}

interface ManagementProfileSummary {
  readonly name: string;
  readonly identity?: ManagementIdentity;
  readonly origin: ProfileOriginLabel;
  readonly sourceId: string;
  readonly kind: ProfileKindLabel;
  readonly isDefault: boolean;
  readonly editableSections: readonly ProfileSection[];
  readonly readOnlyReason?: ProfileReadOnlyReason;
  readonly scope?: ProfileTenantScope;
}

interface ManagementDefault {
  readonly name: string;
  readonly from: ProfileOriginLabel;
  readonly available: boolean;
  readonly scope?: ProfileTenantScope;
}

interface ManagementCatalog {
  readonly capabilities?: { readonly memory: false; readonly scripts: false; readonly orgEditable: boolean };

  readonly profiles: readonly ManagementProfileSummary[];
  readonly default: ManagementDefault | null;
  readonly defaultRevision?: string;
  readonly readiness: 'ready' | 'unavailable';
}

interface ManagementVoice {
  readonly voice?: string;
  readonly rate?: number;
}

interface ManagementWake {
  readonly periodMs: number;
  readonly period: string;
  readonly minPeriodMs?: number;
  readonly minPeriod?: string;
  readonly maxPeriodMs?: number;
  readonly maxPeriod?: string;
  readonly prompt?: string;
}

interface ManagementPersonaText {
  readonly file: PersonaTextLabel;
  readonly text: string;
  readonly truncated: boolean;
}

type ManagementRevisions = Partial<Record<ProfileSection, string>>;

interface ManagementProfileDetail extends Omit<ManagementProfileSummary, 'identity'> {
  readonly identity?: Omit<ManagementIdentity, 'icon'>;
  readonly voice?: ManagementVoice;
  readonly timezone?: string;
  readonly preset?: string;
  readonly domains?: readonly string[];
  readonly wake?: ManagementWake;
  readonly routines?: readonly ProfileRoutine[];
  readonly objectives?: readonly ProfileObjective[];
  readonly envKeys: readonly string[];
  readonly persona: readonly ManagementPersonaText[];
  readonly revisions: ManagementRevisions;
}

type ManagementMemoryOrigin = 'manual' | 'extracted';

interface ManagementMemoryHit {
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  readonly revision: number;
  readonly origin: ManagementMemoryOrigin;
  readonly updatedAt: number;
}

interface ManagementMemoryEntry {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly revision: number;
  readonly origin: ManagementMemoryOrigin;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface ManagementMemoryPage {
  readonly entries: readonly ManagementMemoryHit[];
  readonly nextCursor?: string;
}

${SESSION_TYPE}

interface ManagementProfileStatus {
  readonly sessions: readonly ManagementProfileSession[];
}

/** Reads are open to the main assistant; every write asks the person (host owner only). */
declare const profileAdmin: {
  /** Profiles in this workspace, including repository discoveries. Repository settings allow routines only. */
  list(): Promise<ManagementCatalog>;
  /** One profile: identity, settings, persona texts, editable sections and their \`revisions\`. */
  read(name: string): Promise<ManagementProfileDetail>;
  /** Whether open sessions use it and its next check-in. */
  status(name: string): Promise<ManagementProfileStatus>;
  /** A new personal profile. Never replaces one that exists. */
  create(input: { alias: string; displayName: string; preset: string; note?: string; playbook?: string; wake?: { period?: string; minPeriod?: string; maxPeriod?: string; prompt?: string } }): Promise<{ name: string }>;
  /** Several sections at once, all or none. Use the revision from read(name). Replace settings.routines separately with [{id,objective,checks:string[],kpis?:{id,action,target:1..24,window:daily,timezone,objectiveRef?,metricRef?} (task_credits uses a unique metricId per KPI and counts verified executions only)[]}] or null to remove. Replace settings.objectives separately with a list of { id, measure, unit, target, doneCondition, requiredEvidence, deadline (ISO with offset) or window: { period: 'daily' | 'weekly' | 'monthly', timeZone } }, or null to remove. */
  edit(name: string, edits: { section: 'identity' | 'persona' | 'playbook' | 'settings'; revision: string; values: Record<string, unknown> }[]): Promise<{ revisions: Record<string, string> }>;
  /** Delete one personal profile and its memory. Past chats are kept. */
  delete(name: string): Promise<void>;
  /** Make a profile the default, or pass null for none. */
  setDefault(profile: string | null): Promise<{ revision: string }>;
  listMemory(name: string, options?: { query?: string; cursor?: string }): Promise<ManagementMemoryPage>;
  readMemory(name: string, id: string): Promise<ManagementMemoryEntry>;
  /** Omit id to add a note. To change one, pass its id and the revision you read as expectedRevision. */
  writeMemory(name: string, note: { title: string; body: string; id?: string; expectedRevision?: number }): Promise<ManagementMemoryEntry>;
  forgetMemory(name: string, id: string, revision: number): Promise<void>;
  /** The raw playbook of a plugin-supplied profile, without what its plugin adds, and its revision. */
  readPlaybook(name: string): Promise<{ text: string; revision: string }>;
  /** Saved by the plugin that supplies the profile. Pass the revision from readPlaybook. */
  writePlaybook(name: string, input: { text: string; expectedRevision: string }): Promise<{ revision: string }>;
  /** Lists permanent scripts and pending scripts, including ones from closed sessions. */
  listScripts(name: string): Promise<{ permanent: { name: string; revision: string }[]; pending: { name: string; session: string; revision: string }[] }>;
  /** Reads full source without running it. Omit session to read the permanent version. */
  readScript(name: string, script: string, session?: string): Promise<{ name: string; session?: string; revision: string; code: string }>;
  /** Review both versions if this replaces a permanent script. */
  promoteScript(name: string, script: string, session: string): Promise<{ name: string; revision: string; pendingRemoved: boolean }>;
  discardScript(name: string, script: string, session: string): Promise<void>;
  removeScript(name: string, script: string): Promise<void>;
};`;

type Obj = Record<string, unknown>;
type Detail = { label: string; value: string };
type ScriptAction = 'promote' | 'discard' | 'remove';
type ScriptReview = { source: ManagementScriptSource; permanent?: ManagementScriptSource };
const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

function fit(text: string, what: string, limit: number = PO_APPROVAL_TEXT_LIMITS.value): string {
  if (text.length > limit) throw new Error(`${what} is too long to show in full. ${NOTHING_RAN}`);
  return text;
}

const title = (text: string) => fit(text, 'The title', PO_APPROVAL_TEXT_LIMITS.title);

function profileName(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 128) throw new Error('Provide the profile name.');
  return value;
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value || value.length > 256) throw new Error(`Provide the ${what}.`);
  return value;
}

/** The exact texts being written, each under its label, so the person reads all of it. */
function content(parts: readonly (readonly [string, string | undefined])[]): string | undefined {
  const shown = parts.filter((part): part is readonly [string, string] => part[1] !== undefined);
  if (!shown.length) return undefined;
  return fit(
    shown.map(([label, body]) => `${label}\n\n${body}`).join('\n\n'),
    'The text',
    PO_APPROVAL_TEXT_LIMITS.content,
  );
}

function rejectReserved(args: readonly unknown[]): void {
  if (args.some((arg) => isObj(arg) && MARKER in arg)) throw new Error(`${MARKER} is reserved. ${NOTHING_RAN}`);
}

/**
 * Main assistant administration of this host's profiles. Reads run for the main assistant; every write asks the host
 * owner, and runs through the host's one profile queue with the revisions the person reviewed.
 */
export function createProfileAdminNamespace(options: ProfileAdminNamespaceOptions): PoCodemodeNamespace {
  const t = options.translate ?? ((_key, fallback, vars) => formatMessage(fallback, vars));
  const { agent } = options;
  const admin = (): ProfileAdmin => {
    const bound = options.admin();
    if (!bound) throw new Error(`Profile administration is not available on this host. ${NOTHING_RAN}`);
    return bound;
  };
  // Reads for the review run now, outside any run, so they carry no caller's cancellation.
  const review = (): ProfileAdminClient => admin().host;
  const now: ProfileAdminCall = { signal: new AbortController().signal };

  async function repositoryInput(name: string, at: ProfileAdminCall) {
    const input = await options.workspaceInput?.(at.signal);
    return input?.managed.profiles.some(({ profile, origin }) => profile.name === name && origin.layer === 'repository')
      ? input
      : undefined;
  }

  async function readProfile(name: string, at: ProfileAdminCall): Promise<ManagementProfileDetail> {
    const input = await repositoryInput(name, at);
    if (!input) return review().read(name, at);
    return unwrap(await managementProfileResponse(input, new URLSearchParams({ name })));
  }

  const policy = (
    resolve: (args: readonly unknown[]) => Promise<readonly unknown[]> | readonly unknown[],
    describe: (args: readonly unknown[]) => Promise<Omit<PoApprovalDescription, 'source'>>,
  ): PoApprovalPolicy => ({
    requirement: 'human',
    ownerOnly: true,
    resolve: async (args) => {
      agent.assertActive();
      rejectReserved(args);
      return resolve(args);
    },
    describe: async (_input, context) => ({
      source: t('profile.approval.source', 'Profiles'),
      ...(await describe(context?.arguments ?? [])),
    }),
  });

  function scriptPolicy(action: ScriptAction): PoApprovalPolicy {
    return policy(
      async (args) => {
        const profile = profileName(args[0]);
        const script = text(args[1], 'script name');
        if (args.length !== (action === 'remove' ? 2 : 3))
          throw new Error(
            `Give a profile and script name${action === 'remove' ? '' : ' and saving session'}. ${NOTHING_RAN}`,
          );
        const session = action === 'remove' ? undefined : text(args[2], 'saving session');
        const client = review();
        const source = await client.readScript(profile, script, session, now);
        const permanent =
          action === 'promote'
            ? await client.readScript(profile, script, undefined, now).catch((error: unknown) => {
                if (error instanceof ProfileAdminError && error.status === 404) return undefined;
                throw error;
              })
            : undefined;
        return [profile, { [MARKER]: { source, permanent } satisfies ScriptReview }];
      },
      async ([profile, marker]) => {
        const { source, permanent } = (marker as Record<typeof MARKER, ScriptReview>)[MARKER];
        const label =
          action === 'promote'
            ? permanent
              ? t('profile.approval.replaceScript', 'Replace permanent script')
              : t('profile.approval.promoteScript', 'Promote script')
            : action === 'discard'
              ? t('profile.approval.discardScript', 'Discard pending script')
              : t('profile.approval.removeScript', 'Remove permanent script');
        return {
          title: title(`${label}: ${source.name}`),
          summary:
            action === 'promote'
              ? t(
                  'profile.approval.promoteScriptSummary',
                  'Publish this exact source so sessions on the profile can import it. A newer version will not be overwritten.',
                )
              : t(
                  'profile.approval.removeScriptSummary',
                  'Delete the exact version shown below. A newer version will not be removed.',
                ),
          details: [
            { label: t('profile.approval.profile', 'Profile'), value: fit(profile as string, 'The profile') },
            ...(source.session
              ? [{ label: t('profile.approval.scriptSession', 'Saving session'), value: source.session }]
              : []),
            { label: t('profile.approval.scriptRevision', 'Reviewed revision'), value: source.revision },
            ...(action === 'promote'
              ? [
                  {
                    label: t('profile.approval.permanentScriptRevision', 'Permanent revision'),
                    value: permanent?.revision ?? t('profile.approval.none', 'None'),
                  },
                ]
              : []),
          ],
          content: permanent
            ? content([
                [t('profile.approval.currentScript', 'Current permanent source'), permanent.code],
                [t('profile.approval.pendingScript', 'Pending source'), source.code],
              ])
            : fit(source.code, 'The script', PO_APPROVAL_TEXT_LIMITS.content),
        };
      },
    );
  }

  function reviewedScript(marker: unknown): ScriptReview {
    const pinned = isObj(marker) ? marker[MARKER] : undefined;
    if (!isObj(pinned) || !isObj(pinned.source) || typeof pinned.source.code !== 'string')
      throw new Error(`Its script review details are missing. ${NOTHING_RAN}`);
    return pinned as unknown as ScriptReview;
  }
  const approval: Record<string, PoApprovalPolicy> = {
    create: policy(
      (args) => {
        // Never the page's coordinator refresh: an agent's create only ever adds a profile.
        const input = isObj(args[0]) ? { ...args[0], createOnly: true } : undefined;
        if (args.length !== 1 || !Check(CreateProfileSchema, input))
          throw new Error(`Give one new profile: alias, displayName and preset. ${NOTHING_RAN}`);
        return [input];
      },
      async ([input]) => {
        const { alias, displayName, preset, note, playbook, wake } = input as Obj & {
          alias: string;
          displayName: string;
          preset: string;
          note?: string;
          playbook?: string;
          wake?: { period?: string; minPeriod?: string; maxPeriod?: string; prompt?: string };
        };
        return {
          title: title(t('profile.approval.createTitle', 'New profile: {name}', { name: displayName })),
          summary: t(
            'profile.approval.createSummary',
            'Add this personal profile to this host. It does not replace any profile.',
          ),
          details: [
            { label: t('profile.approval.name', 'Name'), value: fit(alias, 'The name') },
            { label: t('profile.approval.displayName', 'Display name'), value: fit(displayName, 'The display name') },
            { label: t('profile.approval.preset', 'Preset'), value: fit(preset, 'The preset') },
            ...(wake
              ? [
                  {
                    label: t('profile.approval.checkIns', 'Check-ins'),
                    value: fit(
                      wake.minPeriod || wake.maxPeriod
                        ? [
                            wake.minPeriod ? `min ${wake.minPeriod}` : undefined,
                            wake.maxPeriod ? `max ${wake.maxPeriod}` : undefined,
                            wake.period ? `period ${wake.period}` : undefined,
                          ]
                            .filter(Boolean)
                            .join(', ')
                        : (wake.period ?? ''),
                      'The check-in period',
                    ),
                  },
                ]
              : []),
          ],
          ...(() => {
            const shown = content([
              ['Note', note],
              ['Playbook', playbook],
              ['Check-in prompt', wake?.prompt],
            ]);
            return shown === undefined ? {} : { content: shown };
          })(),
        };
      },
    ),
    edit: policy(
      async (args) => {
        const name = profileName(args[0]);
        if (args.length !== 2 || !Check(EditProfileBatchSchema, { edits: args[1] }))
          throw new Error(`Give a profile name and its section edits. ${NOTHING_RAN}`);
        return (await repositoryInput(name, now)) ? [name, args[1], { [MARKER]: 'repository' }] : [name, args[1]];
      },
      async ([name, edits, marker]) => {
        const detail = await readProfile(name as string, now);
        if ((detail.origin === 'repository') !== (isObj(marker) && marker[MARKER] === 'repository'))
          throw new Error('Profile origin changed. Read the profile again. Nothing ran.');
        const list = edits as readonly { section: string; revision: string; values: Obj }[];
        const details: Detail[] = [
          { label: t('profile.approval.profile', 'Profile'), value: fit(detail.name, 'The name') },
        ];
        const routineEdit = list.find((edit) => edit.section === 'settings' && edit.values.routines !== undefined);
        if (detail.origin === 'repository') {
          if (!routineEdit || !detail.editableSections.includes('settings'))
            throw new Error('Only routines on eligible repository profiles can be edited. Nothing ran.');
          details.push({
            label: t('profile.approval.repository', 'Repository profile'),
            value: fit(`.po/agents/${detail.name}/profile.yaml`, 'The profile location'),
          });
        }
        if (routineEdit) {
          if (list.length !== 1 || Object.keys(routineEdit.values).length !== 1)
            throw new Error('Review routines separately from other profile changes. Nothing ran.');
          if (routineEdit.revision !== detail.revisions.settings)
            throw new Error('Read the current settings revision before proposing routines. Nothing ran.');
          const next =
            routineEdit.values.routines === null
              ? null
              : parseProfileRoutines(detail.name, routineEdit.values.routines);
          return {
            title: title(
              t('profile.approval.editTitle', 'Edit profile: {name}', { name: detail.identity?.name ?? detail.name }),
            ),
            summary: t(
              'profile.approval.routineDefinitionsSummary',
              'Replace routine checks and targets for assistants when they next apply this profile. This does not authorize work.',
            ),
            details: [
              ...details,
              { label: t('profile.approval.settingsRevision', 'Settings revision'), value: routineEdit.revision },
            ],
            content: content([
              [
                t('profile.approval.beforeRoutines', 'Routines before'),
                JSON.stringify(detail.routines ?? null, null, 2),
              ],
              [t('profile.approval.afterRoutines', 'Routines after'), JSON.stringify(next, null, 2)],
            ]),
          };
        }
        const objectiveEdit = list.find((edit) => edit.section === 'settings' && edit.values.objectives !== undefined);
        if (objectiveEdit) {
          if (list.length !== 1 || Object.keys(objectiveEdit.values).length !== 1)
            throw new Error('Review objective definitions separately from other profile changes. Nothing ran.');
          return objectiveCard(t, detail, objectiveEdit.revision, objectiveEdit.values.objectives);
        }
        const texts: [string, string | undefined][] = [];
        for (const { section, values } of list) {
          if (section === 'persona' || section === 'playbook') {
            details.push({
              label:
                section === 'persona'
                  ? t('profile.approval.persona', 'Persona')
                  : t('profile.approval.playbook', 'Playbook'),
              value: t('profile.approval.replaced', 'Replaced with the text below'),
            });
            texts.push([section === 'persona' ? 'Persona' : 'Playbook', String(values.text)]);
          } else {
            const { bio, avatarPngBase64, ...rest } = values;
            if (typeof avatarPngBase64 === 'string') {
              const { bytes, dataUrl } = validateProfileAvatar(avatarPngBase64);
              const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(dataUrl));
              const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
              details.push({
                label: t('profile.approval.avatar', 'Replace profile picture'),
                value: `${bytes.length} bytes, SHA-256 of data URL: ${hash}`,
              });
            }
            if (Object.keys(rest).length)
              details.push({
                label:
                  section === 'identity'
                    ? t('profile.approval.identity', 'Identity')
                    : t('profile.approval.settings', 'Settings'),
                value: fit(JSON.stringify(rest), 'The change'),
              });
            if (typeof bio === 'string' || bio === null) texts.push(['Bio', bio ?? '(cleared)']);
          }
        }
        const shown = content(texts);
        return {
          title: title(
            t('profile.approval.editTitle', 'Edit profile: {name}', { name: detail.identity?.name ?? detail.name }),
          ),
          summary: t(
            'profile.approval.editSummary',
            'Save these sections together. If any changed since they were read, nothing is saved.',
          ),
          details,
          ...(shown === undefined ? {} : { content: shown }),
        };
      },
    ),
    delete: policy(
      async (args) => {
        const name = profileName(args[0]);
        if (args.length !== 1) throw new Error(`Give one profile name. ${NOTHING_RAN}`);
        const { revisions } = await review().read(name, now);
        const marker: ProfileDeleteReview = { name, revisions };
        return [name, { [MARKER]: marker }];
      },
      async ([name]) => {
        const detail = await review().read(name as string, now);
        return {
          title: title(
            t('profile.approval.deleteTitle', 'Delete profile: {name}', { name: detail.identity?.name ?? detail.name }),
          ),
          summary: t(
            'profile.approval.deleteSummary',
            'Permanently delete this personal profile and its memory. Past chats are kept. Refused if it is the default, in use, or changed after this review.',
          ),
          details: [
            { label: t('profile.approval.profile', 'Profile'), value: fit(detail.name, 'The name') },
            { label: t('profile.approval.belongsTo', 'Belongs to'), value: detail.origin },
          ],
        };
      },
    ),
    setDefault: policy(
      async (args) => {
        const profile = args[0] === null ? null : profileName(args[0]);
        if (args.length !== 1) throw new Error(`Give one profile name, or null for none. ${NOTHING_RAN}`);
        const { defaultRevision } = await review().list(now);
        const input = { profile, revision: defaultRevision };
        if (!Check(EditDefaultSchema, input)) throw new Error(`The default cannot be changed here. ${NOTHING_RAN}`);
        return [input];
      },
      async ([input]) => {
        const { profile } = input as { profile: string | null };
        const catalog = await review().list(now);
        return {
          title: title(
            profile === null
              ? t('profile.approval.clearDefault', 'Clear the default profile')
              : t('profile.approval.defaultTitle', 'Default profile: {name}', { name: profile }),
          ),
          summary: t(
            'profile.approval.defaultSummary',
            'New sessions on this host start with this profile unless they ask for another.',
          ),
          details: [
            {
              label: t('profile.approval.default', 'Default'),
              value: profile === null ? t('profile.approval.none', 'None') : fit(profile, 'The name'),
            },
            {
              label: t('profile.approval.was', 'Was'),
              value: catalog.default ? fit(catalog.default.name, 'The name') : t('profile.approval.none', 'None'),
            },
          ],
        };
      },
    ),
    writeMemory: policy(
      (args) => {
        const name = profileName(args[0]);
        const note = args[1];
        if (args.length !== 2 || !Check(MemoryWriteSchema, note))
          throw new Error(`Give a profile name and one note with a title and body. ${NOTHING_RAN}`);
        if (note.id !== undefined && note.expectedRevision === undefined)
          throw new Error(`To change a note, pass the revision you read as expectedRevision. ${NOTHING_RAN}`);
        return [name, note];
      },
      async ([name, note]) => {
        const { title: noteTitle, body, id } = note as { title: string; body: string; id?: string };
        return {
          title: title(
            id === undefined
              ? t('profile.approval.rememberTitle', 'Remember: {title}', { title: noteTitle })
              : t('profile.approval.changeMemoryTitle', 'Change memory: {title}', { title: noteTitle }),
          ),
          summary:
            id === undefined
              ? t('profile.approval.addMemorySummary', "Add this note to the profile's memory.")
              : t('profile.approval.replaceMemorySummary', "Replace this note in the profile's memory."),
          details: [{ label: t('profile.approval.profile', 'Profile'), value: fit(name as string, 'The name') }],
          content: fit(body, 'The note', PO_APPROVAL_TEXT_LIMITS.content),
        };
      },
    ),
    forgetMemory: policy(
      (args) => {
        const name = profileName(args[0]);
        const id = text(args[1], 'memory id');
        if (args.length !== 3 || typeof args[2] !== 'number' || !Number.isInteger(args[2]))
          throw new Error(`Give a profile name, a memory id and the revision you read. ${NOTHING_RAN}`);
        return [name, id, args[2]];
      },
      async ([name, id]) => {
        const entry = await review().readMemory(name as string, id as string, now);
        return {
          title: title(t('profile.approval.forgetTitle', 'Forget: {title}', { title: entry.title })),
          summary: t(
            'profile.approval.forgetSummary',
            "Remove this note from the profile's memory. Refused if it changed after it was read.",
          ),
          details: [{ label: t('profile.approval.profile', 'Profile'), value: fit(name as string, 'The name') }],
          content: fit(entry.body, 'The note', PO_APPROVAL_TEXT_LIMITS.content),
        };
      },
    ),
    writePlaybook: policy(
      (args) => {
        const name = profileName(args[0]);
        const input = args[1];
        if (args.length !== 2 || !isObj(input) || typeof input.text !== 'string' || Object.keys(input).length !== 2)
          throw new Error(`Give a profile name and { text, expectedRevision } from readPlaybook. ${NOTHING_RAN}`);
        return [name, { text: input.text, expectedRevision: text(input.expectedRevision, 'expectedRevision') }];
      },
      async ([name, input]) => ({
        title: title(t('profile.approval.playbookTitle', 'Edit playbook: {name}', { name: name as string })),
        summary: t(
          'profile.approval.playbookSummary',
          'Replace this plugin profile’s playbook. The plugin saves it, and refuses if it changed since it was read.',
        ),
        details: [{ label: t('profile.approval.profile', 'Profile'), value: fit(name as string, 'The name') }],
        content: fit((input as { text: string }).text, 'The playbook', PO_APPROVAL_TEXT_LIMITS.content),
      }),
    ),
    promoteScript: scriptPolicy('promote'),
    discardScript: scriptPolicy('discard'),
    removeScript: scriptPolicy('remove'),
  };

  return {
    name: 'profileAdmin',
    summary:
      'Read this host’s profiles, memory and scripts. Edit profiles, memory, routine definitions, playbooks or scripts after host-owner approval.',
    declarations: DECLARATIONS,
    access: {
      caller: 'main',
      effect: 'write',
      members: {
        list: { effect: 'read' },
        read: { effect: 'read' },
        status: { effect: 'read' },
        listMemory: { effect: 'read' },
        readMemory: { effect: 'read' },
        readPlaybook: { effect: 'read' },
        listScripts: { effect: 'read' },
        readScript: { effect: 'read' },
      },
    },
    approval,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Profile administration belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const assertAvailable = () => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('Profile administration run is disposed.');
        agent.assertActive();
        if (run.caller !== 'main') throw new Error('Only the main agent may use profileAdmin.');
      };
      const call = async <T>(work: (client: ProfileAdminClient, at: ProfileAdminCall) => Promise<T>): Promise<T> => {
        assertAvailable();
        const value = await work(admin().host, { signal: run.signal });
        assertAvailable();
        return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
      };
      // Core binds approved calls as the main caller and replays the list the person reviewed.
      const write = async <T>(work: (client: ProfileAdminClient, at: ProfileAdminCall) => Promise<T>) => {
        if (!run.approvedCall) throw new Error(`Profile writes run only after the owner approves. ${NOTHING_RAN}`);
        return call(work);
      };
      const removeReviewedScript = (name: unknown, marker: unknown, pending: boolean) =>
        write((client, at) => {
          const { source } = reviewedScript(marker);
          if (pending !== (typeof source.session === 'string')) throw new Error(`Wrong script kind. ${NOTHING_RAN}`);
          return client.removeScript(
            profileName(name),
            {
              script: text(source.name, 'script name'),
              session: source.session,
              revision: text(source.revision, 'script revision'),
            },
            at,
          );
        });
      return Object.assign(Object.create(null) as Record<string, unknown>, {
        list: () =>
          call(async (client, at) =>
            options.workspaceInput ? listManagementCatalog(await options.workspaceInput(at.signal)) : client.list(at),
          ),
        read: (name: unknown) => call((_client, at) => readProfile(profileName(name), at)),
        status: (value: unknown) =>
          call(async (client, at) => {
            const name = profileName(value);
            const input = await repositoryInput(name, at);
            if (!input) return client.status(name, at);
            const { activity, calendar, wake } = admin().dependencies;
            return unwrap(
              await managementStatusResponse(
                input,
                activity(),
                calendar(),
                new URLSearchParams({ name }),
                undefined,
                wake?.(),
              ),
            );
          }),
        listMemory: (name: unknown, input?: unknown) =>
          call((client, at) => {
            const { query, cursor } = isObj(input) ? input : {};
            return client.listMemory(
              profileName(name),
              {
                ...(typeof query === 'string' ? { query } : {}),
                ...(typeof cursor === 'string' ? { cursor } : {}),
              },
              at,
            );
          }),
        readMemory: (name: unknown, id: unknown) =>
          call((client, at) => client.readMemory(profileName(name), text(id, 'memory id'), at)),
        listScripts: (name: unknown) => call((client, at) => client.listScripts(profileName(name), at)),
        readScript: (name: unknown, script: unknown, session?: unknown) =>
          call((client, at) =>
            client.readScript(
              profileName(name),
              text(script, 'script name'),
              session === undefined ? undefined : text(session, 'saving session'),
              at,
            ),
          ),
        promoteScript: (name: unknown, marker: unknown) =>
          write((client, at) => {
            const { source, permanent } = reviewedScript(marker);
            const input = {
              script: source.name,
              session: source.session,
              pendingRevision: source.revision,
              permanentRevision: permanent?.revision ?? null,
            };
            if (!Check(ScriptPromoteSchema, input)) throw new Error(`Invalid script review. ${NOTHING_RAN}`);
            return client.promoteScript(profileName(name), input, at);
          }),
        discardScript: (name: unknown, marker: unknown) => removeReviewedScript(name, marker, true),
        removeScript: (name: unknown, marker: unknown) => removeReviewedScript(name, marker, false),
        create: (input: unknown) =>
          write((client, at) => client.create(input as Parameters<ProfileAdminClient['create']>[0], at)),
        edit: (value: unknown, edits: unknown, marker?: unknown) =>
          write(async (client, at) => {
            const name = profileName(value);
            if (!Check(EditProfileBatchSchema, { edits })) throw new Error('Invalid profile edit. Nothing ran.');
            const batch = structuredClone(edits) as Parameters<ProfileAdminClient['edit']>[1];
            if (isObj(marker) && marker[MARKER] === 'repository') {
              const service = admin();
              return service.write(async () => {
                const signal = AbortSignal.any([at.signal, service.dependencies.signal]);
                signal.throwIfAborted();
                const input = await repositoryInput(name, { signal });
                if (!input) throw new ProfileAdminError({ status: 409, message: 'Repository profile changed' });
                return unwrap<Awaited<ReturnType<ProfileAdminClient['edit']>>>(
                  await editManagementBatchResponse(input, batch, new URLSearchParams({ name }), ROUTINE_APPROVAL),
                );
              });
            }
            if (await repositoryInput(name, at))
              throw new ProfileAdminError({ status: 403, message: 'Repository profile review required' });
            return client.edit(name, batch, Object.assign({}, at, { routineApproval: ROUTINE_APPROVAL }));
          }),
        delete: (name: unknown, marker: unknown) =>
          write((client, at) => {
            const reviewed =
              isObj(marker) && isObj(marker[MARKER]) ? (marker[MARKER] as unknown as ProfileDeleteReview) : undefined;
            if (!reviewed || reviewed.name !== name || !isObj(reviewed.revisions))
              throw new Error(`Its review details are missing. ${NOTHING_RAN}`);
            return client.delete(reviewed.name, { ...at, expectedRevisions: reviewed.revisions });
          }),
        setDefault: (input: unknown) =>
          write((client, at) => client.setDefault(input as Parameters<ProfileAdminClient['setDefault']>[0], at)),
        writeMemory: (name: unknown, note: unknown) =>
          write((client, at) =>
            client.writeMemory(profileName(name), note as Parameters<ProfileAdminClient['writeMemory']>[1], at),
          ),
        forgetMemory: (name: unknown, id: unknown, revision: unknown) =>
          write((client, at) => client.forgetMemory(profileName(name), text(id, 'memory id'), Number(revision), at)),
        readPlaybook: (name: unknown) => call((client, at) => client.readPlaybook(profileName(name), at)),
        writePlaybook: (name: unknown, input: unknown) =>
          write((client, at) =>
            client.writePlaybook(profileName(name), input as Parameters<ProfileAdminClient['writePlaybook']>[1], at),
          ),
      });
    },
  };
}

function objectiveCard(
  t: NonNullable<ProfileAdminNamespaceOptions['translate']>,
  detail: Awaited<ReturnType<ProfileAdminClient['read']>>,
  revision: string,
  objectives: unknown,
) {
  if (revision !== detail.revisions.settings)
    throw new Error('Read the current settings revision before proposing objectives. Nothing ran.');
  const next = objectives === null ? null : parseProfileObjectives(detail.name, objectives);
  return {
    title: title(
      t('profile.approval.editTitle', 'Edit profile: {name}', { name: detail.identity?.name ?? detail.name }),
    ),
    summary: t(
      'profile.approval.objectiveSummary',
      'Replace the success criteria for assistants using this profile when they next apply it. Previous reports stay on their original definitions. This does not authorize work.',
    ),
    details: [
      { label: t('profile.approval.profile', 'Profile'), value: fit(detail.name, 'The name') },
      { label: t('profile.approval.settingsRevision', 'Settings revision'), value: revision },
    ],
    content: content([
      [t('profile.approval.beforeObjectives', 'Objectives before'), JSON.stringify(detail.objectives ?? null, null, 2)],
      [t('profile.approval.afterObjectives', 'Objectives after'), JSON.stringify(next, null, 2)],
    ]),
  };
}

/** Only the selected profile's reporting criteria, never host administration. */
export function createProfileObjectivesNamespace(
  options: ProfileAdminNamespaceOptions,
  selected: () => string | undefined,
): PoCodemodeNamespace {
  const t = options.translate ?? ((_key, fallback, vars) => formatMessage(fallback, vars));
  function current() {
    options.agent.assertActive();
    const name = selected();
    const client = options.admin()?.host;
    if (!name || !client) throw new Error(`Select an available profile first. ${NOTHING_RAN}`);
    return { name, client };
  }
  function proposal(args: readonly unknown[]) {
    const { name, client } = current();
    const [profile, revision, values] = args;
    if (profile !== name || args.length !== 3 || typeof revision !== 'string')
      throw new Error(`Read the selected profile's objectives first. ${NOTHING_RAN}`);
    const objectives = values === null ? null : parseProfileObjectives(name, values);
    return { name, client, revision, objectives };
  }
  return {
    name: 'profileObjectives',
    guide: 'codemode-how-to-profile-objectives',
    summary:
      'Read the selected profile’s reporting objectives or request host-owner approval to replace them. No Help mode needed.',
    declarations: `${OBJECTIVE_TYPE}
declare const profileObjectives: {
  read(): Promise<{name: string; revision?: string; objectives: readonly ProfileObjective[] | null}>;
  /** Replace all criteria after owner approval. Use null to clear. */
  set(name: string, revision: string, objectives: readonly ProfileObjective[] | null): Promise<{revision: string}>;
};`,
    portable: true,
    access: {
      caller: 'main',
      childScope: 'session-only',
      effect: 'write',
      members: { read: { effect: 'read', forkReadonly: true as const } },
    },
    approval: {
      set: {
        requirement: 'human',
        ownerOnly: true,
        resolve(args) {
          const { name, revision, objectives } = proposal(args);
          return [name, revision, objectives];
        },
        async describe(_input, context) {
          const { name, client, revision, objectives } = proposal(context?.arguments ?? []);
          const detail = await client.read(name, { signal: new AbortController().signal });
          return {
            source: t('profile.approval.source', 'Profiles'),
            ...objectiveCard(t, detail, revision, objectives),
          };
        },
      },
    },
    bind(run) {
      const caller: string | undefined = run.caller;
      const isForkReadonly = caller === 'fork-readonly';
      if (run.sessionId !== options.sessionId || (caller !== 'main' && !isForkReadonly))
        throw new Error('Only this session’s main agent may use profileObjectives.');
      const controller = new AbortController();
      run.onDispose(() => controller.abort());
      const signal = AbortSignal.any([run.signal, controller.signal]);
      const read = async () => {
        signal.throwIfAborted();
        const { name, client } = current();
        const detail = await client.read(name, { signal });
        signal.throwIfAborted();
        if (current().name !== name) throw new Error('Profile changed. Read objectives again.');
        return { name, revision: detail.revisions.settings, objectives: structuredClone(detail.objectives ?? null) };
      };
      if (isForkReadonly) return Object.assign(Object.create(null), { read });
      return {
        read,
        async set(...args: unknown[]) {
          signal.throwIfAborted();
          if (!run.approvedCall) throw new Error(`Profile writes run only after the owner approves. ${NOTHING_RAN}`);
          const { name, client, revision, objectives } = proposal(args);
          const { revisions } = await client.edit(name, [{ section: 'settings', revision, values: { objectives } }], {
            signal,
          });
          return { revision: revisions.settings };
        },
      };
    },
  };
}

/** Registers profileAdmin once per session. */
export function registerProfileAdmin(
  options: ProfileAdminNamespaceOptions,
  register: (namespace: PoCodemodeNamespace) => { dispose(): void },
): () => void {
  const registration = register(createProfileAdminNamespace(options));
  return () => registration.dispose();
}
