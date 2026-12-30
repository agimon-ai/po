import { PO_REVIEW_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PO_BACKGROUND_WORK_CONTRACT } from '@agimon-ai/po-core/backgroundWork';
import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { PO_REVIEW_ACTIVITY_CONTRACT, PO_REVIEW_CONTRACT } from '@agimon-ai/po-core/review';
import { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } from '@agimon-ai/po-review/reviewSettings';
import { MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION, type WarmRendererToolName } from '@agimon-ai/po-style-system-tooling';

import { DESIGN_TOOL_NAME } from '../../constants/designTool';
import { StoryResolutionError } from '../../dataTypes/StoryResolutionError';
import { admitDesignPath, designRecord, designString } from '../designOperations';
import type {
  DesignMetadataInput,
  DesignCheckInput,
  DesignVerifyInput,
  DesignPreviewInput,
} from '../designOperations/type';
import { DESIGN_ACCESS } from './access';
import { captureStory } from './capture';
import { REPORT_DECLARATIONS } from './reportDeclarations';
import { REVIEW_DECLARATIONS, validateReviewInput } from './review';
import type {
  DesignChildScope,
  DesignNamespaceOptions,
  DesignRenderer,
  DesignStoryInput,
  DesignVisualResult,
} from './type';

export { DESIGN_ACCESS } from './access';
export type {
  DesignChildScope,
  DesignNamespaceOptions,
  DesignRenderer,
  DesignStoryInput,
  DesignVisualResult,
} from './type';

const DECLARATIONS = `declare namespace Design {
  interface StoryInput {
    /** Story title from discovery, e.g. 'Components/Button'. */
    componentName: string;
    /** Paths resolve from session cwd and must remain in the admitted checkout. */
    appPath: string;
    storyName?: string;
    darkMode?: boolean;
    width?: number;
    height?: number;
    selector?: string; storyPath?:string;storyExport?:string;targetPath?:string;interactions?:'off'|'safe-auto'|'declared-fixture'|{steps:Record<string,string>[]};
  }
  interface RenderImageMetadata {
    id: string; label: string; createdAt: string; byteLength: number; width: number; height: number;
    componentName: string; appPath: string; storyName?: string; darkMode?: boolean;
    /** artifact: copy of this render; set it as a canvas story node's ref.capture. Absent when the copy failed. */
    path?: string;
  }
  interface VisualResult {
    text: string;
    images: { data: string; mimeType: string }[];
    /** Temporary screenshot file; old files are cleaned up, so copy it promptly. text is prose, not JSON. */
    imagePath?: string;
    artifacts?: RenderImageMetadata[];
    warnings?: string[];
  }
${REPORT_DECLARATIONS}
  interface PreviewResult { storyPath: string; storyExport: string; sourceSha256: string; html?: string; outputPath?: string; }
}
declare const design: {
${REVIEW_DECLARATIONS}
  /** Render once and publish saved screenshots to Activity automatically; image(result) inspects them in the script. */
  componentVisual(input: Design.StoryInput): Promise<Design.VisualResult>;
  /** Tailwind or theme CSS classes available to the app. */
  cssClasses(input: { appPath: string; category?: 'colors' | 'typography' | 'spacing' | 'effects' | 'all' }): Promise<string>;
  /** Themes the app's design system defines. */
  themes(input: { appPath: string }): Promise<string>;
  /** Shared stories in this checkout. Omitted tags use configured defaults; [] lists all. */
  sharedComponents(input?: { tags?: string[]; cursor?: string }): Promise<string>;
  /** App components in this checkout; pass the returned cursor for the next page. */
  appComponents(input: { appPath: string; cursor?: string }): Promise<string>;
  /** Read exact story exports and project metadata without executing source. */
  metadata(input: { storyPath: string; appPath?: string }): Promise<Design.MetadataResult>;
  /** Run bounded static checks; reportPath optionally writes the JSON report. Findings are structured outcomes. */
  check(input: { targetPath: string; reportPath?: string }): Promise<Design.CheckReport>;
  /** Check whether a saved report still matches current source and check results. */
  verify(input: { reportPath: string }): Promise<Design.VerificationResult>;
  /** Build trusted source into isolated HTML; outputPath optionally writes it. Temporary handles are always disposed. */
  preview(input: { appPath: string; storyPath: string; storyExport: string; theme?: string; outputPath?: string }): Promise<Design.PreviewResult>;
  /** Close the warm browser and dev server; the next render starts fresh ones. Use when renders keep timing out. */
  restart(): Promise<void>;
};`;

