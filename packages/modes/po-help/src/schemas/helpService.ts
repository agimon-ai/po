import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { type Static, Type } from 'typebox';
import { Check, Errors } from 'typebox/value';

import { PoHelpError } from '../dataTypes/poHelpError';

/** Provider-owned service for the live Help catalog. */
export const PO_HELP_SERVICE = 'po/help';

export const PO_HELP_MAX_CONTRIBUTORS = 32;
export const PO_HELP_MAX_SKILLS = 64;
export const PO_HELP_MAX_DIAGNOSTICS = 64;
export const PO_HELP_MAX_DESCRIPTION_LENGTH = 512;
export const PO_HELP_MAX_DIAGNOSTIC_LENGTH = 512;

const MAX_SOURCE_LENGTH = 128;
const MAX_SKILL_NAME_LENGTH = 64;
const MAX_MODULE_URL_LENGTH = 4_096;
const MAX_IDENTIFIER_LENGTH = 256;

export const PO_HELP_ERROR_CODE = {
  contributorLimit: 'HELP_CONTRIBUTOR_LIMIT',
  disposed: 'HELP_DISPOSED',
  duplicateSkill: 'HELP_DUPLICATE_SKILL',
  inactiveSnapshot: 'HELP_INACTIVE_SNAPSHOT',
  invalidContribution: 'HELP_INVALID_CONTRIBUTION',
  invalidGeneration: 'HELP_INVALID_GENERATION',
  invalidSnapshot: 'HELP_INVALID_SNAPSHOT',
} as const;

export type PoHelpErrorCode = (typeof PO_HELP_ERROR_CODE)[keyof typeof PO_HELP_ERROR_CODE];

export const PoHelpSourceSchema = Type.String({
  minLength: 1,
  maxLength: MAX_SOURCE_LENGTH,
  pattern: '^[A-Za-z0-9@][A-Za-z0-9@/._:-]*$',
});

export const PoHelpSkillNameSchema = Type.String({
  minLength: 1,
  maxLength: MAX_SKILL_NAME_LENGTH,
  pattern: '^[a-z0-9][a-z0-9-]*$',
});

export const PoHelpSkillDescriptorSchema = Type.Object(
  {
    name: PoHelpSkillNameSchema,
    description: Type.String({ minLength: 1, maxLength: PO_HELP_MAX_DESCRIPTION_LENGTH }),
  },
  { additionalProperties: false },
);
export type PoHelpSkillDescriptor = Static<typeof PoHelpSkillDescriptorSchema>;

export const PoHelpContributionSchema = Type.Object(
  {
    source: PoHelpSourceSchema,
    moduleUrl: Type.String({ minLength: 1, maxLength: MAX_MODULE_URL_LENGTH }),
    skills: Type.Array(PoHelpSkillDescriptorSchema, { minItems: 1, maxItems: PO_HELP_MAX_SKILLS }),
  },
  { additionalProperties: false },
);
export type PoHelpContribution = Static<typeof PoHelpContributionSchema>;

const GenerationSchema = Type.String({ minLength: 1, maxLength: MAX_IDENTIFIER_LENGTH });

export const PoHelpActivationSchema = Type.Union([
  Type.Literal('inactive'),
  Type.Literal('activating'),
  Type.Literal('active'),
  Type.Literal('degraded'),
]);
export type PoHelpActivation = Static<typeof PoHelpActivationSchema>;

export const PoHelpSkillSchema = Type.Object(
  {
    source: PoHelpSourceSchema,
    name: PoHelpSkillNameSchema,
    description: Type.String({ minLength: 1, maxLength: PO_HELP_MAX_DESCRIPTION_LENGTH }),
    filePath: Type.String({ minLength: 1, maxLength: MAX_MODULE_URL_LENGTH }),
    baseDir: Type.String({ minLength: 1, maxLength: MAX_MODULE_URL_LENGTH }),
  },
  { additionalProperties: false },
);
export type PoHelpSkill = Static<typeof PoHelpSkillSchema>;

export const PoHelpDiagnosticSchema = Type.Object(
  {
    source: Type.Optional(PoHelpSourceSchema),
    code: Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Z0-9_]+$' }),
    message: Type.String({ minLength: 1, maxLength: PO_HELP_MAX_DIAGNOSTIC_LENGTH }),
  },
  { additionalProperties: false },
);
export type PoHelpDiagnostic = Static<typeof PoHelpDiagnosticSchema>;

