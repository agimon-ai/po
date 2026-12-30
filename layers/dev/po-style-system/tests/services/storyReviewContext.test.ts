import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PO_REVIEW_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_REVIEW_CONTRACT, type ReviewRequest } from '@agimon-ai/po-core/review';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { resolveToolingVersions } from '@agimon-ai/po-style-system-tooling';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

import { STORY_FILE_CHANGES, STYLE_SYSTEM_HEADLESS_HOST } from '../../src/schemas/contracts';
import type { RenderImagesStore } from '../../src/services/renderImages';
import { createReviewSession } from '../../src/services/storyReview/session';
import { resolveStoryReviewContext, type StoryReviewInput } from '../../src/services/storyReviewContext';
import { createStoryReviewLimiter, STORY_REVIEW_LIMITER_CONTRACT } from '../../src/services/storyReviewLimiter';
import { createStoryReviewRubric } from '../../src/services/storyReviewRubric';
import { StyleSystemCatalogService } from '../../src/services/styleSystemCatalog';
import { nodeStyleSystemHost } from '../helpers/nodeHost';

let root: string;
let catalog: StyleSystemCatalogService;
function write(file: string, content: string) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}
function project(directory: string, config: string, projectType?: string) {
  write(directory + '/style-system.config.yaml', config);
  if (projectType) write(directory + '/project.json', JSON.stringify({ projectType }));
}
const story = "export default {title:'Controls/Button',tags:['mockup']}; export const Playground={};";
const storyPath = 'packages/po/web-blocknote/Button.stories.tsx';
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-review-context-'));
  write(
    'style-system.config.yaml',
    'root: true\ndefaults: {type: tailwind}\npresets:\n  web-app: {bundler: vite-react}\n  native-app: {bundler: vite-react-native}\n  native-ui-package: {extends: native-app}\n',
  );
  catalog = new StyleSystemCatalogService(root, fs.promises, undefined, { host: nodeStyleSystemHost });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
