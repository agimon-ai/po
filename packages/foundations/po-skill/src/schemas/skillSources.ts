import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Type } from 'typebox';
import { Check, Errors } from 'typebox/value';

/** Provider-owned service for live skill-directory contributions. */
export const PO_SKILL_SOURCES_SERVICE = 'po/skill-sources';

const MAX_GENERATION_LENGTH = 256;

export const SkillSourceNameSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: '^[A-Za-z0-9@][A-Za-z0-9@/._:-]*$',
});

export const SkillSourceContributionSchema = Type.Object(
  {
    source: SkillSourceNameSchema,
    /** Absolute directories, the same ones the source hands `resources_discover`. */
    directories: Type.Array(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);

export interface SkillSourceContribution {
  readonly source: string;
  readonly directories: readonly string[];
}

export interface SkillSourceContributionHandle {
  readonly source: string;
  readonly generation: string;
  dispose(): void;
}

/** Direct registrar/query/subscription seam owned by po-skill. */
export interface PoSkillSourcesService {
  readonly generation: string;
  register(contribution: SkillSourceContribution): SkillSourceContributionHandle;
  list(): readonly SkillSourceContribution[];
  subscribe(listener: (contributions: readonly SkillSourceContribution[]) => void): () => void;
  dispose(): void;
}

// No provider binds po/skill-sources yet; session scope inferred from createPoSkillSourcesService, which builds one per session.
export const PO_SKILL_SOURCES_CONTRACT = defineServiceContract<PoSkillSourcesService>()(PO_SKILL_SOURCES_SERVICE, {
  scope: 'session',
  description: 'Contribute live skill directories that a session discovers skills from.',
});

interface RegisteredSkillSource {
  readonly token: symbol;
  readonly contribution: SkillSourceContribution;
}

function cloneContribution(contribution: SkillSourceContribution): SkillSourceContribution {
  return { source: contribution.source, directories: [...contribution.directories] };
}

function validateContribution(contribution: SkillSourceContribution): SkillSourceContribution {
  if (Check(SkillSourceContributionSchema, contribution)) return cloneContribution(contribution);
  const [first] = Errors(SkillSourceContributionSchema, contribution);
  throw new TypeError(
    `Invalid Po skill-source contribution${first ? ` at ${first.instancePath || '/'}: ${first.message}` : ''}.`,
  );
}

/** Creates the provider-owned skill-source registry for one session. */
export function createPoSkillSourcesService(generation: string): PoSkillSourcesService {
  if (generation.length === 0 || generation.length > MAX_GENERATION_LENGTH) {
    throw new TypeError('Po skill sources require a valid generation.');
  }

  const registrations = new Map<string, RegisteredSkillSource>();
  const listeners = new Set<(contributions: readonly SkillSourceContribution[]) => void>();
  let sequence = 0;
  let disposed = false;

  const ensureActive = (): void => {
    if (disposed) throw new Error('The Po skill-sources service is disposed.');
  };
  const list = (): readonly SkillSourceContribution[] =>
    [...registrations.values()]
      .map(({ contribution }) => cloneContribution(contribution))
      .sort((left, right) => left.source.localeCompare(right.source));
  const notify = (): void => {
    const contributions = list();
    for (const listener of listeners) listener(contributions);
  };

  const service: PoSkillSourcesService = {
    generation,
    register(contribution) {
      ensureActive();
      const validated = validateContribution(contribution);
      sequence += 1;
      const token = Symbol(validated.source);
      const registrationGeneration = `${generation}:skill-source:${sequence}`;
      registrations.set(validated.source, { token, contribution: validated });
      notify();
      let registrationDisposed = false;
      return Object.freeze({
        source: validated.source,
        generation: registrationGeneration,
        dispose() {
          if (registrationDisposed) return;
          registrationDisposed = true;
          if (registrations.get(validated.source)?.token !== token) return;
          registrations.delete(validated.source);
          notify();
        },
      });
    },
    list,
    subscribe(listener) {
      ensureActive();
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      registrations.clear();
      listeners.clear();
    },
  };
  return Object.freeze(service);
}
