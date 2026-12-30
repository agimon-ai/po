import { readPresetsConfig, resolveLayers } from '@agimon-ai/po-config/presets';
import { type PoHeadlessCommand, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, type Context, Effect, Exit, type Path } from 'effect';

import { PresetPreparationFailure } from '../../../../../dataTypes/presetServerCommandErrors';
import { PRESET_COMMAND, presetOptionLabel } from '../../../../../services/presetText';

export function createPresetServerCommand(
  path: Path.Path,
  host: PoHeadlessHostService,
  fs: FileSystem,
  invocation: Context.Service.Shape<typeof PoInvocation>,
  homeDirectory: string,
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (
    _key,
    fallback,
    vars,
  ) => formatMessage(fallback, vars),
): PoHeadlessCommand {
  return {
    name: PRESET_COMMAND,
    description: 'Show or change the active Po preset.',
    async execute(args, execution) {
      const operation = Effect.gen(prepare);
      const exit = await invocation.runExit(
        Effect.gen(function* () {
          let outcome: Exit.Exit<Effect.Success<typeof operation>, PresetPreparationFailure> | undefined;
          // The span ends with void, never the operation's value or error.
          yield* Effect.gen(function* () {
            outcome = yield* Effect.exit(operation);
            yield* Effect.annotateCurrentSpan('outcome', Exit.isSuccess(outcome) ? 'success' : 'failure');
          }).pipe(Effect.withSpan('po_preset.prepare_selection', {}, { captureStackTrace: false }));
          return yield* outcome!;
        }),
      );
      if (Exit.isFailure(exit)) {
        const failure = Cause.squash(exit.cause);
        const cause = failure instanceof PresetPreparationFailure ? failure.cause : failure;
        throw cause instanceof Error ? cause : new Error('Preset preparation failed.', { cause });
      }
      const requested = exit.value;
      // Applying a selection can retire this very generation. Do not wait on it inside the retiring fiber.
      if (requested !== undefined) {
        const change = { axis: 'preset' as const, preset: requested };
        if (!execution.session?.settingsSwitch) return host.changeSelection(change);
        await host.changeSelection(change, {
          async validate(signal) {
            const io = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
            const config = await readPresetsConfig(fs, execution.repoRoot, io, {
              path,
              homeDirectory,
              environment: execution.environment,
            });
            resolveLayers(config, requested);
          },
        });
      }

      function* prepare() {
        const asError = (cause: unknown) => new PresetPreparationFailure({ cause });
        const config = yield* Effect.tryPromise({
          try: (signal) =>
            readPresetsConfig(fs, execution.repoRoot, withAbortSignal(signal, BACKGROUND_CONTEXT), {
              path,
              homeDirectory,
              environment: execution.environment,
            }),
          catch: asError,
        });
        let requested = args.trim();
        if (!requested) {
          const selected = yield* Effect.tryPromise({
            try: async () =>
              execution.client.request({
                kind: 'select',
                title: t('preset.command.pickerTitle', 'Preset (current: {preset})', {
                  preset: execution.selection.preset,
                }),
                options: Object.keys(config.preset).map((name) => ({
                  label: config.preset[name]?.layers.length
                    ? presetOptionLabel(name, config.preset[name]?.layers ?? [], execution.selection.preset)
                    : `${name === execution.selection.preset ? '[x]' : '[ ]'} ${name}: ${t('preset.command.coreOnly', 'core only')}`,
                  value: name,
                })),
              }),
            catch: asError,
          });
          if (typeof selected !== 'string' || !selected) return;
          requested = selected;
        }
        // Reject invalid command input before requesting a capability transition.
        yield* Effect.try({ try: () => resolveLayers(config, requested), catch: asError });
        if (requested === execution.selection.preset && !execution.session?.settingsSwitch?.hasActive?.()) return;
        return requested;
      }
    },
  };
}
