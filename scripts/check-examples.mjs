#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginNames = ['blog-writing', 'design', 'development', 'distribution', 'testing'];
/** The runConfig keys Po reads itself; see PO_RUN_CONFIG_KEYS in layers/automation/po-workflow/src/schemas/runConfig.ts. */
const workflowNames = [
  'blog-writing.workflow.yml',
  'dev-feature.workflow.yml',
  'dev-fix.workflow.yml',
  'in-process-smoke.workflow.yml',
  'runner-choice.workflow.yml',
  'step-activity-check.workflow.yml',
];
const defaultPackagePaths = [
  '@agimon-ai/po-codemode',
  '@agimon-ai/po-help',
  '@agimon-ai/po-goal',
  '@agimon-ai/po-voice',
  '@agimon-ai/po-runner',
  '@agimon-ai/po-read',
  '@agimon-ai/po-grep',
  '@agimon-ai/po-edit',
  '@agimon-ai/po-file-edit',
  '@agimon-ai/po-space',
  '@agimon-ai/po-calendar',
  '@agimon-ai/po-plan',
  '@agimon-ai/po-workflow',
  '@agimon-ai/po-computer-use',
  '@agimon-ai/po-log',
  '@agimon-ai/po-mcp',
  '@agimon-ai/po-prompt',
  '@agimon-ai/po-style-system',
  '@agimon-ai/po-template-advanced',
  '@agimon-ai/po-template-elegant',
  '@agimon-ai/po-sandbox',
];

function fail(message) {
  throw new Error(message);
}

