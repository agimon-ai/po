import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit, type Context } from 'effect';

import { KEY_PATH_QUERY_PARAM, KEY_QUERY_PARAM } from '../../constants/settings';
import { SettingsRejected } from '../../dataTypes/configErrors';
import { routes } from '../../types/apiRoutes';
import type { ConfigPath } from '../../types/configPath';
import type {
  PresetOperation,
  PresetCreateRequest,
  PresetLayerRequest,
  PresetRenameRequest,
  PresetWriteRequest,
  SettingsRepository,
} from '../../types/settings';
import { repositoryPoConfigPath } from '../config';
import { configScopeOf } from '../configPolicy';
import { writePoConfigValuesAsync } from '../configWriter';
import { DEFAULT_IMAGE_MAX_DIMENSION, MIN_IMAGE_MAX_DIMENSION } from '../imageSettings';
import { readPiImageSettings, savePiImageSettingsAsync } from '../piConfig';
import { readPresetsView, withSettingsWrite, writePreset } from '../presets';
import {
  configView,
  describe,
  isRecord,
  parseSelectionWrite,
  parseWrite,
  pathFor,
  repositorySettingsView,
  selectionEdits,
  validateSelectionChanges,
} from '../settings';
import { repositorySettingsViewToWire, settingsConfigViewToWire } from '../settingsWire';

/** One declared route, as much of it as a comparison needs. */
type RouteSpec = { readonly method: string; readonly path: string };

function parseKeyPathParam(raw: string): readonly string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
  if (!parsed.every((part): part is string => typeof part === 'string' && part.length > 0)) return undefined;
  return parsed;
}

/**
 * Config handlers are bound to their mount. Request paths cannot choose a different repository.
 * Reads, writes and image settings all go through the host's FileSystem.
 */