export const PoHelpSnapshotSchema = Type.Object(
  {
    hostGeneration: GenerationSchema,
    revision: Type.Integer({ minimum: 0 }),
    activation: PoHelpActivationSchema,
    skills: Type.Array(PoHelpSkillSchema, { maxItems: PO_HELP_MAX_SKILLS }),
    diagnostics: Type.Array(PoHelpDiagnosticSchema, { maxItems: PO_HELP_MAX_DIAGNOSTICS }),
  },
  { additionalProperties: false },
);
export type PoHelpSnapshot = Static<typeof PoHelpSnapshotSchema>;

export interface PoHelpSnapshotDraft {
  readonly activation: PoHelpActivation;
  readonly skills: readonly PoHelpSkill[];
  readonly diagnostics: readonly PoHelpDiagnostic[];
}

export interface PoHelpContributionHandle {
  readonly source: string;
  readonly generation: string;
  dispose(): void;
}

/** Direct, session-local registrar and query surface owned by po-help. */
export interface PoHelpService {
  readonly generation: string;
  register(contribution: PoHelpContribution): PoHelpContributionHandle;
  listContributions(): readonly PoHelpContribution[];
  subscribeContributions(listener: (contributions: readonly PoHelpContribution[]) => void): () => void;
  getSnapshot(): PoHelpSnapshot;
  publish(snapshot: PoHelpSnapshotDraft): PoHelpSnapshot;
  subscribeSnapshot(listener: (snapshot: PoHelpSnapshot) => void): () => void;
  /** Bind the skill consumer's accepted file paths, without duplicating its inventory. */
  bindSkillInventory(read: () => Promise<readonly string[] | undefined>): () => void;
  /** Accepted Help skills, or undefined while the consumer is absent, discovering, or superseded. */
  inspectSkills(): Promise<readonly PoHelpSkill[] | undefined>;
  dispose(): void;
}

// No provider binds po/help yet; session scope inferred from createPoHelpService, which builds one per session.
export const PO_HELP_CONTRACT = defineServiceContract<PoHelpService>()(PO_HELP_SERVICE, {
  scope: 'session',
  description: 'Register and read the live Help catalog of skills and diagnostic tools for a session.',
});

interface RegisteredContribution {
  readonly token: symbol;
  readonly generation: string;
  readonly contribution: PoHelpContribution;
}

function schemaFailure(schema: typeof PoHelpContributionSchema | typeof PoHelpSnapshotSchema, value: unknown): string {
  const [first] = Errors(schema, value);
  return first ? ` at ${first.instancePath || '/'}: ${first.message}` : '';
}

function cloneContribution(contribution: PoHelpContribution): PoHelpContribution {
  return {
    source: contribution.source,
    moduleUrl: contribution.moduleUrl,
    skills: contribution.skills.map((skill) => ({ ...skill })),
  };
}

function cloneSnapshot(snapshot: PoHelpSnapshot): PoHelpSnapshot {
  return {
    ...snapshot,
    skills: snapshot.skills.map((skill) => ({ ...skill })),
    diagnostics: snapshot.diagnostics.map((diagnostic) => ({ ...diagnostic })),
  };
}

function validateContribution(contribution: PoHelpContribution): PoHelpContribution {
  if (!Check(PoHelpContributionSchema, contribution)) {
    throw new PoHelpError({
      code: PO_HELP_ERROR_CODE.invalidContribution,
      message: `Invalid Help contribution${schemaFailure(PoHelpContributionSchema, contribution)}.`,
    });
  }
  const names = new Set<string>();
  for (const skill of contribution.skills) {
    if (names.has(skill.name)) {
      throw new PoHelpError({
        code: PO_HELP_ERROR_CODE.duplicateSkill,
        message: `Help contribution '${contribution.source}' declares duplicate skill '${skill.name}'.`,
      });
    }
    names.add(skill.name);
  }
  return cloneContribution(contribution);
}