function readJson(relativePath) {
  const filePath = path.join(root, relativePath);
  if (!fs.existsSync(filePath)) fail(`Missing JSON file: ${relativePath}`);
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    fail(`Invalid JSON in ${relativePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function assertArrayEqual(actual, expected, label) {
  if (
    !Array.isArray(actual) ||
    actual.length !== expected.length ||
    actual.some((value, index) => value !== expected[index])
  ) {
    fail(`${label} must be [${expected.join(', ')}]`);
  }
}

function assertExactNames(actual, expected, label) {
  const sorted = [...actual].sort((left, right) => String(left).localeCompare(String(right)));
  const expectedSorted = [...expected].sort((left, right) => String(left).localeCompare(String(right)));
  assertArrayEqual(sorted, expectedSorted, label);
}

function packageSpecifiers(entries) {
  return Array.isArray(entries) ? entries.map((entry) => (typeof entry === 'string' ? entry : entry.name)) : entries;
}

function validatePlugins() {
  const pluginsRoot = path.join(root, 'plugins');
  if (!fs.existsSync(pluginsRoot)) fail('Missing plugins directory');
  const directories = fs
    .readdirSync(pluginsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  assertExactNames(directories, pluginNames, 'Direct plugin directories');

  for (const pluginName of pluginNames) {
    const codexPath = path.join('plugins', pluginName, '.codex-plugin', 'plugin.json');
    const claudePath = path.join('plugins', pluginName, '.claude-plugin', 'plugin.json');
    const codexManifest = readJson(codexPath);
    const claudeManifest = readJson(claudePath);
    if (codexManifest.name !== pluginName) fail(`${codexPath} name must be "${pluginName}"`);
    if (claudeManifest.name !== pluginName) fail(`${claudePath} name must be "${pluginName}"`);
    if (codexManifest.skills !== './skills/' || claudeManifest.skills !== codexManifest.skills) {
      fail(`${pluginName} manifests must expose the same ./skills/ directory`);
    }
  }
  for (const name of ['design-workflow', 'ux-flow', 'po-design-principles', 'po-mobile-design', 'po-web-design']) {
    const skill = fs.readFileSync(path.join(root, 'plugins/design/skills', name, 'SKILL.md'), 'utf8');
    if (!skill.includes(`\nname: ${name}\n`)) fail(`Design plugin skill identity is missing: ${name}`);
  }
}

function localMarketplaceSource(entry, label) {
  if (typeof entry.source === 'string') return entry.source;
  if (
    entry.source &&
    typeof entry.source === 'object' &&
    !Array.isArray(entry.source) &&
    entry.source.source === 'local' &&
    typeof entry.source.path === 'string'
  ) {
    return entry.source.path;
  }
  fail(`${label} must use a local string source or a local source object`);
}

function validateMarketplace(relativePath) {
  const marketplace = readJson(relativePath);
  if (!Array.isArray(marketplace.plugins)) fail(`${relativePath} must contain a plugins array`);
  assertExactNames(
    marketplace.plugins.map((entry) => entry?.name),
    pluginNames,
    `${relativePath} plugin names`,
  );

  for (const pluginName of pluginNames) {
    const entry = marketplace.plugins.find((candidate) => candidate?.name === pluginName);
    const source = localMarketplaceSource(entry, `${relativePath} entry "${pluginName}"`);
    const resolved = path.resolve(root, source);
    const expected = path.join(root, 'plugins', pluginName);
    if (resolved !== expected) {
      fail(`${relativePath} entry "${pluginName}" must resolve to plugins/${pluginName}`);
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      fail(`${relativePath} entry "${pluginName}" resolves to a missing directory`);
    }
  }
}

async function validateDomains(homeDirectory) {
  const domainsModule = path.join(root, 'packages', 'foundations', 'po-config', 'dist', 'domains.mjs');
  const hostNodeModule = path.join(root, 'packages', 'hosts', 'po-host-node', 'dist', 'index.mjs');
  const platformModule = path.join(root, 'packages', 'core', 'po-core', 'dist', 'platform.mjs');
  if (!fs.existsSync(domainsModule) || !fs.existsSync(hostNodeModule) || !fs.existsSync(platformModule)) {
    fail('Built Po domain loader is unavailable. Run pnpm build before checking examples.');
  }
  const { loadDomainsAsync } = await import(pathToFileURL(domainsModule).href);
  const { createNodePlatform } = await import(pathToFileURL(hostNodeModule).href);
  const { BACKGROUND_CONTEXT } = await import(pathToFileURL(platformModule).href);
  const platform = createNodePlatform();
  const manifest = await loadDomainsAsync(
    platform.env(root),
    root,
    BACKGROUND_CONTEXT,
    homeDirectory,
    process.env,
    undefined,
    platform.path,
  );
  assertArrayEqual(manifest.defaultDomains, ['development', 'testing'], 'defaultDomains');
  assertArrayEqual(manifest.plugins?.roots, [path.join(root, 'plugins')], 'plugins.roots');
  assertExactNames(
    Object.keys(manifest.domains ?? {}),
    ['blog', 'design', 'development', 'distribution', 'testing'],
    'Domain names',
  );
  assertArrayEqual(manifest.domains?.development?.plugins, ['development'], 'domains.development.plugins');
  assertArrayEqual(manifest.domains?.testing?.plugins, ['testing'], 'domains.testing.plugins');
  assertArrayEqual(manifest.domains?.blog?.plugins, ['blog-writing'], 'domains.blog.plugins');
  assertArrayEqual(manifest.domains?.design?.plugins, ['design'], 'domains.design.plugins');
  assertArrayEqual(manifest.domains?.distribution?.plugins, ['distribution'], 'domains.distribution.plugins');
  assertExactNames(Object.keys(manifest.aliases ?? {}), ['engineering'], 'Domain aliases');
  assertArrayEqual(manifest.aliases?.engineering, ['development', 'testing', 'design'], 'aliases.engineering');
}

async function validatePreset(homeDirectory) {
  const presetsModule = path.join(root, 'packages', 'foundations', 'po-config', 'dist', 'presets.mjs');
  const hostNodeModule = path.join(root, 'packages', 'hosts', 'po-host-node', 'dist', 'index.mjs');
  const platformModule = path.join(root, 'packages', 'core', 'po-core', 'dist', 'platform.mjs');
  if (!fs.existsSync(presetsModule) || !fs.existsSync(hostNodeModule) || !fs.existsSync(platformModule)) {
    fail('Built Po preset loader is unavailable. Run pnpm build before checking examples.');
  }
  const { readPresetsConfig } = await import(pathToFileURL(presetsModule).href);
  const { createNodePlatform } = await import(pathToFileURL(hostNodeModule).href);
  const { BACKGROUND_CONTEXT } = await import(pathToFileURL(platformModule).href);
  const platform = createNodePlatform();
  const config = await readPresetsConfig(platform.env(root), root, BACKGROUND_CONTEXT, {
    path: platform.path,
    homeDirectory,
    environment: process.env,
  });
  if (config.defaultPreset !== 'copilot') fail('defaultPreset must be "copilot"');
  assertExactNames(Object.keys(config.preset ?? {}), ['copilot', 'examples', 'minimal'], 'Preset names');
  assertArrayEqual(config.preset?.minimal?.layers, ['team', 'task', 'llm'], 'preset.minimal.layers');
  assertArrayEqual(
    config.preset?.copilot?.layers,
    [
      'team',
      'ask-user',
      'task',
      'llm',
      'source-control',
      'design',
      'image-gen',
      'spreadsheet',
      'web-search',
      'browser',
      'coding',
      'ios',
      'video-editor',
      'template',
      'lang',
    ],
    'preset.copilot.layers',
  );
  assertArrayEqual(config.preset?.examples?.layers, [], 'preset.examples.layers');
  assertArrayEqual(packageSpecifiers(config.default?.packages), defaultPackagePaths, 'default.packages');
  for (const [layer, expectedPackages] of [
    ['team', ['@agimon-ai/po-team']],
    ['ask-user', ['@agimon-ai/po-user-feedback']],
    ['task', ['@agimon-ai/po-task', '@agimon-ai/po-routine']],
    ['design', ['@agimon-ai/po-style-system']],
    ['llm', ['@agimon-ai/po-model-guidance', '@agimon-ai/po-gateway']],
    ['source-control', ['@agimon-ai/po-git']],
    ['image-gen', ['@agimon-ai/po-image-gen']],
    ['spreadsheet', ['@agimon-ai/po-spreadsheet']],
    ['web-search', ['@agimon-ai/po-web-search']],
    ['browser', ['@agimon-ai/po-browse']],
    ['coding', ['@agimon-ai/po-lint']],
    ['ios', ['@agimon-ai/po-ios']],
    ['video-editor', ['@agimon-ai/po-video-editor']],
    [
      'template',
      [
        '@agimon-ai/po-backdrop-bamboo',
        '@agimon-ai/po-template-advanced',
        '@agimon-ai/po-template-desktop',
        '@agimon-ai/po-template-elegant',
      ],
    ],
    ['lang', ['@agimon-ai/po-lang-zh']],
  ]) {
    assertArrayEqual(packageSpecifiers(config.layers?.[layer]?.packages), expectedPackages, `layers.${layer}.packages`);
  }
}

function runCheck(command, args, label, options = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', ...options });
  if (result.error) fail(`${label} could not start: ${result.error.message}`);
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    fail(`${label} failed${output ? `:\n${output}` : ''}`);
  }
  return result.stdout;
}

async function validateWorkflows() {
  const workflowDirectory = path.join(root, 'automations', 'workflows');
  if (!fs.existsSync(workflowDirectory)) fail('Missing automations/workflows directory');
  const workflows = fs
    .readdirSync(workflowDirectory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.workflow.yml'))
    .map((entry) => entry.name);
  assertExactNames(workflows, workflowNames, 'Workflow files');

  const workflowModule = path.join(root, 'layers', 'automation', 'po-workflow', 'dist', 'index.mjs');
  if (!fs.existsSync(workflowModule)) {
    fail('Built Po workflow package is unavailable. Run pnpm build before checking examples.');
  }
  const { inspectWorkflowFile } = await import(pathToFileURL(workflowModule).href);
  const hostModule = path.join(root, 'packages', 'hosts', 'po-host-node', 'dist', 'index.mjs');
  if (!fs.existsSync(hostModule)) fail('Built Po Node host is unavailable. Run pnpm build before checking examples.');
  const { createNodePlatform } = await import(pathToFileURL(hostModule).href);
  const host = {
    cwd: root,
    homeDirectory: validationHome,
    temporaryDirectory: os.tmpdir(),
    fs: createNodePlatform().env(root),
  };
  for (const workflowName of workflowNames) {
    const inspection = await inspectWorkflowFile(path.join(workflowDirectory, workflowName), host).catch((error) =>
      fail(`Workflow ${workflowName} failed validation: ${error instanceof Error ? error.message : error}`),
    );
    if (inspection.jobOrder.length === 0) fail(`Workflow ${workflowName} has no jobs`);
  }
}

function validatePoExplain(homeDirectory) {
  const cliPath = path.join(root, 'packages', 'cli', 'po-cli', 'dist', 'bin', 'cli.mjs');
  if (!fs.existsSync(cliPath)) fail('Built Po CLI is unavailable. Run pnpm build before checking examples.');
  const env = {
    ...process.env,
    HOME: homeDirectory,
    PI_CODING_AGENT_DIR: path.join(homeDirectory, '.pi', 'agent'),
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith('PO_')) delete env[key];
  }
  for (const domains of ['engineering', 'blog', 'design']) {
    const explanation = runCheck(
      process.execPath,
      [cliPath, '--cwd', root, '--preset', 'examples', '--domains', domains, '--explain'],
      `Po explain for ${domains}`,
      { env },
    );
    if (
      domains === 'design' &&
      (!['design-workflow', 'ux-flow', 'po-design-principles', 'po-mobile-design', 'po-web-design'].every((name) =>
        explanation.includes(`plugins/design/skills/${name}/SKILL.md`),
      ) ||
        !/^agents: 1$/mu.test(explanation))
    ) {
      fail('Design-domain explain must discover the design plugin skills');
    }
  }
}

const validationHome = fs.mkdtempSync(path.join(os.tmpdir(), 'po-examples-check-'));
const previousPoHome = process.env.PO_HOME;
process.env.PO_HOME = path.join(validationHome, '.po');
try {
  // Exercise the example presets without depending on a contributor's active environment.
  fs.mkdirSync(process.env.PO_HOME);
  fs.copyFileSync(
    path.join(root, 'scripts/fixtures/example-presets.yaml'),
    path.join(process.env.PO_HOME, 'presets.yaml'),
  );
  validatePlugins();
  validateMarketplace('.claude-plugin/marketplace.json');
  await validateDomains(validationHome);
  await validatePreset(validationHome);
  await validateWorkflows();
  validatePoExplain(validationHome);
  process.stdout.write('Example plugins, domains, marketplaces, and workflows passed validation.\n');
} finally {
  if (previousPoHome === undefined) delete process.env.PO_HOME;
  else process.env.PO_HOME = previousPoHome;
  fs.rmSync(validationHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