const TOOL_FIELDS: Record<WarmRendererToolName, readonly string[]> = {
  get_component_visual: [
    'componentName',
    'appPath',
    'storyName',
    'darkMode',
    'width',
    'height',
    'selector',
    'storyPath',
    'storyExport',
    'targetPath',
    'interactions',
  ],
  get_css_classes: ['appPath', 'category'],
  list_themes: ['appPath'],
  list_shared_components: ['tags', 'cursor'],
  list_app_components: ['appPath', 'cursor'],
};

function recordedArgs(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return {};
  try {
    return JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * What the design tool card reads: the member called in details, a screenshot's pictures and saved-render
 * ids (not the renderer's long JSON text), and any other result as text.
 */
function recordedResult(member: string, value: unknown): { content: unknown[]; details: unknown } {
  if (value === undefined) return { content: [], details: { member } };
  if (typeof value === 'string') return { content: [{ type: 'text', text: value }], details: { member } };
  const visual = value as Partial<DesignVisualResult>;
  if (Array.isArray(visual.images) && typeof visual.text === 'string') {
    return {
      content: visual.images.map(({ data, mimeType }) => ({ type: 'image', data, mimeType })),
      details: {
        member,
        ...(visual.artifacts === undefined ? {} : { artifacts: visual.artifacts }),
        ...(visual.warnings === undefined ? {} : { warnings: visual.warnings }),
      },
    };
  }
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], details: { member } };
}

/** The renderer's text is its JSON result followed by review prose; agents need only the screenshot path from it. */
function imagePathOf(text: string): { imagePath?: string } {
  const quoted = /"imagePath":\s*("(?:[^"\\]|\\.)*")/u.exec(text)?.[1];
  if (quoted === undefined) return {};
  try {
    return { imagePath: JSON.parse(quoted) as string };
  } catch {
    return {};
  }
}
function visualInput(tool: WarmRendererToolName, input: unknown): Record<string, unknown> {
  const record = designRecord(input, TOOL_FIELDS[tool], tool === 'list_shared_components');
  if (tool !== 'list_shared_components')
    designString(record, 'appPath', tool === 'get_component_visual' && typeof record.storyPath === 'string');
  if (tool === 'get_component_visual') {
    designString(record, 'componentName', typeof record.storyPath === 'string');
    if (record.interactions !== undefined) validateReviewInput('interactions', record.interactions);
    for (const field of ['storyName', 'selector', 'storyPath', 'storyExport', 'targetPath'])
      designString(record, field, true);
    if (record.darkMode !== undefined && typeof record.darkMode !== 'boolean')
      throw new Error('darkMode must be a boolean.');
    for (const field of ['width', 'height']) {
      const value = record[field];
      if (
        value !== undefined &&
        (!Number.isInteger(value) || Number(value) < 1 || Number(value) > MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION)
      ) {
        throw new Error(`${field} must be an integer between 1 and ${MAX_STYLE_SYSTEM_VIEWPORT_DIMENSION}.`);
      }
    }
  }
  if ('cursor' in record) designString(record, 'cursor', true);
  if (
    'category' in record &&
    record.category !== undefined &&
    (typeof record.category !== 'string' ||
      !['colors', 'typography', 'spacing', 'effects', 'all'].includes(record.category))
  ) {
    throw new Error('category must be colors, typography, spacing, effects, or all.');
  }
  if (
    record.tags !== undefined &&
    (!Array.isArray(record.tags) ||
      record.tags.length > 128 ||
      record.tags.some((tag) => typeof tag !== 'string' || tag.trim() === '' || tag.length > 256))
  ) {
    throw new Error('tags must be a list of at most 128 non-empty strings, each at most 256 characters.');
  }
  return record;
}

/** In a bounded run, keep the card's full images (already recorded) but return them through emitImage. */
function boundedVisual(run: PoCodemodeRun, value: DesignVisualResult): DesignVisualResult {
  const warnings = [...(value.warnings ?? [])];
  for (const image of value.images) {
    const shown = run.emitImage?.(image);
    if (shown === undefined)
      warnings.push('Screenshot is shown on the design card only; this host cannot show images.');
    else if (!shown.emitted) warnings.push(shown.warning);
  }
  return { ...value, images: [], ...(warnings.length === 0 ? {} : { warnings }) };
}