export const createSettingsApi = (
  fs: FileSystem,
  invocation: Context.Service.Shape<typeof PoInvocation> | undefined,
  path: ConfigPath,
): PoApi => ({
  basePath: 'settings',
  start(context) {
    if (context.scope === 'session') throw new Error('Configuration settings require a host or workspace mount.');
    const { homeDirectory } = context;
    const requireHomeDirectory = (): string => {
      if (homeDirectory === undefined) {
        throw new Error('Settings API context.homeDirectory is required; inject HostRuntime.homeDirectory.');
      }
      return homeDirectory;
    };
    const environment = context.environment ?? {};
    const repository = (): SettingsRepository | undefined =>
      context.scope === 'workspace' && context.workspaceId && context.workspaceRoot
        ? {
            id: context.workspaceId,
            name: context.workspaceRoot.split('/').at(-1) ?? context.workspaceId,
            path: context.workspaceRoot,
            active: context.repositories?.().find((entry) => entry.id === context.workspaceId)?.active ?? false,
          }
        : undefined;
    const io = BACKGROUND_CONTEXT;
    const imageView = async () => ({
      ...(await readPiImageSettings(fs, io, requireHomeDirectory(), path)),
      minDimension: MIN_IMAGE_MAX_DIMENSION,
      maxAllowedDimension: DEFAULT_IMAGE_MAX_DIMENSION,
    });
    let closed = false;
    const dispatch = async (request: Request): Promise<Response> => {
      if (closed) return Response.json({ error: 'Configuration mount is closed.' }, { status: 503 });
      const url = new URL(request.url);
      /**
       * Whether this request addresses one declared route.
       *
       * The table owns both halves of the comparison, so the path this mount
       * answers and the path the client asks for cannot drift apart: there is
       * one spelling of each, in `src/types/apiRoutes`.
       */
      const addresses = (route: RouteSpec): boolean => url.pathname === route.path && request.method === route.method;
      const currentRepository = repository();
      if (addresses(routes.config)) {
        const keyPaths: (readonly string[])[] = [];
        for (const raw of url.searchParams.getAll(KEY_PATH_QUERY_PARAM)) {
          const parsed = parseKeyPathParam(raw);
          if (!parsed) return Response.json({ error: 'Invalid keyPath query parameter.' }, { status: 400 });
          keyPaths.push(parsed);
        }
        const keys: (string | readonly string[])[] = [...url.searchParams.getAll(KEY_QUERY_PARAM), ...keyPaths];
        return Response.json(settingsConfigViewToWire(await configView(path, fs, context, keys, io)));
      }
      if (addresses(routes.repositories)) return Response.json({ repositories: context.repositories?.() ?? [] });
      if (addresses(routes.repository)) {
        return currentRepository
          ? Response.json(
              repositorySettingsViewToWire(
                await repositorySettingsView(path, fs, currentRepository, requireHomeDirectory(), environment, io),
              ),
            )
          : Response.json({ error: 'Choose a workspace.' }, { status: 404 });
      }
      // One path, two methods, so the branch is on the path the pair share.
      if (url.pathname === routes.images.path && context.scope === 'host') {
        if (request.method === routes.images.method) return Response.json(await imageView());
        if (request.method === routes.saveImages.method) {
          const body: unknown = await request.json();
          if (
            !isRecord(body) ||
            (body.autoResize !== undefined && typeof body.autoResize !== 'boolean') ||
            (body.maxDimension !== undefined &&
              (typeof body.maxDimension !== 'number' || !Number.isFinite(body.maxDimension)))
          )
            return Response.json({ error: 'Invalid image settings.' }, { status: 400 });
          await savePiImageSettingsAsync(
            fs,
            {
              ...(typeof body.autoResize === 'boolean' ? { autoResize: body.autoResize } : {}),
              ...(typeof body.maxDimension === 'number' ? { maxDimension: body.maxDimension } : {}),
            },
            io,
            requireHomeDirectory(),
            path,
          );
          context.configurationChanged?.();
          return Response.json(await imageView());
        }
      }
      const presetOperations: readonly [RouteSpec, PresetOperation][] = [
        [routes.savePresets, 'default'],
        [routes.createPreset, 'create'],
        [routes.renamePreset, 'rename'],
        [routes.deletePreset, 'delete'],
        [routes.addPresetLayer, 'add-layer'],
        [routes.removePresetLayer, 'remove-layer'],
      ];
      const presetOperation = presetOperations.find(([route]) => addresses(route))?.[1];
      if (addresses(routes.presets) || presetOperation) {
        if (!homeDirectory) return Response.json({ error: 'Po has no home directory here.' }, { status: 503 });
        const root = currentRepository?.path;
        if (addresses(routes.presets))
          return Response.json(await readPresetsView(fs, homeDirectory, environment, root, path));
        const body: unknown = await request.json();
        if (!isRecord(body) || typeof body.expectedHash !== 'string')
          return Response.json({ error: 'A preset write needs the file hash it read.' }, { status: 400 });
        const scope = currentRepository ? `workspace:${currentRepository.id}` : 'host';
        if ((body.scope ?? (presetOperation === 'default' ? scope : undefined)) !== scope)
          return Response.json({ error: 'The write targets a different mount.' }, { status: 403 });
        if (presetOperation === 'add-layer' && Object.hasOwn(body, 'definition'))
          return Response.json({ error: 'Layer definitions are server-owned.' }, { status: 400 });
        const name = presetOperation === 'default' ? body.defaultPreset : body.name;
        if (body.expectedHostHash !== undefined && typeof body.expectedHostHash !== 'string')
          return Response.json({ error: 'Invalid host preset hash.' }, { status: 400 });
        const defaultAdd =
          presetOperation === 'add-layer' && body.expectedHostHash === undefined && (name === undefined || name === '');
        if (!defaultAdd && (typeof name !== 'string' || !name.trim()))
          return Response.json({ error: 'Choose a preset.' }, { status: 400 });
        if (
          presetOperation === 'create' &&
          ((body.description !== undefined && typeof body.description !== 'string') ||
            (body.layers !== undefined &&
              (!Array.isArray(body.layers) || body.layers.some((layer) => typeof layer !== 'string' || !layer.trim()))))
        )
          return Response.json({ error: 'A preset needs a text description and a layer list.' }, { status: 400 });
        if (presetOperation === 'rename' && (typeof body.newName !== 'string' || !body.newName.trim()))
          return Response.json({ error: 'Choose a new preset name.' }, { status: 400 });
        if (
          (presetOperation === 'add-layer' || presetOperation === 'remove-layer') &&
          (typeof body.layer !== 'string' || !body.layer.trim())
        )
          return Response.json({ error: 'Choose a layer reference.' }, { status: 400 });
        const input = {
          ...body,
          scope,
          name: typeof name === 'string' ? name.trim() : '',
          ...(typeof body.layer === 'string' ? { layer: body.layer.trim() } : {}),
          ...(typeof body.newName === 'string' ? { newName: body.newName.trim() } : {}),
          // The Plugins page asks only for a name; the presets file needs every preset described.
          ...(presetOperation === 'create' && !(typeof body.description === 'string' && body.description.trim())
            ? { description: 'Your own group of plugins.' }
            : {}),
        } as PresetWriteRequest | PresetCreateRequest | PresetRenameRequest | PresetLayerRequest;
        const result = await writePreset(
          fs,
          homeDirectory,
          environment,
          presetOperation!,
          input,
          root,
          context.repositories?.() ?? [],
          path,
        );
        if ('error' in result)
          return result.conflict
            ? Response.json({ error: result.error, hash: result.conflict.hash }, { status: 409 })
            : Response.json(result, { status: 422 });
        context.configurationChanged?.();
        return Response.json(result);
      }
      if (addresses(routes.selection)) {
        const body = parseSelectionWrite(await request.json());
        if (!body)
          return Response.json({ error: 'A selection write needs typed changes and a file hash.' }, { status: 400 });
        if (!currentRepository || body.repositoryId !== currentRepository.id)
          return Response.json({ error: 'Workspace not found in this mount.' }, { status: 404 });
        const before = await repositorySettingsView(
          path,
          fs,
          currentRepository,
          requireHomeDirectory(),
          environment,
          io,
        );
        if (before.hash !== body.expectedHash)
          return Response.json(
            { error: 'The repository config changed since it was read.', hash: before.hash },
            { status: 409 },
          );
        const invalid = validateSelectionChanges(before, body.changes);
        if (invalid) return Response.json({ error: invalid }, { status: 422 });
        await writePoConfigValuesAsync(
          fs,
          repositoryPoConfigPath(currentRepository.path, environment, path),
          selectionEdits(body.changes),
          io,
          { path, scope: 'repository' },
        );
        context.configurationChanged?.();
        return Response.json(
          repositorySettingsViewToWire(
            await repositorySettingsView(path, fs, currentRepository, requireHomeDirectory(), environment, io),
          ),
        );
      }
      if (addresses(routes.value)) {
        const input: unknown = await request.json();
        if (typeof input === 'object' && input !== null && 'scope' in input && input.scope === 'global')
          return Response.json(
            { error: "The 'global' scope was renamed to 'host'. Update this client." },
            { status: 400 },
          );
        const body = parseWrite(input);
        if (!body)
          return Response.json({ error: 'A save requires a scope, key, value and file hash.' }, { status: 400 });
        const scope = context.scope === 'host' ? 'host' : 'repository';
        if (body.scope !== scope || (scope === 'repository' && body.repoRoot !== currentRepository?.path))
          return Response.json({ error: 'The write targets a different mount.' }, { status: 403 });
        if (
          body.edits.some((edit) => {
            const allowed = configScopeOf(edit.keyPath);
            return allowed !== 'both' && allowed !== scope;
          })
        )
          return Response.json({ error: 'This key cannot be set at this scope.' }, { status: 409 });
        const before = await configView(path, fs, context, [], io);
        if (before.hashes[scope] !== body.expectedHash)
          return Response.json(
            { error: 'The config changed since it was read.', hash: before.hashes[scope] },
            { status: 409 },
          );
        const target = pathFor(path, scope, currentRepository?.path ?? '', requireHomeDirectory(), environment);
        await writePoConfigValuesAsync(
          fs,
          target,
          body.edits.map(({ keyPath, value }) => ({ keyPath, ...(value === null ? {} : { value }) })),
          io,
          { path, scope },
        );
        context.configurationChanged?.();
        return Response.json(
          settingsConfigViewToWire(
            await configView(
              path,
              fs,
              context,
              body.edits.map((edit) => edit.keyPath),
              io,
            ),
          ),
        );
      }
      return Response.json({ error: 'Configuration route not found.' }, { status: 404 });
    };
    const guarded = async (request: Request): Promise<Response> => {
      try {
        return await dispatch(request);
      } catch (error) {
        return Response.json({ error: describe(error) }, { status: error instanceof SyntaxError ? 400 : 422 });
      }
    };
    const serve = async (request: Request): Promise<Response> => {
      if (invocation === undefined) return guarded(request);
      const exit = await invocation.runExit(
        Effect.gen(function* () {
          let outcome!: Exit.Exit<Response, SettingsRejected>;
          yield* Effect.promise(() => guarded(request)).pipe(
            Effect.filterOrFail(
              (response) => response.ok,
              (response) => new SettingsRejected({ response }),
            ),
            // A dispatched write must settle before another request can acquire the write lock.
            Effect.uninterruptible,
            Effect.exit,
            Effect.flatMap((exit) => {
              outcome = exit;
              return Effect.annotateCurrentSpan('config.outcome', Exit.isSuccess(exit) ? 'success' : 'failure');
            }),
            Effect.withSpan('po_config.settings', {}, { captureStackTrace: false }),
          );
          return yield* outcome;
        }),
      );
      if (Exit.isSuccess(exit)) return exit.value;
      const [reason] = exit.cause.reasons;
      if (exit.cause.reasons.length === 1 && reason && Cause.isFailReason(reason)) return reason.error.response;
      if (Cause.hasInterruptsOnly(exit.cause))
        return Response.json({ error: 'Configuration mount is closed.' }, { status: 503 });
      return Response.json({ error: 'Configuration request failed.' }, { status: 422 });
    };
    return {
      fetch(request) {
        if (request.method === 'GET' || request.method === 'HEAD') return serve(request);
        return withSettingsWrite(() => serve(request));
      },
      close() {
        closed = true;
      },
    };
  },
});
