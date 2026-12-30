import { Context, Effect, Layer, ManagedRuntime, Option } from 'effect';
import { type DesignSystemConfig, StyleSystemConfigLoader } from '../config';
import { AppComponentsService } from '../services/AppComponentsService';
import { DEFAULT_APP_COMPONENTS_CONFIG } from '../services/AppComponentsService/types';
import type { BaseBundlerService } from '../services/BundlerService';
import { ComponentRendererService } from '../services/ComponentRendererService';
import { CSSClassesServiceFactory } from '../services/CssClasses/CSSClassesServiceFactory';
import { GetUiComponentService } from '../services/GetUiComponentService';
import { DEFAULT_GET_UI_COMPONENT_CONFIG } from '../services/GetUiComponentService/types';
import {
  makeStyleSystemHostLayer,
  StyleSystemFileSystem,
  StyleSystemOs,
  StyleSystemPath,
  type StyleSystemHost,
  type StyleSystemHostTag,
} from '../services/host';
import { StoriesIndexService } from '../services/StoriesIndexService';
import { ThemeServiceFactory } from '../services/ThemeService/ThemeServiceFactory';
import { GetCSSClassesTool } from '../tools/GetCSSClassesTool';
import { GetComponentVisualTool } from '../tools/GetComponentVisualTool';
import { ListAppComponentsTool } from '../tools/ListAppComponentsTool';
import { ListSharedComponentsTool } from '../tools/ListSharedComponentsTool';
import { ListThemesTool } from '../tools/ListThemesTool';
import type { ScreenshotOptions } from '../utils/screenshot';
import { STYLE_SYSTEM_TYPES } from './types';

export { STYLE_SYSTEM_TYPES } from './types';

export interface StyleSystemModuleOptions {
  /** Explicit checkout for a long-lived host; omitted keeps standalone discovery. */
  workspaceRoot?: string;
  /** Explicit host filesystem/path/os adapter supplied by the composition root. */
  host?: StyleSystemHost;
  defaultThemePath?: string;
  bundlerFactory?: (config: DesignSystemConfig) => BaseBundlerService;
  temporaryDirectory?: string;
  /** A browser a long-lived host keeps warm across renders; one-shot CLI runs leave it unset. */
  sharedBrowser?: ScreenshotOptions['sharedBrowser'];
  /** A host renderer such as Po Desktop's Electron; preferred over the browser when set. */
  capturePage?: ScreenshotOptions['capturePage'];
}

/** Binding overrides keyed by STYLE_SYSTEM_TYPES symbol, applied before the graph is built. */
export class StyleSystemOverrides extends Context.Reference<ReadonlyMap<symbol, unknown>>('StyleSystem/Overrides', {
  defaultValue: () => new Map(),
}) {}

/** Every resolvable binding, keyed by STYLE_SYSTEM_TYPES symbol. Transient entries are thunks. */
export interface StyleSystemGraph {
  readonly singletons: ReadonlyMap<symbol, unknown>;
  readonly transients: ReadonlyMap<symbol, () => unknown>;
}

export class StyleSystemServices extends Context.Service<StyleSystemServices, StyleSystemGraph>()(
  'StyleSystem/Services',
) {}