/** Each exec binding has immutable session ownership; only rendering mutates the Activity image store. */
export function createDesignNamespace(renderer: DesignRenderer, options: DesignNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'design',
    portable: true,
    access: DESIGN_ACCESS,
    approval: Object.fromEntries(
      Object.entries(options.approvals ?? {}).map(([name, service]) => [
        name,
        {
          ...service.policy,
          async resolve(args: readonly unknown[]) {
            if (options.planning?.()) throw new Error('Approval unavailable in Plan mode.');
            validateReviewInput(name as 'requestTargetApproval' | 'applyStyleRuleProposal', args[0]);
            return service.policy.resolve?.(args) ?? args;
          },
        },
      ]),
    ),
    guide: 'codemode-how-to-style-system',
    // Brain links only live services. Hard injection here would disable standalone previews.
    usesServices: [
      PO_REVIEW_SETTINGS_REGISTRY_CONTRACT.name,
      PO_REVIEW_CONFIG_CONTRACT.name,
      PO_REVIEW_CONTRACT.name,
      PO_REVIEW_ACTIVITY_CONTRACT.name,
      PO_APPROVAL_CONTRACT.name,
      PO_BACKGROUND_WORK_CONTRACT.name,
    ],
    summary:
      'Discover components, styles and themes; read metadata, check/verify design evidence, build previews and render stories. Rendered screenshots appear in Activity automatically.',
    declarations: DECLARATIONS,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Design namespace belongs to another session.');
      const disposal = new AbortController();
      const signal = AbortSignal.any([run.signal, disposal.signal]);
      run.onDispose(() => {
        disposal.abort(new Error('Design namespace run is disposed.'));
      });
      const check = () => {
        signal.throwIfAborted();
        options.assertAvailable?.();
      };
      const detached = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
      const parent: DesignChildScope = {
        workspaceRoot: options.workspaceRoot,
        cwd: options.cwd,
        renderer,
        resolveStory: options.resolveStory,
        operations: options.operations,
        nativeStoryApp: options.nativeStoryApp,
      };
      // A subagent resolves paths, renders and builds against its own checkout, never the parent's.
      const within = <R>(work: (scope: DesignChildScope) => Promise<R>): Promise<R> => {
        if (!run.child) return work(parent);
        if (!options.childScope) throw new Error('design is unavailable to subagents on this host.');
        return options.childScope(run.child, signal, work);
      };
      const admit = (scope: DesignChildScope, value: string, field: string, output?: boolean) =>
        admitDesignPath(
          { ...options, workspaceRoot: scope.workspaceRoot, cwd: scope.cwd },
          value,
          field,
          signal,
          output,
        );
      const call = (tool: WarmRendererToolName, input: unknown) =>
        within(async (scope) => {
          check();
          const record = visualInput(tool, input);
          if (tool === 'get_component_visual' && record.darkMode === undefined) {
            const scheme = options.colorScheme?.();
            if (scheme !== undefined) record.darkMode = scheme === 'dark';
          }
          if (typeof record.appPath === 'string') record.appPath = await admit(scope, record.appPath, 'appPath');
          if (
            tool === 'get_component_visual' &&
            (record.storyPath || record.targetPath || record.interactions || options.reviewEnabled?.())
          ) {
            for (const field of ['storyPath', 'targetPath'])
              if (typeof record[field] === 'string') record[field] = await admit(scope, record[field], field);
            return captureStory(scope, options.fs, options.path, record, signal);
          }
          if (tool === 'get_component_visual' && scope.nativeStoryApp) {
            check();
            const { componentName, appPath } = record as { componentName: string; appPath: string };
            record.appPath = (await scope.nativeStoryApp(componentName, appPath)) ?? appPath;
          }
          check();
          const result = await scope.renderer.call(tool, record, signal);
          check();
          if (result.isError) throw new Error(result.text);
          return { record, result, provenance: undefined };
        });
      const operation = async <T>(work: (scope: DesignChildScope) => Promise<T>): Promise<T> => {
        check();
        const result = await within(work);
        check();
        return detached(result);
      };
      const members: Record<string, unknown> = Object.create(null);
      const visual = async (input: unknown): Promise<DesignVisualResult> => {
        const {
          record,
          provenance,
          result: { text, images },
        } = await call('get_component_visual', input);
        const result: DesignVisualResult = { text, images: detached(images), ...imagePathOf(text) };
        let publication = {};
        if (options.onVisual) {
          try {
            publication = await options.onVisual(record as unknown as DesignStoryInput, result, signal, provenance);
          } catch (error) {
            check();
            publication = {
              warnings: [
                `Screenshot rendered but could not be saved to Activity: ${error instanceof Error ? error.message : String(error)}`,
              ],
            };
          }
        }
        check();
        return detached({ ...result, ...publication });
      };
      members.componentVisual = visual;
      const unavailable = { status: 'unavailable' };
      members.review = async (value: unknown) => {
        check();
        const { artifactId, force, subsystems, ...render } = validateReviewInput('review', value);
        if (!options.reviewEnabled?.()) return { status: 'disabled' };
        if (!options.reviews || options.planning?.()) return unavailable;
        if (Array.isArray(subsystems) && subsystems.length > 1) return { status: 'ambiguous-subsystem' };
        let id = artifactId;
        if (!id) {
          try {
            id = (await visual(render)).artifacts?.[0]?.id;
          } catch (error) {
            if (error instanceof StoryResolutionError) return error.resolution;
            throw error;
          }
        }
        if (typeof id !== 'string') return unavailable;
        const key = id;
        return operation((scope) => options.reviews!.enqueue(key, scope.workspaceRoot, false, force === true));
      };
      members.reviewStatus = (input: unknown) =>
        operation(async (scope) => {
          const fields = validateReviewInput('reviewStatus', input);
          await options.reconcile?.();
          return options.reviews?.status(fields, scope.workspaceRoot) ?? unavailable;
        });
      if (!run.child && run.caller !== 'child') {
        members.reviewPending = (input: unknown = {}) =>
          operation(
            async () =>
              options.reviews?.pending(validateReviewInput('reviewPending', input).limit as number | undefined) ??
              unavailable,
          );
        members.reviewDisposition = (input: unknown) =>
          operation(
            async () => options.requests?.disposition(validateReviewInput('reviewDisposition', input)) ?? unavailable,
          );
        for (const name of ['requestTargetApproval', 'applyStyleRuleProposal'] as const)
          members[name] = (input: unknown) =>
            operation(async () => {
              if (run.background || options.planning?.() || !run.approvedCall)
                throw new Error('A foreground human approval is required.');
              return options.approvals?.[name]?.execute(input, run.approvedCall) ?? unavailable;
            });
      }
      members.cssClasses = async (input: unknown) => (await call('get_css_classes', input)).result.text;
      members.themes = async (input: unknown) => (await call('list_themes', input)).result.text;
      members.sharedComponents = async (input: unknown) => (await call('list_shared_components', input)).result.text;
      members.appComponents = async (input: unknown) => (await call('list_app_components', input)).result.text;
      if (!run.child)
        members.restart = async () => {
          check();
          await renderer.restart();
          check();
        };
      const structured = async (
        scope: DesignChildScope,
        input: unknown,
        required: readonly string[],
        optional: readonly string[] = [],
      ) => {
        const record = designRecord(input, [...required, ...optional]);
        for (const field of required) designString(record, field);
        for (const field of optional) designString(record, field, true);
        if (typeof record.storyExport === 'string' && !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(record.storyExport)) {
          throw new Error('storyExport must be an exact named export.');
        }
        for (const field of ['appPath', 'storyPath', 'targetPath', 'reportPath', 'outputPath']) {
          const value = record[field];
          if (typeof value === 'string') {
            const output = field === 'outputPath' || (field === 'reportPath' && 'targetPath' in record);
            record[field] = await admit(scope, value, field, output);
          }
        }
        check();
        return record;
      };
      members.metadata = (input: unknown) =>
        operation(async (scope) =>
          scope.operations.metadata(
            (await structured(scope, input, ['storyPath'], ['appPath'])) as unknown as DesignMetadataInput,
            signal,
          ),
        );
      members.check = (input: unknown) =>
        operation(async (scope) =>
          scope.operations.check(
            (await structured(scope, input, ['targetPath'], ['reportPath'])) as unknown as DesignCheckInput,
            signal,
          ),
        );
      members.verify = (input: unknown) =>
        operation(async (scope) =>
          scope.operations.verify(
            (await structured(scope, input, ['reportPath'])) as unknown as DesignVerifyInput,
            signal,
          ),
        );
      members.preview = (input: unknown) =>
        operation(async (scope) => {
          const admitted = await structured(
            scope,
            input,
            ['appPath', 'storyPath', 'storyExport'],
            ['theme', 'outputPath'],
          );
          const { handle: _handle, ...result } = await scope.operations.preview(
            admitted as unknown as DesignPreviewInput,
            signal,
          );

          return result;
        });
      // Every call is reported to exec, which draws it with the `design` tool card.
      for (const [name, member] of Object.entries(members)) {
        const invoke = member as (input?: unknown) => Promise<unknown>;
        members[name] = async (input?: unknown) => {
          const started = Date.now();
          const args = recordedArgs(input);
          try {
            const value = await invoke(input);
            run.record?.({
              name: `design.${name}`,
              tool: DESIGN_TOOL_NAME,
              args,
              ok: true,
              ms: Date.now() - started,
              result: recordedResult(name, value),
            });
            return name === 'componentVisual' && run.bounded ? boundedVisual(run, value as DesignVisualResult) : value;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            run.record?.({
              name: `design.${name}`,
              tool: DESIGN_TOOL_NAME,
              args,
              ok: false,
              ms: Date.now() - started,
              error: message,
              result: { content: [{ type: 'text', text: message }], details: { member: name } },
            });
            throw error instanceof Error ? error : new Error(message, { cause: error });
          }
        };
      }
      check();
      return members;
    },
  };
}
