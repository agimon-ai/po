import {
  defineApiContract,
  SessionPickRequestId,
  SessionPickResponse,
  jsonApiResponses,
} from '@agimon-ai/po-core/apiContracts';
import { RecordFromPattern, StringKey, type Static, type TSchema, Type } from 'typebox';

import { PERSONA_PRESETS } from '../constants/personaPresets';
import {
  MANAGEMENT_NAME_PARAMETER,
  MANAGEMENT_PLAYBOOK_PATH,
  MANAGEMENT_SCRIPTS_PATH,
  PERSONA_TEXT_LABELS,
  PERSONA_TEXT_MAX_CHARS,
  PROFILE_BIO_MAX_CHARS,
  PROFILE_KIND_LABELS,
  PLAYBOOK_REFERENCE_MAX_CHARS,
  PLAYBOOK_REFERENCE_PATTERN,
  PROFILE_NAME_QUERY_MAX_CHARS,
  PROFILE_ORIGIN_LABELS,
  PROFILE_READ_ONLY_REASONS,
  PROFILE_SECTIONS,
  SHARED_PLAYBOOK_MAX_CHARS,
  PROFILE_TENANT_SCOPES,
} from '../constants/profileManagement';
import { MEMORY_BODY_MAX, MEMORY_TITLE_MAX } from '../constants/profileMemory';
import {
  PROFILE_SCRIPT_MAX,
  PROFILE_SCRIPT_NAME_PATTERN,
  PROFILE_SCRIPT_SESSION_PATTERN,
} from '../constants/profileScripts';

export const ProfileSelectionSchema = Type.Object(
  {
    profile: Type.Union([Type.Null(), Type.String({ minLength: 1 })]),
  },
  { additionalProperties: false },
);

/** Base64 text long enough for any avatar the loader keeps (256 KiB as a data URL). */
const AVATAR_BASE64_MAX_LENGTH = 349_600;

const personFields = {
  name: Type.String({ maxLength: 80 }),
  role: Type.String({ maxLength: 120 }),
  objective: Type.String({ maxLength: 240 }),
  aboutMe: Type.String({ maxLength: 400 }),
};
const personRevision = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });

const DisplayIdentitySchema = Type.Object(
  {
    name: Type.Optional(Type.String()),
    icon: Type.Optional(Type.String()),
    role: Type.Optional(Type.String()),
    contact: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const objectiveCriteria = {
  id: Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' }),
  measure: Type.String({ minLength: 1 }),
  unit: Type.String({ minLength: 1 }),
  target: Type.Number({ exclusiveMinimum: 0 }),
  doneCondition: Type.String({ minLength: 1 }),
  requiredEvidence: Type.String({ minLength: 1 }),
};
const ObjectiveList = Type.Array(
  Type.Union([
    Type.Object({ ...objectiveCriteria, deadline: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
    Type.Object(
      {
        ...objectiveCriteria,
        window: Type.Object(
          {
            period: Type.Union([Type.Literal('daily'), Type.Literal('weekly'), Type.Literal('monthly')]),
            timeZone: Type.String({ minLength: 1 }),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
  ]),
  { minItems: 1 },
);

const RoutineList = Type.Array(
  Type.Object(
    {
      id: objectiveCriteria.id,
      objective: Type.String({ minLength: 1 }),
      checks: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
      kpis: Type.Optional(
        Type.Array(
          Type.Object(
            {
              id: objectiveCriteria.id,
              objectiveRef: Type.Optional(
                Type.Object(
                  {
                    ownerType: Type.Union([
                      Type.Literal('workspace'),
                      Type.Literal('organization'),
                      Type.Literal('position'),
                    ]),
                    ownerId: Type.String({ minLength: 1 }),
                    objectiveId: Type.String({ minLength: 1 }),
                  },
                  { additionalProperties: false },
                ),
              ),
              metricRef: Type.Optional(
                Type.Object(
                  { sourceId: Type.String({ minLength: 1 }), metricId: Type.String({ minLength: 1 }) },
                  { additionalProperties: false },
                ),
              ),
              action: Type.String({ minLength: 1 }),
              target: Type.Integer({ minimum: 1, maximum: 24 }),
              window: Type.Literal('daily'),
              timezone: Type.String({ minLength: 1 }),
            },
            { additionalProperties: false },
          ),
          { minItems: 1 },
        ),
      ),
    },
    { additionalProperties: false },
  ),
  { minItems: 1 },
);

/** Durable owner-only pin record, distinct from a management section revision. */
export const OrgProfileUseSchema = Type.Object(
  {
    workspaceId: Type.String({ minLength: 1 }),
    sessionId: Type.String({ minLength: 1 }),
    digest: Type.String({ pattern: '^[a-f0-9]{64}$', minLength: 64, maxLength: 64 }),
    pin: Type.Object(
      {
        ref: Type.Object(
          { scope: Type.Literal('org'), id: Type.String({ minLength: 1 }) },
          { additionalProperties: false },
        ),
        version: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
        personaPrompt: Type.String({ minLength: 1 }),
        objectives: Type.Optional(ObjectiveList),
        routines: Type.Optional(RoutineList),
        identity: Type.Optional(DisplayIdentitySchema),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
const personProfileId = Type.String({ pattern: '^u-[a-f0-9]{12,64}$' });
export const PersonProfileSchema = Type.Object(
  {
    id: Type.String(),
    ...personFields,
    avatar: Type.Optional(Type.String()),
    revision: personRevision,
    /** Account-backed edits use the full Global document hash, not the host revision. */
    hash: Type.Optional(Type.String()),
    personMissing: Type.Optional(Type.Boolean()),
    source: Type.Optional(Type.Union([Type.Literal('global'), Type.Literal('account')])),
  },
  { additionalProperties: false },
);
export const PersonAvatarSchema = Type.Object(
  {
    avatar: Type.Union([Type.String(), Type.Null()]),
    revision: personRevision,
  },
  { additionalProperties: false },
);
export const UpdatePersonProfileSchema = Type.Object(
  {
    ...personFields,
    expectedProfileId: personProfileId,
    expectedRevision: personRevision,
    expectedHash: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export const UpdatePersonAvatarSchema = Type.Object(
  {
    avatar: Type.Union([Type.Null(), Type.String({ minLength: 1, maxLength: AVATAR_BASE64_MAX_LENGTH })]),
    expectedProfileId: personProfileId,
    expectedRevision: personRevision,
    expectedHash: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type UpdatePersonProfileRequest = Static<typeof UpdatePersonProfileSchema>;
export type UpdatePersonAvatarRequest = Static<typeof UpdatePersonAvatarSchema>;

export const CreateProfileSchema = Type.Object(
  {
    createOnly: Type.Optional(Type.Literal(true)),
    alias: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,39}$' }),
    displayName: Type.String({ minLength: 1, maxLength: 80 }),
    preset: Type.Union(PERSONA_PRESETS.map(({ id }) => Type.Literal(id))),
    note: Type.Optional(Type.String({ maxLength: 1000 })),
    avatarPngBase64: Type.Optional(Type.String({ minLength: 1, maxLength: AVATAR_BASE64_MAX_LENGTH })),
    /** A first routine, written as the profile's AGENTS.md. */
    playbook: Type.Optional(Type.String({ minLength: 1, maxLength: PERSONA_TEXT_MAX_CHARS })),
    /** First check-ins, written to the profile's profile.yaml. */
    wake: Type.Optional(
      Type.Object(
        {
          period: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
          minPeriod: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
          maxPeriod: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
          prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

const CreatedProfileSchema = Type.Object({ name: Type.String() });

const CurrentProfileSchema = Type.Object({ profile: Type.Union([Type.Null(), Type.String()]) });

const ProfileCatalogSchema = Type.Object({
  profiles: Type.Array(
    Type.Object({
      name: Type.String(),
      identity: Type.Optional(
        Type.Object({
          name: Type.Optional(Type.String()),
          icon: Type.Optional(Type.String()),
          role: Type.Optional(Type.String()),
          contact: Type.Optional(Type.String()),
        }),
      ),
      sourceId: Type.String(),
    }),
  ),
  readiness: Type.Union([Type.Literal('ready'), Type.Literal('unavailable')]),
});

const literals = <T extends string>(values: readonly T[]) => Type.Union(values.map((value) => Type.Literal(value)));

/** Strict on purpose: a field the allowlist does not name fails the contract check instead of leaking. */
const ManagementSummarySchema = Type.Object(
  {
    name: Type.String(),
    identity: Type.Optional(DisplayIdentitySchema),
    origin: literals(PROFILE_ORIGIN_LABELS),
    sourceId: Type.String(),
    kind: literals(PROFILE_KIND_LABELS),
    isDefault: Type.Boolean(),
    editableSections: Type.Array(literals(PROFILE_SECTIONS)),
    readOnlyReason: Type.Optional(literals(PROFILE_READ_ONLY_REASONS)),
    scope: Type.Optional(literals(PROFILE_TENANT_SCOPES)),
  },
  { additionalProperties: false },
);

const ManagementCatalogSchema = Type.Object(
  {
    profiles: Type.Array(ManagementSummarySchema),
    default: Type.Union([
      Type.Null(),
      Type.Object(
        {
          name: Type.String(),
          from: literals(PROFILE_ORIGIN_LABELS),
          available: Type.Boolean(),
          scope: Type.Optional(literals(PROFILE_TENANT_SCOPES)),
        },
        { additionalProperties: false },
      ),
    ]),
    defaultRevision: Type.Optional(Type.String()),
    readiness: Type.Union([Type.Literal('ready'), Type.Literal('unavailable')]),
  },
  { additionalProperties: false },
);

const ManagementDetailSchema = Type.Object(
  {
    name: Type.String(),
    identity: Type.Optional(
      Type.Object(
        {
          name: Type.Optional(Type.String()),
          role: Type.Optional(Type.String()),
          contact: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
    origin: literals(PROFILE_ORIGIN_LABELS),
    sourceId: Type.String(),
    kind: literals(PROFILE_KIND_LABELS),
    isDefault: Type.Boolean(),
    editableSections: Type.Array(literals(PROFILE_SECTIONS)),
    readOnlyReason: Type.Optional(literals(PROFILE_READ_ONLY_REASONS)),
    scope: Type.Optional(literals(PROFILE_TENANT_SCOPES)),
    voice: Type.Optional(
      Type.Object(
        { voice: Type.Optional(Type.String()), rate: Type.Optional(Type.Number()) },
        { additionalProperties: false },
      ),
    ),
    timezone: Type.Optional(Type.String()),
    preset: Type.Optional(Type.String()),
    instructions: Type.Optional(Type.String()),
    model: Type.Optional(Type.String()),
    thinking: Type.Optional(Type.String()),
    domains: Type.Optional(Type.Array(Type.String())),
    wake: Type.Optional(
      Type.Object(
        {
          periodMs: Type.Number(),
          period: Type.String(),
          minPeriodMs: Type.Optional(Type.Number()),
          minPeriod: Type.Optional(Type.String()),
          maxPeriodMs: Type.Optional(Type.Number()),
          maxPeriod: Type.Optional(Type.String()),
          prompt: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
    objectives: Type.Optional(ObjectiveList),
    routines: Type.Optional(RoutineList),
    envKeys: Type.Array(Type.String()),
    persona: Type.Array(
      Type.Object(
        { file: literals(PERSONA_TEXT_LABELS), text: Type.String(), truncated: Type.Boolean() },
        { additionalProperties: false },
      ),
    ),
    revisions: Type.Object(
      {
        identity: Type.Optional(Type.String()),
        persona: Type.Optional(Type.String()),
        playbook: Type.Optional(Type.String()),
        settings: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

const managementNameParameter = {
  name: MANAGEMENT_NAME_PARAMETER,
  in: 'query' as const,
  required: true,
  schema: Type.String({ minLength: 1, maxLength: PROFILE_NAME_QUERY_MAX_CHARS }),
};

const playbookReferenceParameter = {
  name: 'reference',
  in: 'query' as const,
  required: true,
  schema: Type.String({ pattern: PLAYBOOK_REFERENCE_PATTERN.source, maxLength: PLAYBOOK_REFERENCE_MAX_CHARS }),
};
const playbookResponses = {
  '400': { description: 'Invalid profile name, reference or playbook.' },
  '403': { description: 'Verified owner required, or the playbook is not a plain file inside the workspace.' },
  '404': { description: 'Unknown profile, or a playbook it does not name or the workspace does not have.' },
  '503': { description: 'Profile storage unavailable.' },
};

const revision = Type.String({ pattern: '^(?:[a-f0-9]{64}|absent)$' });
const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const sectionBody = <const S extends string, T extends TSchema>(section: S, values: T) =>
  Type.Object({ section: Type.Literal(section), revision, values }, { additionalProperties: false });

export const EditProfileSchema = Type.Union([
  sectionBody(
    'identity',
    Type.Object(
      {
        name: Type.Optional(nullable(Type.String({ minLength: 1, maxLength: 80 }))),
        avatarPngBase64: Type.Optional(Type.String({ minLength: 1, maxLength: AVATAR_BASE64_MAX_LENGTH })),
        /** The short bio: the body of profile.md under its front matter. */
        bio: Type.Optional(nullable(Type.String({ minLength: 1, maxLength: PROFILE_BIO_MAX_CHARS }))),
        voice: Type.Optional(
          nullable(
            Type.Object(
              {
                voice: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
                rate: Type.Optional(Type.Integer({ minimum: 80, maximum: 500 })),
              },
              { minProperties: 1, additionalProperties: false },
            ),
          ),
        ),
      },
      { minProperties: 1, additionalProperties: false },
    ),
  ),
  sectionBody(
    'persona',
    Type.Object({ text: Type.String({ maxLength: PERSONA_TEXT_MAX_CHARS }) }, { additionalProperties: false }),
  ),
  sectionBody(
    'playbook',
    Type.Object({ text: Type.String({ maxLength: PERSONA_TEXT_MAX_CHARS }) }, { additionalProperties: false }),
  ),
  sectionBody(
    'settings',
    Type.Object(
      {
        objectives: Type.Optional(nullable(ObjectiveList)),
        routines: Type.Optional(nullable(RoutineList)),
        preset: Type.Optional(nullable(Type.String({ minLength: 1, maxLength: 128 }))),
        instructions: Type.Optional(nullable(Type.String({ minLength: 1, maxLength: 256 }))),
        model: Type.Optional(nullable(Type.String({ minLength: 1, maxLength: 256 }))),
        thinking: Type.Optional(nullable(Type.String({ minLength: 1, maxLength: 16 }))),
        domains: Type.Optional(nullable(Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 32 }))),
        wake: Type.Optional(
          nullable(
            Type.Object(
              {
                period: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
                minPeriod: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
                maxPeriod: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
                prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
              },
              { additionalProperties: false },
            ),
          ),
        ),
        timezone: Type.Optional(nullable(Type.String({ minLength: 1, maxLength: 128 }))),
      },
      { minProperties: 1, additionalProperties: false },
    ),
  ),
]);

/** Several sections of one profile saved together: all of them, or none. */
export const EditProfileBatchSchema = Type.Object(
  { edits: Type.Array(EditProfileSchema, { minItems: 1, maxItems: PROFILE_SECTIONS.length }) },
  { additionalProperties: false },
);

export const EditDefaultSchema = Type.Object(
  {
    profile: nullable(Type.String({ minLength: 1, maxLength: 128 })),
    revision,
  },
  { additionalProperties: false },
);

/** A shared playbook's whole file, front matter included, at the revision the person read. */
export const PlaybookWriteSchema = Type.Object(
  { text: Type.String({ maxLength: SHARED_PLAYBOOK_MAX_CHARS }), revision: Type.String({ pattern: '^[a-f0-9]{64}$' }) },
  { additionalProperties: false },
);

/** Omit id to create. Pass expectedRevision from the last read so a newer edit is never overwritten. */
export const MemoryWriteSchema = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: MEMORY_TITLE_MAX }),
    body: Type.String({ minLength: 1, maxLength: MEMORY_BODY_MAX }),
    id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    expectedRevision: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

const scriptName = Type.String({ pattern: PROFILE_SCRIPT_NAME_PATTERN.source });
const scriptSession = Type.String({ pattern: PROFILE_SCRIPT_SESSION_PATTERN.source });
export const ScriptRevisionSchema = Type.String({ pattern: '^[a-f0-9]{64}$' });
const scriptFields = { name: scriptName, revision: ScriptRevisionSchema };
const scriptList = Type.Object(
  {
    permanent: Type.Array(Type.Object(scriptFields, { additionalProperties: false })),
    pending: Type.Array(Type.Object({ ...scriptFields, session: scriptSession }, { additionalProperties: false })),
  },
  { additionalProperties: false },
);
const scriptSource = Type.Object(
  {
    ...scriptFields,
    session: Type.Optional(scriptSession),
    code: Type.String({ maxLength: PROFILE_SCRIPT_MAX }),
  },
  { additionalProperties: false },
);

/** Publish one session's pending script, at the pending and permanent revisions the person reviewed (null: none yet). */
export const ScriptPromoteSchema = Type.Object(
  {
    script: scriptName,
    session: scriptSession,
    pendingRevision: ScriptRevisionSchema,
    permanentRevision: nullable(ScriptRevisionSchema),
  },
  { additionalProperties: false },
);

const memoryResponses = {
  '400': { description: 'Invalid profile name or memory.' },
  '404': { description: 'Unknown profile or memory.' },
  '409': { description: 'Memory changed since it was read.' },
  '503': { description: 'Profile memory unavailable.' },
};

const scriptResponses = {
  '400': { description: 'Invalid profile name, script name, session or revision.' },
  '403': { description: 'Verified owner or fresh step-up required.' },
  '404': { description: 'Unknown profile or script.' },
  '409': { description: 'The script changed since it was reviewed.' },
  '503': { description: 'Profile scripts unavailable.' },
};

/** The same script routes on the host and on a workspace, which also offers repository profiles. */
function scriptRoutes(scope: 'host' | 'workspace', [list, promote, remove]: readonly [string, string, string]) {
  const common = {
    scope,
    basePath: 'profile',
    path: MANAGEMENT_SCRIPTS_PATH,
    authentication: 'owner' as const,
    parameters: [managementNameParameter],
  };
  const script = { name: 'script', in: 'query' as const, schema: scriptName, required: false };
  const session = { name: 'session', in: 'query' as const, schema: scriptSession, required: false };
  return [
    {
      ...common,
      id: list,
      method: 'GET' as const,
      description:
        'Permanent code-mode scripts of one profile and every pending one with the session that saved it, or one script with its code by `script` (and `session` when pending). Reading never runs code.',
      parameters: [...common.parameters, script, session],
      responses: { ...jsonApiResponses(Type.Union([scriptList, scriptSource])), ...scriptResponses },
    },
    {
      ...common,
      id: promote,
      method: 'POST' as const,
      description:
        'Make one pending script permanent so every new session on the profile can import it. Refused if either reviewed revision moved.',
      body: { required: true, contentType: 'application/json', schema: ScriptPromoteSchema },
      responses: {
        ...jsonApiResponses(
          Type.Object({ ...scriptFields, pendingRemoved: Type.Boolean() }, { additionalProperties: false }),
        ),
        ...scriptResponses,
      },
    },
    {
      ...common,
      id: remove,
      method: 'DELETE' as const,
      description:
        'Discard a pending script (with `session`) or remove a permanent one, by `script` at its `revision`.',
      parameters: [
        ...common.parameters,
        { ...script, required: true },
        session,
        {
          name: 'revision',
          in: 'query' as const,
          schema: ScriptRevisionSchema,
          required: true,
        },
      ],
      responses: { '204': { description: 'Removed.' }, ...scriptResponses },
    },
  ];
}

const profileEditResult = Type.Union([
  Type.Object({ revision }, { additionalProperties: false }),
  Type.Object({ revisions: RecordFromPattern(StringKey, revision) }, { additionalProperties: false }),
]);
const editResponses = {
  ...jsonApiResponses(Type.Object({ revision }, { additionalProperties: false })),
  '400': { description: 'Invalid profile edit.' },
  '403': { description: 'Profile section is read-only or verification is required.' },
  '404': { description: 'Unknown profile.' },
  '409': { description: 'Configuration changed. Reload before saving again.' },
  '503': { description: 'Profile storage unavailable.' },
};

const personResponses = {
  '400': { description: 'Invalid profile update.' },
  '403': { description: 'Verified caller required.' },
  '409': { description: 'Profile changed. Reload before saving.' },
  '422': { description: 'Invalid avatar image.' },
  '503': { description: 'Person profile storage unavailable.' },
};

export const ProfilePickSchema = Type.Object(
  { requestId: SessionPickRequestId, ...ProfileSelectionSchema.properties },
  { additionalProperties: false },
);

export const apiContracts = defineApiContract({
  version: 1,
  http: [
    {
      id: 'profile.readMe',
      scope: 'host',
      basePath: 'profile',
      path: '/me',
      method: 'GET',
      authentication: 'owner',
      description: 'Only the verified caller’s host-local person profile. Avatar writes accept image data, never URLs.',
      responses: { ...jsonApiResponses(PersonProfileSchema), ...personResponses },
    },
    {
      id: 'profile.readMeAvatar',
      scope: 'host',
      basePath: 'profile',
      path: '/me/avatar',
      method: 'GET',
      authentication: 'owner',
      description: 'Only the verified caller’s host-local person profile. Avatar writes accept image data, never URLs.',
      responses: { ...jsonApiResponses(PersonAvatarSchema), ...personResponses },
    },
    {
      id: 'profile.updateMe',
      scope: 'host',
      basePath: 'profile',
      path: '/me',
      method: 'PUT',
      authentication: 'owner',
      description: 'Only the verified caller’s host-local person profile. Avatar writes accept image data, never URLs.',
      body: { required: true, contentType: 'application/json', schema: UpdatePersonProfileSchema },
      responses: { ...jsonApiResponses(PersonProfileSchema), ...personResponses },
    },
    {
      id: 'profile.updateMeAvatar',
      scope: 'host',
      basePath: 'profile',
      path: '/me/avatar',
      method: 'PUT',
      authentication: 'owner',
      description: 'Only the verified caller’s host-local person profile. Avatar writes accept image data, never URLs.',
      body: { required: true, contentType: 'application/json', schema: UpdatePersonAvatarSchema },
      responses: { ...jsonApiResponses(PersonProfileSchema), ...personResponses },
    },
    {
      id: 'profile.create',
      scope: 'host',
      basePath: 'profile',
      path: '/profiles',
      method: 'POST',
      authentication: 'owner',
      description:
        'Create a personal coordinator profile under ~/.po/agents from a persona preset and list that root in ~/.po/profiles.yaml. Answers 200 when it rewrites a coordinator it made earlier under the same alias.',
      body: { required: true, contentType: 'application/json', schema: CreateProfileSchema },
      responses: { ...jsonApiResponses(CreatedProfileSchema), ...jsonApiResponses(CreatedProfileSchema, 201) },
    },
    {
      id: 'profile.current',
      scope: 'session',
      basePath: 'profile',
      path: '/current',
      method: 'GET',
      authentication: 'owner',
      description: 'Read the current session selection and its applied wake period, if set.',
      responses: jsonApiResponses(
        Type.Object({
          ...CurrentProfileSchema.properties,
          wakePeriodMs: Type.Optional(Type.Integer()),
        }),
      ),
    },
    {
      id: 'profile.homeLaunchProfiles',
      scope: 'host',
      basePath: 'profile',
      path: '/launch-profiles',
      method: 'GET',
      authentication: 'owner',
      description:
        'List Home launch profiles from the global catalog, as names and display data only. Waits up to ten seconds for plugin sources.',
      responses: jsonApiResponses(ProfileCatalogSchema),
    },
    {
      id: 'profile.launchProfiles',
      scope: 'workspace',
      basePath: 'profile',
      path: '/launch-profiles',
      method: 'GET',
      authentication: 'owner',
      description:
        'List the profiles a new session in this workspace can start with, as names and display data only. Waits up to ten seconds for plugin sources.',
      responses: jsonApiResponses(ProfileCatalogSchema),
    },
    {
      id: 'profile.homeManagement',
      scope: 'host',
      basePath: 'profile',
      path: '/management',
      method: 'GET',
      authentication: 'owner',
      description:
        'List the profiles on this host for management, with where each came from, the default and what its owner may edit. Carries the revision of the personal profiles.yaml for the default writer. Waits up to ten seconds for plugin sources.',
      responses: jsonApiResponses(ManagementCatalogSchema),
    },
    {
      id: 'profile.homeManagementProfile',
      scope: 'host',
      basePath: 'profile',
      path: '/management/profile',
      method: 'GET',
      authentication: 'owner',
      description:
        'Read one profile on this host in full for its owner: identity, voice, timezone, start settings, environment key names, persona text and a revision per editable section. Never environment values, bindings, secrets or paths.',
      parameters: [managementNameParameter],
      responses: {
        ...jsonApiResponses(ManagementDetailSchema),
        '400': { description: 'Invalid profile name.' },
        '404': { description: 'Unknown profile.' },
      },
    },
    {
      id: 'profile.editManagementProfile',
      scope: 'host',
      basePath: 'profile',
      path: '/management/profile',
      method: 'PUT',
      authentication: 'owner',
      description:
        'Save one eligible personal profile section at its expected revision, or several as `{ edits }`: every revision is checked first, and sections already written are put back if a later one fails. A batch answers `{ revisions }` by section.',
      parameters: [managementNameParameter],
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Union([EditProfileSchema, EditProfileBatchSchema]),
      },
      responses: {
        ...editResponses,
        ...jsonApiResponses(profileEditResult),
        '503': {
          description:
            'Profile storage unavailable. If org files were saved but publication failed, retry contains the saved file revisions. Resubmit the same edit values using those revisions.',
          contentType: 'application/json',
          schema: Type.Object({ error: Type.String(), retry: Type.Optional(profileEditResult) }),
        },
      },
    },
    {
      id: 'profile.managementStatus',
      scope: 'host',
      basePath: 'profile',
      path: '/management/status',
      method: 'GET',
      authentication: 'owner',
      description:
        // po-assistant-terminology: ignore - names the fenced `bot` wire field
        'The open sessions using one profile on this host: whether each is an assistant Calendar checks in on (`bot`), the epoch ms of its next check-in run (`nextCheckInAt`, which wakes the assistant only when no other event is due first), and of its next other Calendar event (`nextEventAt`).',
      parameters: [managementNameParameter],
      responses: {
        '200': { description: 'Open sessions of the profile.' },
        '400': { description: 'Invalid profile name.' },
        '404': { description: 'Unknown profile.' },
        '503': { description: 'Profile storage unavailable.' },
      },
    },
    {
      id: 'profile.deleteManagementProfile',
      scope: 'host',
      basePath: 'profile',
      path: '/management/profile',
      method: 'DELETE',
      authentication: 'owner',
      description:
        'Delete a personal profile Po discovered in its own folder, and its persona memory. Refused for the default and while an open chat uses it.',
      parameters: [managementNameParameter],
      responses: {
        '204': { description: 'Deleted.' },
        '400': { description: 'Invalid profile name.' },
        '403': { description: 'Profile is not a personal folder Po can delete.' },
        '404': { description: 'Unknown profile.' },
        '409': { description: 'Profile is the default or in use by an open chat.' },
        '500': { description: 'Profile deleted, but its memory could not be cleared.' },
        '503': { description: 'Profile storage unavailable.' },
      },
    },
    {
      id: 'profile.editManagementDefault',
      scope: 'host',
      basePath: 'profile',
      path: '/management/default',
      method: 'PUT',
      authentication: 'owner',
      description: 'Set or clear the personal default at the expected revision.',
      body: { required: true, contentType: 'application/json', schema: EditDefaultSchema },
      responses: editResponses,
    },
    {
      id: 'profile.listManagementMemory',
      scope: 'host',
      basePath: 'profile',
      path: '/management/memory',
      method: 'GET',
      authentication: 'owner',
      description:
        'Persona memory of one profile, newest first (`cursor` continues), or a full-text `query` search, or one whole entry by `id`.',
      parameters: [managementNameParameter],
      responses: { '200': { description: 'A page of entries, search hits, or one entry.' }, ...memoryResponses },
    },
    {
      id: 'profile.writeManagementMemory',
      scope: 'host',
      basePath: 'profile',
      path: '/management/memory',
      method: 'POST',
      authentication: 'owner',
      description: 'Create a persona memory entry, or replace one by id at its expected revision.',
      parameters: [managementNameParameter],
      body: { required: true, contentType: 'application/json', schema: MemoryWriteSchema },
      responses: { '200': { description: 'The saved entry.' }, ...memoryResponses },
    },
    {
      id: 'profile.forgetManagementMemory',
      scope: 'host',
      basePath: 'profile',
      path: '/management/memory',
      method: 'DELETE',
      authentication: 'owner',
      description: 'Forget one persona memory entry by `id` at its `revision`.',
      parameters: [managementNameParameter],
      responses: { '204': { description: 'Forgotten.' }, ...memoryResponses },
    },
    ...scriptRoutes('host', [
      'profile.listManagementScripts',
      'profile.promoteManagementScript',
      'profile.removeManagementScript',
    ]),
    {
      id: 'profile.workspaceManagement',
      scope: 'workspace',
      basePath: 'profile',
      path: '/management',
      method: 'GET',
      authentication: 'owner',
      description:
        'List the profiles this workspace offers for management, with where each came from, the effective default and whether it can be edited. Waits up to ten seconds for plugin sources.',
      responses: jsonApiResponses(ManagementCatalogSchema),
    },
    {
      id: 'profile.workspaceManagementProfile',
      scope: 'workspace',
      basePath: 'profile',
      path: '/management/profile',
      method: 'GET',
      authentication: 'owner',
      description:
        'Read one profile this workspace offers in full for its owner. Never environment values, bindings, secrets or paths.',
      parameters: [managementNameParameter],
      responses: {
        ...jsonApiResponses(ManagementDetailSchema),
        '400': { description: 'Invalid profile name.' },
        '404': { description: 'Unknown profile.' },
      },
    },
    {
      id: 'profile.workspaceManagementStatus',
      scope: 'workspace',
      basePath: 'profile',
      path: '/management/status',
      method: 'GET',
      authentication: 'owner',
      description:
        'The open sessions in this workspace using one profile it offers, in the same shape as the host status.',
      parameters: [managementNameParameter],
      responses: {
        '200': { description: 'Open sessions of the profile.' },
        '400': { description: 'Invalid profile name.' },
        '404': { description: 'Unknown profile.' },
        '503': { description: 'Profile storage unavailable.' },
      },
    },
    {
      id: 'profile.workspaceListManagementMemory',
      scope: 'workspace',
      basePath: 'profile',
      path: '/management/memory',
      method: 'GET',
      authentication: 'owner',
      description:
        'Persona memory of one profile this workspace offers, newest first (`cursor` continues), or a full-text `query` search, or one whole entry by `id`.',
      parameters: [managementNameParameter],
      responses: { '200': { description: 'A page of entries, search hits, or one entry.' }, ...memoryResponses },
    },
    {
      id: 'profile.workspaceWriteManagementMemory',
      scope: 'workspace',
      basePath: 'profile',
      path: '/management/memory',
      method: 'POST',
      authentication: 'owner',
      description:
        'Create a persona memory entry for a profile this workspace offers, or replace one by id at its expected revision.',
      parameters: [managementNameParameter],
      body: { required: true, contentType: 'application/json', schema: MemoryWriteSchema },
      responses: { '200': { description: 'The saved entry.' }, ...memoryResponses },
    },
    {
      id: 'profile.workspaceForgetManagementMemory',
      scope: 'workspace',
      basePath: 'profile',
      path: '/management/memory',
      method: 'DELETE',
      authentication: 'owner',
      description: 'Forget one persona memory entry of a profile this workspace offers, by `id` at its `revision`.',
      parameters: [managementNameParameter],
      responses: { '204': { description: 'Forgotten.' }, ...memoryResponses },
    },
    {
      id: 'profile.workspaceManagementPlaybook',
      scope: 'workspace',
      basePath: 'profile',
      path: MANAGEMENT_PLAYBOOK_PATH,
      method: 'GET',
      authentication: 'owner',
      description:
        'Read one shared playbook (`playbooks/<reference>.md` in this workspace) that the profile names with `@playbook:<reference>`.',
      parameters: [managementNameParameter, playbookReferenceParameter],
      responses: {
        ...jsonApiResponses(
          Type.Object({ reference: Type.String(), text: Type.String(), revision }, { additionalProperties: false }),
        ),
        ...playbookResponses,
      },
    },
    {
      id: 'profile.workspaceEditManagementPlaybook',
      scope: 'workspace',
      basePath: 'profile',
      path: MANAGEMENT_PLAYBOOK_PATH,
      method: 'PUT',
      authentication: 'owner',
      description:
        'Save an existing shared playbook the profile names, at the revision last read. Every profile that names it uses the new text.',
      parameters: [managementNameParameter, playbookReferenceParameter],
      body: { required: true, contentType: 'application/json', schema: PlaybookWriteSchema },
      responses: {
        ...jsonApiResponses(Type.Object({ revision }, { additionalProperties: false })),
        ...playbookResponses,
        '409': { description: 'Playbook changed since it was read.' },
      },
    },
    ...scriptRoutes('workspace', [
      'profile.workspaceListManagementScripts',
      'profile.workspacePromoteManagementScript',
      'profile.workspaceRemoveManagementScript',
    ]),
    {
      id: 'profile.profiles',
      scope: 'session',
      basePath: 'profile',
      path: '/profiles',
      method: 'GET',
      authentication: 'owner',
      description:
        'List profiles available to this session, as names and display data only. Waits up to ten seconds for plugin sources.',
      responses: jsonApiResponses(ProfileCatalogSchema),
    },
    {
      id: 'profile.select',
      scope: 'session',
      basePath: 'profile',
      path: '/current',
      method: 'PUT',
      authentication: 'owner',
      description: 'Request a profile or clear it with null. Pending switches return an ID and the applied profile.',
      body: { required: true, contentType: 'application/json', schema: ProfileSelectionSchema },
      responses: {
        ...jsonApiResponses(
          Type.Object({
            ...CurrentProfileSchema.properties,
            status: Type.Optional(Type.Literal('accepted')),
            id: Type.Optional(Type.String()),
          }),
        ),
        '400': { description: 'Invalid profile selection.' },
        '404': { description: 'Unknown profile.' },
        '503': { description: 'Sources or integration unavailable; never automatically replay this write.' },
      },
    },

    {
      id: 'profile.pick',
      scope: 'session',
      basePath: 'profile',
      path: '/pick',
      method: 'POST',
      authentication: 'owner',
      description: 'Submit a correlated session selection.',
      body: { required: true, contentType: 'application/json', schema: ProfilePickSchema },
      responses: jsonApiResponses(SessionPickResponse),
    },
  ],
  sockets: [],
  dynamic: [],
});