async function resolve(input: StoryReviewInput) {
  return resolveStoryReviewContext(
    root,
    fs.promises,
    await catalog.read({ refresh: true }),
    input,
    path,
    nodeStyleSystemHost,
  );
}
async function ready(input: StoryReviewInput) {
  const result = await resolve(input);
  if (result.status !== 'ready') throw new Error(JSON.stringify(result));
  return result.context;
}
describe('canonical story review', () => {
  it('resolves workspace CSS exports by brand and invalidates only affected fingerprints', async () => {
    project(
      'packages/po/web-blocknote',
      'extends: web-app\nsubsystem: {principleDocuments: [guide.md], review: {rubric: [{id: color, rule: green}]}}',
      'library',
    );
    write(storyPath, "import Button from './Button';" + story);
    write('packages/po/web-blocknote/Button.tsx', 'export default null');
    write('guide.md', 'Use green.');
    const exports: Record<string, string> = {};
    for (const brand of ['pubroo', 'boomlink']) {
      const app = 'apps/' + brand + '-app';
      project(
        app,
        'extends: web-app\nbrand: ' +
          brand +
          '\ncssFiles: [app.css]\ncolorScheme: dark\nsubsystem: {principleDocuments: [' +
          brand +
          '.md], review: {rubric: [{id: color, rule: blue}]}}',
        'application',
      );
      write(brand + '.md', 'Use blue.');
      write(app + '/app.css', "@import '@workspace/web-theme/" + brand + ".css';");
      exports['./' + brand + '.css'] = './styles/' + brand + '.css';
      write('theme/styles/' + brand + '.css', 'body{color:blue;}');
    }
    write('theme/package.json', JSON.stringify({ name: '@workspace/web-theme', exports }));
    expect(await resolve({ storyPath })).toMatchObject({
      status: 'ambiguous-subsystem',
      candidates: expect.arrayContaining([
        expect.objectContaining({ brand: 'pubroo' }),
        expect.objectContaining({ brand: 'boomlink' }),
      ]),
    });
    const input = {
      storyPath,
      appPath: 'apps/pubroo-app',
      storyExport: 'Playground',
      darkMode: false,
      args: { value: 'fixture' },
    };
    const first = await ready(input);
    expect(first).toMatchObject({
      mockup: true,
      subsystemId: 'pubroo',
      themeVerification: 'verified',
      colorScheme: 'dark',
      guidelines: [{ path: 'guide.md' }, { path: 'pubroo.md' }],
      rubric: [{ id: 'color', rule: 'blue' }],
      warnings: ['guideline-conflict'],
    });
    expect(first.fileDigests['packages/po/web-blocknote/Button.tsx']).toMatch(/^[a-f0-9]{64}$/u);
    expect(first.fileDigests['theme/styles/pubroo.css']).toBeDefined();
    expect(Object.isFrozen(first.args)).toBe(true);
    expect(Object.isFrozen(input.args)).toBe(false);
    write('theme/styles/boomlink.css', 'changed');
    expect((await ready(input)).renderContextFingerprint).toBe(first.renderContextFingerprint);
    write('theme/styles/pubroo.css', 'changed');
    expect((await ready(input)).renderContextFingerprint).not.toBe(first.renderContextFingerprint);
    write('apps/pubroo-app/app.css', "@import '@workspace/web-theme/unresolved.css';");
    expect((await ready(input)).themeVerification).toBe('unverified');
    expect((await ready({ ...input, appPath: 'packages/po/web-blocknote' })).renderHostPath).toBe(
      'packages/po/web-blocknote',
    );
  });
  it('keeps duplicate title and label candidates and requires exact named exports', async () => {
    for (const name of ['one', 'two']) {
      project(name, 'extends: web-app', 'application');
      write(
        name + '/Button.stories.tsx',
        story + " export const Small={name:'Same'};export const Large={name:'Same'};",
      );
    }
    const result = await resolve({ componentName: 'Button' });
    expect(result.status).toBe('ambiguous-story');
    if (result.status === 'ambiguous-story') expect(result.candidates).toHaveLength(2);
    const file = 'two/Button.stories.tsx';
    expect((await resolve({ storyPath: file, storyName: 'Same' })).status).toBe('ambiguous-story');
    expect((await resolve({ storyPath: file, storyExport: 'large' })).status).toBe('missing-story');
    expect((await ready({ storyPath: file, storyExport: 'Large' })).renderHostPath).toBe('two');
  });
  it('routes plain native files across nine unchanged Expo shells and tracks their static theme registries', async () => {
    const native = 'packages/po/native-ui/Button.stories.tsx';
    project('packages/po/native-ui', 'extends: native-ui-package');
    write('packages/po/native-ui/package.json', '{"dependencies":{"expo":"*"}}');
    write(native, story);
    project('web', 'extends: web-app', 'application');
    for (let i = 0; i < 9; i++) {
      const app = 'apps/native' + i;
      project(app, 'extends: native-app\nunistylesConfig: src/unistyles.ts');
      write(app + '/package.json', '{"dependencies":{"expo":"*"}}');
      write(
        app + '/src/unistyles.ts',
        "import {StyleSheet} from 'react-native-unistyles'; import {themes} from './registry'; StyleSheet.configure({themes});",
      );
      write(app + '/src/registry.ts', 'export const themes={};');
    }
    const input = { storyPath: native };
    const ambiguous = await resolve(input);
    expect(ambiguous.status).toBe('ambiguous-subsystem');
    if (ambiguous.status === 'ambiguous-subsystem') expect(ambiguous.candidates).toHaveLength(9);
    expect((await resolve({ ...input, appPath: 'web' })).status).toBe('incompatible-host');
    project('packages/po/native-ui', 'extends: native-ui-package\nnativeStoryHost: apps/native5');
    const context = await ready(input);
    expect(context).toMatchObject({
      platform: 'native-rnw',
      renderHostPath: 'apps/native5',
      viewport: { width: 393, height: 852 },
      themeVerification: 'verified',
    });
    expect((await ready({ ...input, appPath: 'apps/native6' })).renderHostPath).toBe('apps/native6');
    write('apps/native5/src/registry.ts', "export * from './missing';");
    const changed = await ready(input);
    expect(changed.themeVerification).toBe('unverified');
    expect(changed.renderContextFingerprint).not.toBe(context.renderContextFingerprint);
  });
  it('selects the nearest product subtree, refuses unresolved roles and does not follow escaping imports', async () => {
    project('boomlink/plugins/foo', 'extends: web-app', 'package');
    write('boomlink/plugins/foo/Button.stories.tsx', story);
    const input = { componentName: 'Button' };
    expect((await resolve(input)).status).toBe('missing-subsystem');
    project('pubroo/app', 'extends: web-app', 'application');
    project('boomlink/app', 'extends: web-app\ncssFiles: [app.css]', 'application');
    write('boomlink/app/app.css', "@import './outside/file.css';");
    fs.symlinkSync(path.dirname(root), path.join(root, 'boomlink/app/outside'));
    expect(await ready(input)).toMatchObject({ renderHostPath: 'boomlink/app', themeVerification: 'unverified' });
    fs.unlinkSync(path.join(root, 'boomlink/plugins/foo/project.json'));
    expect((await resolve(input)).status).toBe('unresolved-role');
  });
});