/** Creates the provider-owned Help service value for one session. */
export function createPoHelpService(generation: string): PoHelpService {
  if (!Check(GenerationSchema, generation)) {
    throw new PoHelpError({
      code: PO_HELP_ERROR_CODE.invalidGeneration,
      message: 'Po Help requires a valid generation.',
    });
  }

  const contributions = new Map<string, RegisteredContribution>();
  const contributionListeners = new Set<(value: readonly PoHelpContribution[]) => void>();
  const snapshotListeners = new Set<(value: PoHelpSnapshot) => void>();
  let registrationSequence = 0;
  let disposed = false;
  let skillInventory: { token: symbol; read: () => Promise<readonly string[] | undefined> } | undefined;
  let snapshot: PoHelpSnapshot = {
    hostGeneration: generation,
    revision: 0,
    activation: 'inactive',
    skills: [],
    diagnostics: [],
  };

  const ensureActive = (): void => {
    if (disposed)
      throw new PoHelpError({ code: PO_HELP_ERROR_CODE.disposed, message: 'The Po Help service is disposed.' });
  };
  const list = (): readonly PoHelpContribution[] =>
    [...contributions.values()]
      .map(({ contribution }) => cloneContribution(contribution))
      .sort((left, right) => left.source.localeCompare(right.source));
  const notifyContributions = (): void => {
    const value = list();
    for (const listener of contributionListeners) listener(value);
  };

  const service: PoHelpService = {
    generation,
    register(contribution) {
      ensureActive();
      const validated = validateContribution(contribution);
      if (!contributions.has(validated.source) && contributions.size >= PO_HELP_MAX_CONTRIBUTORS) {
        throw new PoHelpError({
          code: PO_HELP_ERROR_CODE.contributorLimit,
          message: `Help accepts at most ${PO_HELP_MAX_CONTRIBUTORS} contributors.`,
        });
      }
      registrationSequence += 1;
      const token = Symbol(validated.source);
      const registrationGeneration = `${generation}:help:${registrationSequence}`;
      contributions.set(validated.source, {
        token,
        generation: registrationGeneration,
        contribution: validated,
      });
      notifyContributions();
      let registrationDisposed = false;
      return Object.freeze({
        source: validated.source,
        generation: registrationGeneration,
        dispose() {
          if (registrationDisposed) return;
          registrationDisposed = true;
          if (contributions.get(validated.source)?.token !== token) return;
          contributions.delete(validated.source);
          notifyContributions();
        },
      });
    },
    listContributions: list,
    subscribeContributions(listener) {
      ensureActive();
      contributionListeners.add(listener);
      return () => contributionListeners.delete(listener);
    },
    getSnapshot: () => cloneSnapshot(snapshot),
    publish(draft) {
      ensureActive();
      if (draft.activation === 'inactive' && draft.skills.length > 0) {
        throw new PoHelpError({
          code: PO_HELP_ERROR_CODE.inactiveSnapshot,
          message: 'Inactive Help snapshots cannot expose skills.',
        });
      }
      const next: PoHelpSnapshot = {
        hostGeneration: generation,
        revision: snapshot.revision + 1,
        activation: draft.activation,
        skills: draft.skills.map((skill) => ({ ...skill })),
        diagnostics: draft.diagnostics.map((diagnostic) => ({ ...diagnostic })),
      };
      if (!Check(PoHelpSnapshotSchema, next)) {
        throw new PoHelpError({
          code: PO_HELP_ERROR_CODE.invalidSnapshot,
          message: `Invalid Help snapshot${schemaFailure(PoHelpSnapshotSchema, next)}.`,
        });
      }
      snapshot = next;
      const published = cloneSnapshot(snapshot);
      for (const listener of snapshotListeners) listener(cloneSnapshot(published));
      return published;
    },
    subscribeSnapshot(listener) {
      ensureActive();
      snapshotListeners.add(listener);
      return () => snapshotListeners.delete(listener);
    },
    bindSkillInventory(read) {
      ensureActive();
      const token = Symbol('help-skill-inventory');
      skillInventory = { token, read };
      return () => {
        if (skillInventory?.token === token) skillInventory = undefined;
      };
    },
    async inspectSkills() {
      if (disposed) return undefined;
      if (snapshot.activation === 'inactive') return [];
      const reader = skillInventory;
      if (!reader) return undefined;
      const revision = snapshot.revision;
      const paths = await reader.read();
      if (disposed || reader !== skillInventory || revision !== snapshot.revision || paths === undefined)
        return undefined;
      const accepted = new Set(paths);
      return snapshot.skills.filter((skill) => accepted.has(skill.filePath)).map((skill) => ({ ...skill }));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      skillInventory = undefined;
      contributions.clear();
      contributionListeners.clear();
      snapshotListeners.clear();
    },
  };
  return Object.freeze(service);
}