/** Builds the style-system object graph as an Effect layer (explicit constructor wiring). */
export function createStyleSystemModule(optionsInput: StyleSystemModuleOptions = {}): Layer.Layer<StyleSystemServices> {
  return Layer.effect(
    StyleSystemServices,
    Effect.gen(function* () {
      const overrides = yield* StyleSystemOverrides;
      const T = STYLE_SYSTEM_TYPES;
      const pick = <V>(id: symbol, fallback: () => V): V => (overrides.has(id) ? (overrides.get(id) as V) : fallback());
      const { workspaceRoot } = optionsInput;
      const fsOpt = yield* Effect.serviceOption(StyleSystemFileSystem);
      const pathOpt = yield* Effect.serviceOption(StyleSystemPath);
      const osOpt = yield* Effect.serviceOption(StyleSystemOs);
      const layerHost: StyleSystemHost | undefined =
        Option.isSome(fsOpt) && Option.isSome(pathOpt) && Option.isSome(osOpt)
          ? { fs: fsOpt.value, path: pathOpt.value, os: osOpt.value }
          : undefined;
      const host = pick(T.StyleSystemHost, () => optionsInput.host ?? layerHost);

      // One loader belongs to this graph, never another session's checkout.
      const configLoader = pick(
        T.StyleSystemConfigLoader,
        () => new StyleSystemConfigLoader(workspaceRoot, undefined, host),
      );
      const defaultThemePath = pick(T.DefaultThemePath, () => optionsInput.defaultThemePath);
      const getUiConfig = pick(T.GetUiComponentServiceConfig, () => DEFAULT_GET_UI_COMPONENT_CONFIG);
      const appConfig = pick(T.AppComponentsServiceConfig, () => DEFAULT_APP_COMPONENTS_CONFIG);
      const themeFactory = pick(T.ThemeServiceFactory, () => new ThemeServiceFactory(workspaceRoot, host));
      const cssFactory = pick(T.CSSClassesServiceFactory, () => new CSSClassesServiceFactory(workspaceRoot, host));
      const storiesIndexFactory = pick(
        T.StoriesIndexFactory,
        () => () => new StoriesIndexService({ workspaceRoot, host }),
      );
      const rendererFactory = pick(
        T.RendererFactory,
        () => (config: DesignSystemConfig, appPath: string) =>
          new ComponentRendererService(config, appPath, {
            workspaceRoot,
            host,
            temporaryDirectory: optionsInput.temporaryDirectory,
            sharedBrowser: optionsInput.sharedBrowser,
            capturePage: optionsInput.capturePage,
            ...(optionsInput.bundlerFactory ? { bundlerFactory: () => optionsInput.bundlerFactory!(config) } : {}),
          }),
      );
      const createAppComponents = () =>
        pick(T.AppComponentsService, () => new AppComponentsService(appConfig, workspaceRoot, host));
      const getUi = pick(
        T.GetUiComponentService,
        () => new GetUiComponentService(getUiConfig, storiesIndexFactory, rendererFactory, configLoader, host),
      );

      const singletons = new Map<symbol, unknown>([
        [T.StyleSystemHost, host],
        [T.WorkspaceRoot, workspaceRoot],
        [T.StyleSystemConfigLoader, configLoader],
        [T.DefaultThemePath, defaultThemePath],
        [T.GetUiComponentServiceConfig, getUiConfig],
        [T.AppComponentsServiceConfig, appConfig],
        [T.ThemeServiceFactory, themeFactory],
        [T.CSSClassesServiceFactory, cssFactory],
        [T.StoriesIndexFactory, storiesIndexFactory],
        [T.RendererFactory, rendererFactory],
        [T.GetUiComponentService, getUi],
        [T.ListThemesTool, pick(T.ListThemesTool, () => new ListThemesTool(themeFactory, configLoader, host))],
        [
          T.GetCSSClassesTool,
          pick(T.GetCSSClassesTool, () => new GetCSSClassesTool(cssFactory, defaultThemePath, configLoader)),
        ],
        [T.GetComponentVisualTool, pick(T.GetComponentVisualTool, () => new GetComponentVisualTool(getUi))],
        [
          T.ListSharedComponentsTool,
          pick(T.ListSharedComponentsTool, () => new ListSharedComponentsTool(storiesIndexFactory, configLoader)),
        ],
        [
          T.ListAppComponentsTool,
          pick(T.ListAppComponentsTool, () => new ListAppComponentsTool(createAppComponents())),
        ],
      ]);
      const transients = new Map<symbol, () => unknown>([
        [T.StoriesIndexService, () => pick(T.StoriesIndexService, storiesIndexFactory)],
        [T.AppComponentsService, createAppComponents],
      ]);
      return { singletons, transients };
    }),
  );
}

/**
 * Composition root: a ManagedRuntime over the style-system layer. The graph builds lazily on the
 * first `get`; `rebind` before (or after) that point rebuilds it with the override applied.
 */
export class StyleSystemContainer {
  private readonly overrides = new Map<symbol, unknown>();
  private runtime: ManagedRuntime.ManagedRuntime<StyleSystemServices | StyleSystemHostTag, never> | undefined;

  constructor(private readonly options: StyleSystemModuleOptions = {}) {}

  get<T>(id: symbol): T {
    if (!this.runtime) {
      const baseLayer = createStyleSystemModule(this.options).pipe(
        Layer.provide(Layer.succeed(StyleSystemOverrides, new Map(this.overrides))),
      );
      this.runtime = ManagedRuntime.make(
        this.options.host ? baseLayer.pipe(Layer.provideMerge(makeStyleSystemHostLayer(this.options.host))) : baseLayer,
      ) as ManagedRuntime.ManagedRuntime<StyleSystemServices | StyleSystemHostTag, never>;
    }
    const graph = this.runtime.runSync(StyleSystemServices);
    const transient = graph.transients.get(id);
    if (transient) return transient() as T;
    if (!graph.singletons.has(id)) throw new Error(`No style-system binding for ${String(id)}`);
    return graph.singletons.get(id) as T;
  }

  rebind(id: symbol): { toConstantValue: (value: unknown) => void } {
    return {
      toConstantValue: (value) => {
        this.overrides.set(id, value);
        const previous = this.runtime;
        this.runtime = undefined;
        // Nothing in the graph holds scoped resources, so disposal is fire-and-forget.
        void previous?.dispose();
      },
    };
  }
}

export function createContainer(options?: StyleSystemModuleOptions): StyleSystemContainer {
  return new StyleSystemContainer(options);
}
