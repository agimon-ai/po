import type { PoConfigContext } from '@agimon-ai/po-config';
import { readPresetsConfig, readPackageConfigurations } from '@agimon-ai/po-config/presets';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Cache, Effect } from 'effect';
import { Check } from 'typebox/value';

import { CodemodeOperationError } from '../../dataTypes/CodemodeOperationError';
import { CODEMODE_PACKAGE, CodemodePackageConfigSchema, type CodemodePackageConfig } from '../../schemas/packageConfig';
import type { LlmConfigOptions } from './type';

export const PO_CODEMODE_LLM_CONFIG_SERVICE = 'po/codemode-llm-config';

/** Session policy is loaded once per immutable Po config snapshot, including failed loads. */
export class LlmConfigService {
  private snapshot?: () => PoConfigContext;
  private readonly loads = new WeakMap<
    PoConfigContext,
    Promise<Cache.Cache<PoConfigContext, CodemodePackageConfig, CodemodeOperationError>>
  >();

  constructor(private readonly io: LlmConfigOptions) {}

  bind(snapshot: () => PoConfigContext): () => void {
    this.snapshot = snapshot;
    return () => {
      if (this.snapshot === snapshot) this.snapshot = undefined;
    };
  }

  async current(): Promise<CodemodePackageConfig> {
    if (!this.snapshot) return {};
    const snapshot = this.snapshot();
    let load = this.loads.get(snapshot);
    if (!load) {
      // Weak ownership preserves revisited snapshots without retaining obsolete ones.
      load = this.io.run(
        Cache.make({
          capacity: 1,
          lookup: (key: PoConfigContext) =>
            Effect.tryPromise({
              try: () => this.load(key),
              catch: (cause) => new CodemodeOperationError({ cause }),
            }),
        }),
      );
      this.loads.set(snapshot, load);
    }
    return this.io.run(Cache.get(await load, snapshot)).catch((error: unknown) => {
      throw error instanceof CodemodeOperationError ? error.cause : error;
    });
  }

  private async load(snapshot: PoConfigContext): Promise<CodemodePackageConfig> {
    if (!snapshot.harness.root) return {};
    const { environment, homeDirectory, path } = this.io;
    const fs = this.io.fs();
    if (!fs || !homeDirectory) throw new Error('Code mode LLM configuration requires host filesystem and home.');
    const modes = await readPresetsConfig(fs, snapshot.harness.root, BACKGROUND_CONTEXT, {
      environment,
      homeDirectory,
      path,
    });
    const configurations = await readPackageConfigurations(
      fs,
      modes,
      [...snapshot.harness.layers],
      CODEMODE_PACKAGE,
      BACKGROUND_CONTEXT,
      path,
    );
    let merged: CodemodePackageConfig = {};
    for (const entry of configurations) {
      if (!Check(CodemodePackageConfigSchema, entry.config)) {
        throw new TypeError(
          'Invalid code mode package configuration: llmModel must be provider/modelId and deniedImports must be valid node: specifiers.',
        );
      }
      merged = { ...merged, ...entry.config };
    }
    return merged;
  }
}

/** The session's code-mode package policy (LLM defaults and denied imports), bound by the session root. */
export const PO_CODEMODE_LLM_CONFIG_CONTRACT = defineServiceContract<LlmConfigService>()(
  PO_CODEMODE_LLM_CONFIG_SERVICE,
  {
    scope: 'session',
    description: 'Read the code-mode package policy (LLM defaults, denied imports) loaded from the session Po config.',
  },
);