it('resolves only a direct implementation behind the default CSF component binding', async () => {
  project('app', 'extends: web-app', 'application');
  const input = { storyPath: 'app/Unrelated.stories.tsx' };
  const imports = "import { View as Subject } from './impl'; import Extra from './Extra';";
  const meta =
    "const meta={title:'Extra', component:Subject} satisfies Meta; export default meta; export const Playground={};";
  write(input.storyPath, imports + meta);
  write('app/Extra.tsx', 'export default function Extra(){return null}');
  write('app/impl.tsx', 'export const View=()=>null;');
  expect((await ready(input)).componentPath).toBe('app/impl.tsx');
  write('app/impl.ts', "export {default as View} from './Extra'");
  expect((await ready(input)).componentPath).toBeUndefined();
  fs.unlinkSync(path.join(root, 'app/impl.tsx'));
  expect((await ready(input)).componentPath).toBeUndefined();
  write(input.storyPath, imports + '// component: Extra\n' + story);
  expect((await ready(input)).componentPath).toBeUndefined();
});

it('flushes attributed edits and selects one fresh saved image per component, never generating images', async () => {
  root = fs.realpathSync(root);
  project('app', 'extends: web-app', 'application');
  const storyPath = 'app/Controls.stories.tsx';
  const component = 'app/Control.tsx';
  const text =
    "import Control from './Control'; export default {title:'Controls',component:Control}; export const Main={}; export const Playground={};";
  write(storyPath, text);
  write(component, 'export default function Control(){return null}');
  const sessionId = 'test';
  const png = Uint8Array.of(137, 80, 78, 71);
  const metrics: string[] = [];
  const pending: string[] = [];
  let observe: (paths: readonly string[]) => Promise<void>;
  let settle: () => Promise<void>;
  const review = vi.fn(async (request: ReviewRequest) => {
    await request.onAttemptLifecycle!({ model: 'vision/one', turn: 1, state: 'dispatched' });
    return {
      status: 'reviewed',
      findings: [],
      evaluations: [{ ruleId: 'layout', frameId: 'rest', interactionState: 'rest', outcome: 'pass' }],
    };
  });
  const bindings = new Map<unknown, unknown>([
    [
      STORY_FILE_CHANGES,
      {
        sessionId,
        subscribe(listener: typeof observe) {
          observe = listener;
          return vi.fn();
        },
        flush: async () => observe(pending.splice(0)),
      },
    ],
    [
      STYLE_SYSTEM_HEADLESS_HOST,
      {
        context: { getAvailableModels: () => [{ provider: 'vision', id: 'one', input: ['image'] }] },
        registerHook() {
          throw new Error('Shared host cannot register owned hooks');
        },
      },
    ],
    [
      PO_REVIEW_CONFIG_CONTRACT,
      {
        resolveFeature: () => ({ enabled: true, models: ['vision/one'], trigger: 'artifact' }),
        readStoryConsent: () => ({ authorizedPrimary: 'vision/one', authorizedFallbacks: [], trigger: 'artifact' }),
      },
    ],
    [STORY_REVIEW_LIMITER_CONTRACT, createStoryReviewLimiter()],
    [
      PO_REVIEW_CONTRACT,
      {
        review,
        matchRules: async () => ({
          policyReadable: true,
          rules: [{ id: 'layout', severity: 'warn', prose: 'Check layout' }],
        }),
      },
    ],
  ]);
  const scope = {
    resolve: (key: unknown) => bindings.get(key),
    follow: (key: unknown, fn: (value: unknown) => unknown) =>
      bindings.has(key) ? (fn(bindings.get(key)) ?? vi.fn()) : vi.fn(),
  } as unknown as PoServerScopeService;
  const session = createReviewSession({
    scope,
    owner: {
      subscribeSelection: vi.fn(),
      registerHook(hook) {
        if (hook.event === 'agent_settled') settle = hook.handle as unknown as typeof settle;
        return { dispose: vi.fn() };
      },
    },
    root,
    sessionId,
    fs: createNodePlatform().env(root),
    path,
    host: nodeStyleSystemHost,
    home: root,
    environment: { PI_CODING_AGENT_DIR: root },
    signal: new AbortController().signal,
    renders: { readFrame: async () => png } as unknown as RenderImagesStore,
    measure: (name) => metrics.push(name),
    rubric: createStoryReviewRubric(),
  });
  if (!('reviews' in session)) throw new Error('No review session');
  async function capture(storyExport: string, file = storyPath, width?: number) {
    const c = await ready({ storyPath: file, storyExport, width });
    return {
      ...c,
      toolingVersions: await resolveToolingVersions(),
      resolvedColorScheme: c.colorScheme,
      capturePolicy: 'off',
      interactionCoverage: 'unsupported',
      incompleteEvidence: [],
      frameManifest: [{ path: 'image', frameId: 'rest', sha256: sha256(png) }],
    };
  }
  try {
    const main = await capture('Main');
    expect(main.componentPath).toBe(component);
    for (let i = 0; i < 188; i++) {
      const variant = await capture(i === 0 ? 'Playground' : 'Main', storyPath, 640 + i);
      await session.reviews.record(String(i), {
        ...variant,
        frameManifest: [{ ...variant.frameManifest[0]!, path: 'image' + i }],
      });
    }
    write('app/Other.tsx', 'export default () => null');
    pending.push(storyPath, 'app/Other.tsx');
    await settle!();
    expect(review).not.toHaveBeenCalled();
    pending.push(path.resolve(root, component), component);
    await settle!();
    expect(review).toHaveBeenCalledTimes(1);
    expect(metrics.filter((m) => m === 'logical_review_count')).toHaveLength(1);
    expect(metrics.filter((m) => m === 'provider_attempt_count')).toHaveLength(1);
    expect((await session.state.list()).filter((r) => r.status === 'completed').map((r) => r.artifactId)).toEqual([
      '0',
    ]);
    await session.reviews.record('rerender', main);
    await settle!();
    expect(review).toHaveBeenCalledTimes(1);
    write(component, 'export default function Control(){return 1}');
    await observe!([component]);
    await session.reviews.record('intermediate', await capture('Playground'));
    write(component, 'export default function Control(){return 2}');
    pending.push(component);
    await settle!();
    expect(review).toHaveBeenCalledTimes(1);
    await session.reviews.record('stale-story', await capture('Playground'));
    write(storyPath, text + '\n// edited');
    await settle!();
    expect(review).toHaveBeenCalledTimes(1);
    await session.reviews.record('fresh', await capture('Main'));
    write('app/Second.tsx', 'export default function Second(){return 2}');
    write('app/Second.stories.tsx', text.replaceAll('Control', 'Second'));
    pending.push('app/Second.tsx');
    await session.reviews.record('second', await capture('Main', 'app/Second.stories.tsx'));
    await settle!();
    expect(review).toHaveBeenCalledTimes(3);
    expect(metrics.filter((m) => m === 'logical_review_count')).toHaveLength(3);
    expect(metrics.filter((m) => m === 'provider_attempt_count')).toHaveLength(3);
  } finally {
    await session.dispose();
  }
}, 30000);
