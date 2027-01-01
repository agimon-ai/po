// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SyncRuleDefinition as RuleDefinition, RuleOptions } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { type PoPackageManifest, projectPath, readPackageManifest } from './manifestEntries.js';
import { packageApiManifest } from './packageApi.js';

const CANONICAL_ROOTS = new Set([
  'bin',
  'constants',
  'dataTypes',
  'exports',
  'extensions',
  'models',
  'schemas',
  'services',
  'types',
]);
const RESOURCE_ROOTS = new Set(['prompts']);
const FORBIDDEN_ROOTS = new Set([
  'tui',
  'controllers',
  'tools',
  'adapters',
  'commands',
  'container',
  'containers',
  'providers',
  'agents',
  'api',
  'common',
  'components',
  'config',
  'delegation',
  'entries',
  'helpers',
  'interfaces',
  'misc',
  'protocol',
  'runs',
  'shared',
  'slash',
  'store',
  'tool',
  'utils',
  'workflow',
]);
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const HOST_PACKAGES = ['@earendil-works/pi-', 'inversify'];
const EXTERNAL_IMPLEMENTATION_ROOTS = [
  'adapters',
  'bin',
  'commands',
  'container',
  'containers',
  'providers',
  'exports',
  'extensions',
];
const ALLOWED_ROOT_DEPENDENCIES: Readonly<Record<string, ReadonlySet<string>>> = {
  constants: new Set(['constants']),
  dataTypes: new Set(['constants', 'dataTypes', 'types']),
  models: new Set(['constants', 'dataTypes', 'models', 'schemas', 'types']),
  exports: new Set(['constants', 'dataTypes', 'models', 'schemas', 'services', 'types']),
  extensions: new Set(['extensions', 'constants', 'dataTypes', 'models', 'schemas', 'services', 'types']),
  schemas: new Set(['constants', 'dataTypes', 'schemas', 'types']),
  services: new Set(['constants', 'dataTypes', 'models', 'schemas', 'services', 'types']),
  types: new Set(['constants', 'types']),
  bin: new Set(['bin', 'constants', 'dataTypes', 'models', 'schemas', 'services', 'types']),
};

const DEFAULT_COMPOSITION_PACKAGES = ['@agimon-ai/po-cli'];
const DEFAULT_COMPOSITION_PATHS = ['src/builders/server/runtime.ts'];
/** A copy of `FIXED_CORE_PACKAGES` in po-core, which this plugin cannot depend on; a test holds the two equal. */
export const DEFAULT_FIXED_CORE_PACKAGES = [
  '@agimon-ai/po-cli',
  '@agimon-ai/po-approval',
  '@agimon-ai/po-artifact',
  '@agimon-ai/po-audit-trail',
  '@agimon-ai/po-author',
  '@agimon-ai/po-autocompact',
  '@agimon-ai/po-autostop',
  '@agimon-ai/po-blocker',
  '@agimon-ai/po-builtin-tools',
  '@agimon-ai/po-cache',
  '@agimon-ai/po-config',
  '@agimon-ai/po-db',
  '@agimon-ai/po-domain',
  '@agimon-ai/po-environment',
  '@agimon-ai/po-federation',
  '@agimon-ai/po-home',
  '@agimon-ai/po-infinite-canvas',
  '@agimon-ai/po-intelligence',
  '@agimon-ai/po-lang',
  '@agimon-ai/po-mode',
  '@agimon-ai/po-notification',
  '@agimon-ai/po-preset',
  '@agimon-ai/po-profile',
  '@agimon-ai/po-pi-extension',
  '@agimon-ai/po-registry',
  '@agimon-ai/po-remote',
  '@agimon-ai/po-review',
  '@agimon-ai/po-scaffold',
  '@agimon-ai/po-network',
  '@agimon-ai/po-session-mcp',
  '@agimon-ai/po-skill',
  '@agimon-ai/po-ui',
  '@agimon-ai/po-vault',
  '@agimon-ai/po-wake',
];

/**
 * Package dependency tiers, lowest first. A package may import its own tier and
 * any tier below it. An upward import is rejected.
 *
 * A package's tier follows the workspace directory it lives in
 * (`PACKAGE_DIRECTORY_LAYERS`); `DEFAULT_PACKAGE_LAYERS` names only the exceptions.
 * These are dependency depth, not activation role: po-config and po-domain are
 * both fixed host core, but po-domain needs po-mcp, so the two cannot share a tier.
 *
 * Extensions share one tier because they legitimately compose each other
 * (po-plan needs po-user-feedback). Client shells
 * and apps sit with the host, so po-web and po-native may compose `layers/ui/*`
 * and po-identity without an allowlist while every lower tier stays strict.
 */
const DEFAULT_PACKAGE_LAYER_ORDER = ['contracts', 'platform', 'integration', 'extension', 'host'];
const PACKAGE_DIRECTORY_LAYERS: Readonly<Record<string, string>> = {
  'packages/core': 'contracts',
  'packages/hosts': 'contracts',
  'packages/utils': 'contracts',
  'packages/foundations': 'integration',
  'packages/default': 'extension',
  'packages/modes': 'extension',
  layers: 'extension',
  'packages/cli': 'host',
  'packages/clients': 'host',
  apps: 'host',
};
const WORKSPACE_MARKER = 'pnpm-workspace.yaml';
const DEFAULT_PACKAGE_LAYERS: Readonly<Record<string, string>> = {
  // The sink's Node telemetry library has no Po dependencies and backs core telemetry.
  '@agimon-ai/po-logsink': 'contracts',
  // Foundations that integration packages consume: mode, config, ui, the shared database and vault.
  '@agimon-ai/po-mode': 'platform',
  '@agimon-ai/po-config': 'platform',
  '@agimon-ai/po-ui': 'platform',
  '@agimon-ai/po-db': 'platform',
  // The query runtimes hosts inject into po/db. Below them, contracts name no dialect.
  '@agimon-ai/po-db-postgres': 'platform',
  '@agimon-ai/po-db-sqlite': 'platform',
  // The Node host opens SQLite with its query runtime, so it sits beside them.
  '@agimon-ai/po-host-node': 'platform',
  '@agimon-ai/po-vault': 'platform',
  // A default feature that fixed foundations (po-domain) build on.
  '@agimon-ai/po-mcp': 'integration',
};
const DEFAULT_INFRASTRUCTURE_PACKAGES = [
  '@agimon-ai/po-core',
  '@agimon-ai/po-hashline',
  '@agimon-ai/po-contract',
  '@agimon-ai/po-transport',
  '@agimon-ai/po-agent',
  '@agimon-ai/po-persist',
  '@agimon-ai/po-host-node',
];
const DEFAULT_FEATURE_PACKAGE_PREFIXES = ['@agimon-ai/po-'];
const DEFAULT_FOUNDATION_PACKAGES = [
  '@agimon-ai/po-core',
  '@agimon-ai/po-hashline',
  '@agimon-ai/po-contract',
  '@agimon-ai/po-transport',
  '@agimon-ai/po-agent',
  '@agimon-ai/po-persist',
  '@agimon-ai/po-host-node',
];
const DEFAULT_FOUNDATION_PACKAGE_PREFIXES = ['@agimon-ai/foundation-'];
const DEFAULT_FIXED_FEATURE_IDENTIFIERS = [
  'curatedComposition',
  'dispatcherExtension',
  'featureExtensionMap',
  'featureFactories',
  'featureMap',
  'featureNames',
  'featurePackages',
  'featureSlots',
  'fixedFeatures',
  'fixedFeatureSlots',
  'nativeAggregate',
  'nativeOwners',
  'selectedPackageExtension',
];
const LEGACY_PO_ENTRY_PATTERN = /(?:^|\/)extensions\/po\.(?:cjs|cts|js|mjs|mts|ts|tsx)$/i;
/** The po-build React Native frontend entry (poNative), a contribution entry rather than a native ABI. */
const NATIVE_FRONTEND_EXPORTS = new Set(['./extensions/native', './dist/extensions/native.mjs']);
const PUBLIC_ABI_REFERENCE_PATTERN =
  /(?:^|[/._-])(?:cordis|kernel|capabilities|native(?:[/_-][a-z0-9-]+)?)(?:$|[/._-])/i;
const PUBLIC_ABI_NAME_PATTERN = /^(?:Effect|Kernel|Native|Capabilities|CapabilityRoot)/;
const SOURCE_BUILD_ENTRY_PATTERN = /^\.?\/?src\//;
const TSDOWN_CONFIG_PATTERN = /(?:^|\/)tsdown\.config\.(?:cjs|cts|js|mjs|mts|ts)$/;
const CAPABILITIES_PACKAGE_FRAGMENT = 'po-capabilities';
const PACKAGE_MANIFEST_PATH = 'package.json';
const PO_PACKAGE_NAME = '@agimon-ai/po';
const PO_PACKAGE_PREFIX = `${PO_PACKAGE_NAME}-`;
const PO_CORE_PACKAGE = '@agimon-ai/po-core';
/**
 * The reserved ABI vocabulary keeps internal wiring out of public exports. A
 * package that owns one of those words as its whole public subject is exempt
 * for that word only, so the ban still holds for every other package.
 */
const ABI_VOCABULARY_OWNERS = new Map<string, RegExp>([['@agimon-ai/po-core', /kernel/i]]);
const EXTENSION_RUNNER_HOST_EXPORT = '@agimon-ai/po-core/extensionRunnerHost';

interface CleanArchitectureOptions {
  compositionPackages: string[];
  compositionPaths: string[];
  fixedCorePackages: string[];
  infrastructurePackages: string[];
  featurePackagePrefixes: string[];
  foundationPackages: string[];
  foundationPackagePrefixes: string[];
  fixedFeatureIdentifiers: string[];
}

interface ArchitectureManifest extends PoPackageManifest {
  poServer?: unknown;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
}

function stringListOption(options: Readonly<RuleOptions> | undefined, key: string, fallback: string[]): string[] {
  const configured = options?.[key];
  return Array.isArray(configured) && configured.every((value): value is string => typeof value === 'string')
    ? [...configured]
    : [...fallback];
}

function stringRecordOption(
  options: Readonly<RuleOptions> | undefined,
  key: string,
  fallback: Readonly<Record<string, string>>,
): Record<string, string> {
  const configured = options?.[key];
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return { ...fallback };
  const entries = Object.entries(configured).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  return entries.length > 0 ? Object.fromEntries(entries) : { ...fallback };
}

function cleanArchitectureOptions(options: Readonly<RuleOptions> | undefined): CleanArchitectureOptions {
  return {
    compositionPackages: stringListOption(options, 'compositionPackages', DEFAULT_COMPOSITION_PACKAGES),
    compositionPaths: stringListOption(options, 'compositionPaths', DEFAULT_COMPOSITION_PATHS),
    fixedCorePackages: stringListOption(options, 'fixedCorePackages', DEFAULT_FIXED_CORE_PACKAGES),
    infrastructurePackages: stringListOption(options, 'infrastructurePackages', DEFAULT_INFRASTRUCTURE_PACKAGES),
    featurePackagePrefixes: stringListOption(options, 'featurePackagePrefixes', DEFAULT_FEATURE_PACKAGE_PREFIXES),
    foundationPackages: stringListOption(options, 'foundationPackages', DEFAULT_FOUNDATION_PACKAGES),
    foundationPackagePrefixes: stringListOption(
      options,
      'foundationPackagePrefixes',
      DEFAULT_FOUNDATION_PACKAGE_PREFIXES,
    ),
    fixedFeatureIdentifiers: stringListOption(options, 'fixedFeatureIdentifiers', DEFAULT_FIXED_FEATURE_IDENTIFIERS),
  };
}

function readSource(filePath: string): ts.SourceFile | null {
  if (!fs.existsSync(filePath) || !SOURCE_EXTENSIONS.has(path.extname(filePath))) return null;
  return ts.createSourceFile(filePath, fs.readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true);
}

function isPoPackageName(packageName: string | undefined): boolean {
  return packageName === PO_PACKAGE_NAME || packageName?.startsWith(PO_PACKAGE_PREFIX) === true;
}

function extensionRunnerHostConnectorNames(sourceFile: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteralLike(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== EXTENSION_RUNNER_HOST_EXPORT
    ) {
      continue;
    }
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if ((element.propertyName ?? element.name).text === 'connectPoExtensionRunnerHost') names.add(element.name.text);
    }
  }
  return names;
}

function normalizedParts(filePath: string): string[] {
  return filePath.split(path.sep).filter(Boolean);
}

function sourceRoot(filePath: string): string | undefined {
  const parts = normalizedParts(filePath);
  const sourceIndex = parts.lastIndexOf('src');
  return sourceIndex >= 0 ? parts[sourceIndex + 1] : undefined;
}

/**
 * A type-only import is erased at build time. It imposes no runtime dependency
 * and leaves the module independently constructible, so it does not count
 * against a boundary that exists to protect runtime independence.
 */
export function isTypeOnlyImport(node: ts.Node): boolean {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    return (
      clause?.isTypeOnly === true ||
      (clause?.namedBindings !== undefined &&
        clause.name === undefined &&
        ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.every((element) => element.isTypeOnly))
    );
  }
  return ts.isExportDeclaration(node) && node.isTypeOnly;
}

function collectRuntimeSpecifiers(sourceFile: ts.SourceFile): string[] {
  return collectSpecifiers(sourceFile, { runtimeOnly: true });
}

function collectSpecifiers(sourceFile: ts.SourceFile, options?: { runtimeOnly?: boolean }): string[] {
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      !(options?.runtimeOnly === true && isTypeOnlyImport(node))
    ) {
      specifiers.push(node.moduleSpecifier.text);
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0]!)
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

function collectStringLiterals(sourceFile: ts.SourceFile): string[] {
  const values: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) values.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return values;
}

function collectObjectStrings(value: unknown, includeKeys = false): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap((entry) => collectObjectStrings(entry, includeKeys));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, entry]) => [
    ...(includeKeys ? [key] : []),
    ...collectObjectStrings(entry, includeKeys),
  ]);
}

function collectObjectKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(collectObjectKeys);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, entry]) => [key, ...collectObjectKeys(entry)]);
}

function packageNameFromSpecifier(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
}

function startsWithAny(value: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => value.startsWith(prefix));
}

function isFeaturePackage(packageName: string, options: CleanArchitectureOptions): boolean {
  return (
    startsWithAny(packageName, options.featurePackagePrefixes) &&
    !options.fixedCorePackages.includes(packageName) &&
    !options.infrastructurePackages.includes(packageName)
  );
}

function isFoundationPackage(packageName: string, options: CleanArchitectureOptions): boolean {
  return (
    options.foundationPackages.includes(packageName) || startsWithAny(packageName, options.foundationPackagePrefixes)
  );
}

function isCompositionPath(relativePath: string, options: CleanArchitectureOptions): boolean {
  if (options.compositionPaths.includes(relativePath)) return true;
  const fileName = path.posix.basename(relativePath).replace(/\.(?:cts|mts|ts|tsx)$/, '');
  return /(?:composition|composer|extensionassembler)/i.test(fileName);
}

function normalizedIdentifier(value: string): string {
  return value.replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function isFixedFeatureIdentifier(value: string, options: CleanArchitectureOptions): boolean {
  const normalized = normalizedIdentifier(value);
  const configured = new Set(options.fixedFeatureIdentifiers.map(normalizedIdentifier));
  if (configured.has(normalized)) return true;
  return /^(?:fixed)?feature(?:name|package|extension)?(?:declarations?|factories|map|names?|packages?|slots?)$/.test(
    normalized,
  );
}

function collectForbiddenIdentifiers(sourceFile: ts.SourceFile, options: CleanArchitectureOptions): string[] {
  const identifiers = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && isFixedFeatureIdentifier(node.text, options)) identifiers.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...identifiers].sort();
}

function isForbiddenAbiReference(value: string): boolean {
  return PUBLIC_ABI_REFERENCE_PATTERN.test(value.replaceAll('\\', '/'));
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : bindingNames(element.name)));
}

function exportedDeclarationNames(sourceFile: ts.SourceFile): string[] {
  const names = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) names.add(element.name.text);
      continue;
    }
    if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression)) {
      names.add(statement.expression.text);
      continue;
    }
    const exported =
      ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        for (const name of bindingNames(declaration.name)) names.add(name);
      }
      continue;
    }
    if (
      (ts.isClassDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isFunctionDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isModuleDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)) &&
      statement.name
    ) {
      names.add(statement.name.text);
    }
  }
  return [...names].sort();
}

function publicSourcePath(relativePath: string): boolean {
  return /^src\/(?:index|exports\/)/.test(relativePath);
}

function publicSourceAbiReferences(sourceFile: ts.SourceFile, packageName: string | undefined): string[] {
  const owned = packageName === undefined ? undefined : ABI_VOCABULARY_OWNERS.get(packageName);
  const references = collectSpecifiers(sourceFile).filter(isForbiddenAbiReference);
  references.push(...exportedDeclarationNames(sourceFile).filter((name) => PUBLIC_ABI_NAME_PATTERN.test(name)));
  const remaining = owned === undefined ? references : references.filter((reference) => !owned.test(reference));
  return [...new Set(remaining)].sort();
}

function dependencyNames(manifest: ArchitectureManifest): string[] {
  return [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ];
}

/**
 * Directory-level check of the source vocabulary.
 *
 * po-folder-layout only sees files, so a root that is empty, or one whose
 * files are all pure re-exports, slips past it. An empty `src/tool` left behind
 * by a migration is invisible to every file-based rule but still shows up as
 * package structure to anyone reading the tree. This runs once per package, off
 * package.json, and reads the directory listing directly.
 */
function sourceRootVocabularyViolations(configRoot: string): string[] {
  const sourceDirectory = path.join(configRoot, 'src');
  if (!fs.existsSync(sourceDirectory)) return [];

  const offenders: string[] = [];
  for (const entry of fs.readdirSync(sourceDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
        offenders.push(`loose source file src/${entry.name}`);
      }
      continue;
    }
    if (CANONICAL_ROOTS.has(entry.name) || RESOURCE_ROOTS.has(entry.name)) {
      continue;
    }
    const empty = fs.readdirSync(path.join(sourceDirectory, entry.name)).length === 0;
    offenders.push(empty ? `empty leftover root src/${entry.name}` : `noncanonical root src/${entry.name}`);
  }
  return offenders.length > 0 ? [`source vocabulary: ${offenders.sort().join('; ')}`] : [];
}

function packageManifestViolations(
  manifest: ArchitectureManifest,
  configRoot: string,
  options: CleanArchitectureOptions,
): string[] {
  const violations: string[] = [];
  const serialized = JSON.stringify(manifest) ?? '';
  if (serialized.includes(CAPABILITIES_PACKAGE_FRAGMENT)) {
    violations.push('po-capabilities must not be declared or referenced');
  }

  const exportReferences = collectObjectStrings(manifest.exports, true);
  const legacyExports = exportReferences.filter((reference) => LEGACY_PO_ENTRY_PATTERN.test(reference));
  if (legacyExports.length > 0) violations.push(`legacy extensions/po export: ${legacyExports.join(', ')}`);
  // Pi's factory signature has no Context parameter, so this one versioned
  // contracts-owned bootstrap is the intentional exception to the public ABI
  // ban. Feature packages may consume it but may not publish a competing host.
  // The generated React Native frontend entry is a contribution entry like ./extensions/web.
  const forbiddenAbi = exportReferences.filter(
    (reference) =>
      isForbiddenAbiReference(reference) &&
      !NATIVE_FRONTEND_EXPORTS.has(reference) &&
      !(manifest.name === PO_CORE_PACKAGE && reference === './cordis-host'),
  );
  if (forbiddenAbi.length > 0) violations.push(`public native/extension runner ABI export: ${forbiddenAbi.join(', ')}`);

  if (manifest.name && isFoundationPackage(manifest.name, options)) {
    const featureDependencies = dependencyNames(manifest).filter((name) => isFeaturePackage(name, options));
    const fixedDeclarations = collectObjectKeys(manifest).filter((name) => isFixedFeatureIdentifier(name, options));
    if (featureDependencies.length > 0) {
      violations.push(`foundation package declares feature dependencies: ${featureDependencies.join(', ')}`);
    }
    if (fixedDeclarations.length > 0) {
      violations.push(`foundation package declares fixed features: ${fixedDeclarations.join(', ')}`);
    }
  }

  violations.push(...undeclaredFixedCoreViolations(manifest, configRoot, options));
  const nativeViolation = packageApiManifest.check?.(path.join(configRoot, PACKAGE_MANIFEST_PATH), configRoot);
  if (nativeViolation) violations.push(nativeViolation);
  violations.push(...sourceRootVocabularyViolations(configRoot));
  return violations;
}

/**
 * The host resolves fixed core entries with import.meta.resolve, so a fixed core
 * package it does not declare works in the workspace, where pnpm links every
 * sibling, and fails only once the tarball is installed somewhere else. Only
 * packages that exist beside this one are required: the list also names packages
 * a migration has not created yet.
 */
function undeclaredFixedCoreViolations(
  manifest: ArchitectureManifest,
  configRoot: string,
  options: CleanArchitectureOptions,
): string[] {
  if (!manifest.name || !options.compositionPackages.includes(manifest.name)) return [];
  const declared = new Set(Object.keys(manifest.dependencies ?? {}));
  const missing = options.fixedCorePackages
    .filter((name) => name !== manifest.name && !declared.has(name))
    .filter((name) => siblingPackageExists(configRoot, name))
    .sort();
  return missing.length > 0 ? [`fixed core packages missing from dependencies: ${missing.join(', ')}`] : [];
}

function siblingPackageExists(configRoot: string, packageName: string): boolean {
  const directory = packageName.split('/').pop();
  if (!directory) return false;
  const manifestPath = path.join(path.dirname(configRoot), directory, PACKAGE_MANIFEST_PATH);
  return readPackageManifest(path.dirname(manifestPath))?.name === packageName;
}

function sourceArchitectureViolations(
  relativePath: string,
  sourceFile: ts.SourceFile,
  manifest: ArchitectureManifest,
  options: CleanArchitectureOptions,
): string[] {
  const violations: string[] = [];
  const packageName = manifest.name ?? '';
  const specifiers = collectSpecifiers(sourceFile);
  if (isPoPackageName(manifest.name) && (relativePath.startsWith('src/') || relativePath.startsWith('generated/'))) {
    if (
      relativePath === 'src/extensions/pi.ts' ||
      relativePath === 'generated/pi.ts' ||
      specifiers.some((specifier) =>
        /(?:@agimon-ai\/po-core\/(?:piExtension|runtimePiExtension)|(?:^|\/)piExtension(?:\.[cm]?ts)?)$/u.test(
          specifier,
        ),
      )
    ) {
      violations.push(
        'Po-owned Pi authoring entries and helpers are retired. Use native server, web, or MCP surfaces.',
      );
    }
  }
  // Only shipped source is checked: the packaging guard that bans this fragment
  // from tarballs has to name it, and that guard lives under tests.
  const capabilityReferences = relativePath.startsWith('src/')
    ? collectStringLiterals(sourceFile).filter((value) => value.includes(CAPABILITIES_PACKAGE_FRAGMENT))
    : [];
  if (capabilityReferences.length > 0) violations.push('po-capabilities must not be referenced');

  if (relativePath.startsWith('src/') && options.compositionPackages.includes(packageName)) {
    if (isCompositionPath(relativePath, options)) {
      const featureImports = specifiers
        .map(packageNameFromSpecifier)
        .filter((specifier) => isFeaturePackage(specifier, options));
      if (featureImports.length > 0) {
        violations.push(`Po composition imports feature packages: ${[...new Set(featureImports)].join(', ')}`);
      }
    }
    const fixedIdentifiers = collectForbiddenIdentifiers(sourceFile, options);
    if (fixedIdentifiers.length > 0) {
      violations.push(`Po composition contains fixed feature maps or slots: ${fixedIdentifiers.join(', ')}`);
    }
  }

  if (relativePath.startsWith('src/') && isFoundationPackage(packageName, options)) {
    const featureImports = specifiers
      .map(packageNameFromSpecifier)
      .filter((specifier) => isFeaturePackage(specifier, options));
    const declarations = collectForbiddenIdentifiers(sourceFile, options);
    if (featureImports.length > 0) {
      violations.push(`foundation package imports feature packages: ${[...new Set(featureImports)].join(', ')}`);
    }
    if (declarations.length > 0) {
      violations.push(`foundation package declares fixed features: ${declarations.join(', ')}`);
    }
  }

  if (publicSourcePath(relativePath)) {
    const abiReferences = publicSourceAbiReferences(sourceFile, packageName);
    if (abiReferences.length > 0) {
      violations.push(`public source exports native/extension runner ABI: ${abiReferences.join(', ')}`);
    }
  }

  if (TSDOWN_CONFIG_PATTERN.test(relativePath)) {
    const buildEntries = collectStringLiterals(sourceFile).filter((entry) => SOURCE_BUILD_ENTRY_PATTERN.test(entry));
    const legacyEntries = buildEntries.filter((entry) => LEGACY_PO_ENTRY_PATTERN.test(entry));
    const abiEntries = buildEntries.filter(isForbiddenAbiReference);
    if (legacyEntries.length > 0) violations.push(`legacy extensions/po build entry: ${legacyEntries.join(', ')}`);
    if (abiEntries.length > 0) violations.push(`public native/Effect build entry: ${abiEntries.join(', ')}`);
  }

  return violations;
}

function containsRuntimeSchema(node: ts.Node): boolean {
  if (
    ts.isCallExpression(node) &&
    ((ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      ['Type', 'z'].includes(node.expression.expression.text) &&
      node.expression.name.text !== 'toJSONSchema') ||
      (ts.isIdentifier(node.expression) && ['Type', 'z'].includes(node.expression.text)))
  ) {
    return true;
  }
  return node.getChildren().some(containsRuntimeSchema);
}

export function isPureReExportModule(sourceFile: ts.SourceFile): boolean {
  return (
    sourceFile.statements.length > 0 &&
    sourceFile.statements.every(
      (statement) => ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined,
    )
  );
}

function relativeImportRoot(filePath: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  return sourceRoot(path.resolve(path.dirname(filePath), specifier));
}

/** Host entry modules compose the package's inward-facing declarations. */
function isCompositionAdapter(filePath: string, configRoot: string): boolean {
  const relativePath = projectPath(filePath, configRoot);
  return relativePath === 'src/extensions/server.ts' || relativePath === 'generated/server.ts';
}

export const poFolderLayout: RuleDefinition = {
  preflight: true,
  rule: 'Po source modules use the canonical root vocabulary, with src/exports as the public boundary',
  rationale: 'One predictable folder vocabulary makes package boundaries navigable and mechanically enforceable.',
  check(filePath) {
    if (!fs.existsSync(filePath)) return null;
    const root = sourceRoot(filePath);
    if (!root || root === 'index.ts' || CANONICAL_ROOTS.has(root) || RESOURCE_ROOTS.has(root)) {
      return null;
    }
    const sourceFile = readSource(filePath);
    if (sourceFile && isPureReExportModule(sourceFile) && !FORBIDDEN_ROOTS.has(root)) return null;
    const detail = FORBIDDEN_ROOTS.has(root)
      ? `Legacy root "${root}" is forbidden.`
      : `Unknown root "${root}" is not canonical.`;
    return `${detail} Move host-neutral implementation under services, models, constants, schemas, or types. Put host-specific contributions under named routes in extensions, browser code beside the routed file that renders it in src/extensions/**/(frontend)/_components (.tsx) and _lib (.ts), public re-exports under flat exports, and Help resources under prompts.`;
  },
};

export const publicExportBoundary: RuleDefinition = {
  preflight: true,
  rule: 'Pure forwarding modules may exist only under src/exports',
  rationale:
    'A single manifest-facing boundary keeps compatibility facades from becoming a parallel internal architecture.',
  check(filePath) {
    const sourceFile = readSource(filePath);
    if (!sourceFile || !isPureReExportModule(sourceFile) || sourceRoot(filePath) === 'exports') return null;
    return 'Move this public facade under src/exports and import its canonical implementation directly everywhere else.';
  },
};

export const noInternalPublicImport: RuleDefinition = {
  preflight: true,
  rule: 'Implementation modules never import src/exports or their own package public subpaths',
  rationale:
    'Internal code should depend on canonical implementations rather than cycling through compatibility facades.',
  check(filePath, configRoot) {
    const root = sourceRoot(filePath);
    if (!root || root === 'exports') return null;
    const sourceFile = readSource(filePath);
    if (!sourceFile) return null;
    const packageName = readPackageManifest(configRoot)?.name;
    const blocked = collectSpecifiers(sourceFile).filter((specifier) => {
      if (relativeImportRoot(filePath, specifier) === 'exports') return true;
      return packageName !== undefined && (specifier === packageName || specifier.startsWith(`${packageName}/`));
    });
    const uniqueBlocked = [...new Set(blocked)];
    return uniqueBlocked.length > 0
      ? `Implementation imports public package facades: ${uniqueBlocked.join(', ')}`
      : null;
  },
};

export const poLayerBoundary: RuleDefinition = {
  preflight: true,
  rule: 'Extensions compose services and models through explicit inward dependencies',
  rationale:
    'Named routed surfaces own host concerns while a small universal dependency direction keeps policy host-neutral.',
  check(filePath, configRoot) {
    const root = sourceRoot(filePath);
    const allowedRoots = isCompositionAdapter(filePath, configRoot)
      ? ALLOWED_ROOT_DEPENDENCIES.extensions
      : root
        ? ALLOWED_ROOT_DEPENDENCIES[root]
        : undefined;
    if (!root || !allowedRoots) return null;
    const sourceFile = readSource(filePath);
    if (!sourceFile || isPureReExportModule(sourceFile)) return null;
    const blocked = collectRuntimeSpecifiers(sourceFile).filter((specifier) => {
      const targetRoot = relativeImportRoot(filePath, specifier);
      return targetRoot !== undefined && !allowedRoots.has(targetRoot);
    });
    const uniqueBlocked = [...new Set(blocked)];
    return uniqueBlocked.length > 0 ? `Layer imports forbidden dependencies: ${uniqueBlocked.join(', ')}` : null;
  },
};

const RELATIVE_IMPORT_EXTENSION = /\.(?:cts|js|mjs|mts|ts|tsx)$/;
const BARREL_INDEX_SUFFIX = /\/index$/;

export const cleanImportPath: RuleDefinition = {
  preflight: true,
  rule: 'Relative imports carry no file extension and no /index suffix',
  rationale:
    'One module has one spelling. Extensions and explicit /index give the same file several import paths, so moving or barrelling it silently leaves both forms behind and deduplication, refactoring, and go-to-definition all degrade.',
  check(filePath) {
    const sourceFile = readSource(filePath);
    if (!sourceFile) return null;
    const offenders = collectSpecifiers(sourceFile).filter((specifier) => {
      if (!specifier.startsWith('.')) return false;
      const withoutExtension = specifier.replace(RELATIVE_IMPORT_EXTENSION, '');
      return RELATIVE_IMPORT_EXTENSION.test(specifier) || BARREL_INDEX_SUFFIX.test(withoutExtension);
    });
    const unique = [...new Set(offenders)];
    return unique.length > 0 ? `Drop the extension and any /index suffix: ${unique.join(', ')}` : null;
  },
};

const PORT_NAME_PATTERN = /^I[A-Z]/;

// This foundation is the Node adapter that owns Pi discovery and the existing runner ABI connection.
const PI_EXTENSION_HOST_PATH =
  /(?:^|[\\/])packages[\\/]foundations[\\/]po-pi-extension[\\/]src[\\/]services[\\/](?:piExtensionHost|piSessionEntries)[\\/]/u;

export const noAmbientHostAccess: RuleDefinition = {
  preflight: true,
  rule: 'Services do not bootstrap plugin hosts or wire the Pi event bus',
  rationale:
    'Services own application logic. Host capabilities go through Effect platform contracts (po/fs, po/shell, po/sqlite), an injected PoPlatform, or a named Node-only module. Host registration and lifecycle ownership belong to extension helpers.',
  check(filePath) {
    if (sourceRoot(filePath) !== 'services') return null;
    const sourceFile = readSource(filePath);
    if (!sourceFile || isPureReExportModule(sourceFile)) return null;
    const found = new Set<string>();
    const connectors = extensionRunnerHostConnectorNames(sourceFile);
    const piReceivers = new Set<string>();
    const discover = (node: ts.Node): void => {
      if (
        ts.isParameter(node) &&
        ts.isIdentifier(node.name) &&
        node.type &&
        /\bExtensionAPI\b/.test(node.type.getText(sourceFile))
      )
        piReceivers.add(node.name.text);
      ts.forEachChild(node, discover);
    };
    discover(sourceFile);
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        connectors.has(node.expression.text) &&
        !PI_EXTENSION_HOST_PATH.test(filePath)
      )
        found.add('connectPoExtensionRunnerHost');
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        piReceivers.has(node.expression.expression.text) &&
        /^(?:on|register[A-Z])/.test(node.expression.name.text)
      )
        found.add(`Pi.${node.expression.name.text}`);
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'globalThis' &&
        /po|cordis|piHost/i.test(node.name.text)
      )
        found.add(`globalThis.${node.name.text}`);
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return found.size
      ? `Service accesses plugin host wiring: ${[...found].sort().join(', ')}. Declare contributions in the extension helper.`
      : null;
  },
};

const SYNC_CONFIG_SHIM_NAMES = new Set([
  'loadPoConfig',
  'loadPoConfigAsync',
  'loadPoConfigLenient',
  'loadPoConfigLayers',
  'loadPresetsConfig',
  'loadPresetsConfigLenient',
  'loadHarnessState',
  'getSessionHarnessState',
]);
const RUNTIME_SYNC_SHIM_ROOTS = new Set(['extensions', 'services', 'schemas', 'models', 'web', 'utils', 'constants']);

const PO_CONFIG_READERS = new Set([
  'readPoConfig',
  'readPoConfigLayers',
  'readPoConfigLenient',
  'readAdmittedPoConfig',
  'readPlanningConfig',
  'readGlobalSettingsLayer',
  'readHostMarketplaceOrigin',
  'createAdmittedConfigSources',
  'createHostConfigService',
  'createWorkspaceConfigService',
]);

// Omitting the origin on these compatibility APIs silently reads the machine file.
const catalogOriginIndex = new Map([
  ['loadDomains', 2],
  ['loadDomainsAsync', 5],
  ['resolvePluginEntries', 4],
  ['resolvePluginEntriesAsync', 7],
  ['resolveSharedSkills', 3],
]);

function findConfigReads(
  source: ts.SourceFile,
  aliases: Map<string, string>,
  namespaces: Set<string>,
  configImports: Set<string>,
  found: Set<string>,
) {
  const paths = new Set<string>();
  function name(expr: ts.Expression): string {
    if (ts.isIdentifier(expr)) return aliases.get(expr.text) ?? expr.text;
    return ts.isPropertyAccessExpression(expr) ? expr.name.text : '';
  }
  function configPath(expr: ts.Expression): boolean {
    if (ts.isIdentifier(expr)) return paths.has(expr.text);
    if (ts.isStringLiteralLike(expr) || ts.isTemplateExpression(expr)) {
      const text = ts.isTemplateExpression(expr) ? expr.templateSpans.at(-1)?.literal.text : expr.text;
      return !!text && path.win32.basename(text) === 'config.yaml';
    }
    if (!ts.isCallExpression(expr)) return false;
    const fn = name(expr.expression);
    if (fn === 'globalPoConfigPath' || fn === 'repositoryPoConfigPath') return true;
    const last = expr.arguments.at(-1);
    return (fn === 'join' || fn === 'resolve') && !!last && configPath(last);
  }
  function visit(node: ts.Node) {
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      namespaces.has(node.expression.text)
    ) {
      const member = node.name.text;
      if (PO_CONFIG_READERS.has(member) || SYNC_CONFIG_SHIM_NAMES.has(member)) found.add(member);
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      configPath(node.initializer)
    )
      paths.add(node.name.text);
    if (ts.isCallExpression(node)) {
      const fn = name(node.expression);
      const position = catalogOriginIndex.get(fn);
      const callee = node.expression;
      if (
        position !== undefined &&
        (ts.isIdentifier(callee)
          ? configImports.has(callee.text)
          : ts.isPropertyAccessExpression(callee) &&
            ts.isIdentifier(callee.expression) &&
            namespaces.has(callee.expression.text))
      ) {
        const origin = node.arguments[position];
        if (!origin || (ts.isIdentifier(origin) && origin.text === 'undefined'))
          found.add(fn + ' without host authority');
      }
      const index = ['readTextIfExists', 'readPoConfigSourcesAsync'].includes(fn)
        ? 1
        : ['readFile', 'readFileSync', 'readTextFile', 'readPoConfigSources'].includes(fn)
          ? 0
          : -1;
      const target = node.arguments[index];
      if (target && configPath(target)) found.add(fn + ' on config.yaml');
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

export const noSyncConfigShims: RuleDefinition = {
  preflight: true,
  rule: 'Runtime plugins use injected Po settings instead of config loaders, direct config.yaml reads or sync shims',
  rationale: 'Po owns config.yaml reads so plugins share live session settings and use authorized saved sources.',
  check(filePath, configRoot) {
    const root = sourceRoot(filePath);
    if (!root || !RUNTIME_SYNC_SHIM_ROOTS.has(root)) return null;
    const base = path.basename(filePath);
    if (base === 'sync.ts' || base === 'sync.edge.ts') return null;
    const sourceFile = readSource(filePath);
    if (!sourceFile || isPureReExportModule(sourceFile)) return null;
    const owner = readPackageManifest(configRoot)?.name === '@agimon-ai/po-config';
    const aliases = new Map<string, string>();
    const namespaces = new Set<string>();
    const configImports = new Set<string>();
    const found = new Set<string>();
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) || isTypeOnlyImport(statement)) continue;
      if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const specifier = statement.moduleSpecifier.text;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (!element.isTypeOnly && element.propertyName) aliases.set(element.name.text, element.propertyName.text);
        }
      }
      if (!owner && specifier === '@agimon-ai/po-browse-tool' && bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements)
          if (!element.isTypeOnly && (element.propertyName ?? element.name).text === 'readBrowseSettings')
            found.add('readBrowseSettings');
      }
      if (specifier !== '@agimon-ai/po-config' && !specifier.startsWith('@agimon-ai/po-config/')) continue;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      if (specifier === '@agimon-ai/po-config/sync') {
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (!element.isTypeOnly) found.add((element.propertyName ?? element.name).text);
          }
        } else {
          found.add(specifier);
        }
        continue;
      }
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        const imported = (element.propertyName ?? element.name).text;
        configImports.add(element.name.text);
        if (SYNC_CONFIG_SHIM_NAMES.has(imported) || (!owner && PO_CONFIG_READERS.has(imported))) found.add(imported);
      }
    }
    if (!owner) findConfigReads(sourceFile, aliases, namespaces, configImports, found);
    return found.size
      ? `Runtime config bypass: ${[...found].sort().join(', ')}. Use PO_CONFIG_CONTRACT for live settings, PO_HOST_CONFIG_CONTRACT or PO_WORKSPACE_CONFIG_CONTRACT for saved settings, and async readers for presets or harness state.`
      : null;
  },
};

export const flatServiceLayout: RuleDefinition = {
  preflight: true,
  rule: 'Services live under src/services/<serviceName> with an index.ts entry or a Node-only sync.ts entry',
  rationale: 'Each service owns its implementation and local contracts in one predictable folder.',
  check(filePath, configRoot) {
    if (projectPath(filePath, configRoot) !== PACKAGE_MANIFEST_PATH) return null;
    const directory = path.join(configRoot, 'src/services');
    if (!fs.existsSync(directory)) return null;
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    const flat = entries.filter((entry) => entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name)));
    if (flat.length)
      return `Move flat service files into src/services/<serviceName>/index.ts: ${flat
        .map((entry) => entry.name)
        .sort()
        .join(', ')}.`;
    const missing = entries.filter((entry) => {
      if (!entry.isDirectory()) return false;
      const service = path.join(directory, entry.name);
      if (fs.existsSync(path.join(service, 'index.ts'))) return false;
      const files = fs.readdirSync(service, { recursive: true, withFileTypes: true });
      return (
        !files.some((file) => file.isFile() && file.name === 'sync.ts' && file.parentPath === service) ||
        files.some(
          (file) =>
            file.isFile() &&
            SOURCE_EXTENSIONS.has(path.extname(file.name)) &&
            file.name !== 'sync.ts' &&
            file.name !== 'type.ts',
        )
      );
    });
    return missing.length
      ? `Service folders require an index.ts entry unless Node-only (sync.ts): ${missing
          .map((entry) => entry.name)
          .sort()
          .join(', ')}.`
      : null;
  },
};

export const portsDeclaredInTypes: RuleDefinition = {
  preflight: true,
  rule: 'Service ports live in local type.ts or shared src/types contracts',
  rationale: 'Local contracts belong with their service; shared contracts have a distinct public type boundary.',
  check(filePath) {
    const root = sourceRoot(filePath);
    if (!root || root === 'types' || (root === 'services' && path.basename(filePath) === 'type.ts')) return null;
    const sourceFile = readSource(filePath);
    if (!sourceFile) return null;

    const ports = sourceFile.statements
      .filter(
        (statement) =>
          (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) &&
          ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true &&
          PORT_NAME_PATTERN.test(statement.name.text),
      )
      .map((statement) => (statement as ts.InterfaceDeclaration).name.text);

    return ports.length > 0
      ? `Move ${ports.sort().join(', ')} to the owning services/<serviceName>/type.ts or shared src/types and import it from there.`
      : null;
  },
};

export const noForwardingModule: RuleDefinition = {
  preflight: true,
  rule: 'A module must not exist only to forward another module',
  rationale:
    'A file whose whole body is a re-export adds a name and a hop without adding behavior. It hides where a symbol really lives, defeats go-to-definition, and lets two import paths for the same thing drift apart. Import the canonical module directly. src/exports is the one exception, because the package manifest requires a file at each published subpath.',
  check(filePath, configRoot) {
    const root = sourceRoot(filePath);
    if (!root || root === 'exports') return null;
    const relativePath = projectPath(filePath, configRoot);
    if (!relativePath) return null;
    const sourceFile = readSource(filePath);
    if (!sourceFile || !isPureReExportModule(sourceFile)) return null;
    return 'This module only forwards another. Delete it and import the canonical module directly, or move it under src/exports if it is a published subpath.';
  },
};

const PI_SERVICE_UTILITIES = new Set([
  'CONFIG_DIR_NAME',
  'loadSkillsFromDir',
  'formatSkillsForPrompt',
  'createSyntheticSourceInfo',
  'getAgentDir',
  'loadSkills',
  'stripFrontmatter',
  'buildSessionContext',
  'DEFAULT_COMPACTION_SETTINGS',
  'generateSummary',
  'sessionEntryToContextMessages',
  'serializeConversation',
  'isAssistantMessageWithUsage',
  'generateDiffString',
  'generateUnifiedPatch',
  'withFileMutationQueue',
  'DEFAULT_MAX_BYTES',
  'DEFAULT_MAX_LINES',
  'formatSize',
  'truncateHead',
  'truncateTail',
  'truncateLine',
  'formatDimensionNote',
  'resizeImage',
]);

function isNamedServiceImport(source: ts.SourceFile, specifier: string, allowed: ReadonlySet<string>): boolean {
  let imports = 0;
  let unsafe = false;
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      node.moduleSpecifier.text === specifier
    ) {
      imports += 1;
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      if (clause?.isTypeOnly) return;
      if (
        clause?.name ||
        !bindings ||
        !ts.isNamedImports(bindings) ||
        bindings.elements.some((entry) => !entry.isTypeOnly && !allowed.has((entry.propertyName ?? entry.name).text))
      )
        unsafe = true;
    }
    if (
      ts.isCallExpression(node) &&
      node.arguments.some((argument) => ts.isStringLiteralLike(argument) && argument.text === specifier)
    )
      unsafe = true;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return imports > 0 && !unsafe;
}

// po-core governs its own durable runtime use with vibe-lint-plugin-po-core; extension services take only po-agent's
// env contracts and the portable entries that never load the harness.
const AGENT_SERVICE_ENTRIES = new Set([
  '@agimon-ai/po-agent/sessionFormat',
  '@agimon-ai/po-agent/env',
  '@agimon-ai/po-agent/images',
  '@agimon-ai/po-agent/modelFallback',
  '@agimon-ai/po-agent/sessionFiles',
  '@agimon-ai/po-agent/tokenCount',
  '@agimon-ai/po-agent/tokenEstimate',
]);
function allowedHostServiceImport(source: ts.SourceFile, specifier: string): boolean {
  return (
    specifier === '@earendil-works/pi-coding-agent' && isNamedServiceImport(source, specifier, PI_SERVICE_UTILITIES)
  );
}

function blockedAgentImport(specifier: string): boolean {
  return (
    (specifier === '@agimon-ai/po-agent' || specifier.startsWith('@agimon-ai/po-agent/')) &&
    !AGENT_SERVICE_ENTRIES.has(specifier)
  );
}

export const serviceBoundary: RuleDefinition = {
  preflight: true,
  rule: 'Services do not depend on host entries, controllers, tools, or obsolete adapter and container layers',
  rationale:
    'Services own package logic and may use Node APIs, while host registration and request handling stay in outer layers.',
  check(filePath) {
    if (sourceRoot(filePath) !== 'services') return null;
    const sourceFile = readSource(filePath);
    if (!sourceFile || isPureReExportModule(sourceFile)) return null;
    const blocked = collectRuntimeSpecifiers(sourceFile).filter((specifier) => {
      if (
        HOST_PACKAGES.some((packageName) => specifier.startsWith(packageName)) &&
        !(specifier === '@earendil-works/pi-coding-agent' && PI_EXTENSION_HOST_PATH.test(filePath)) &&
        !allowedHostServiceImport(sourceFile, specifier)
      )
        return true;
      if (blockedAgentImport(specifier)) return true;
      const targetRoot = relativeImportRoot(filePath, specifier);
      return targetRoot ? EXTERNAL_IMPLEMENTATION_ROOTS.includes(targetRoot) : false;
    });
    return blocked.length > 0 ? `Service imports forbidden dependencies: ${blocked.join(', ')}` : null;
  },
};

export const schemaPlacement: RuleDefinition = {
  preflight: true,
  rule: 'Runtime TypeBox and Zod schema construction lives under src/schemas',
  rationale:
    'Central runtime schemas keep validation contracts discoverable while services consume schema-derived types.',
  check(filePath) {
    const root = sourceRoot(filePath);
    if (!root || root === 'schemas') return null;
    const sourceFile = readSource(filePath);
    return sourceFile && containsRuntimeSchema(sourceFile)
      ? 'Move runtime TypeBox or Zod schema construction under src/schemas and import the derived contract.'
      : null;
  },
};

/** Effect data-type constructors, by the effect module that owns them. */
const EFFECT_DATA_CONSTRUCTORS: Readonly<Record<string, ReadonlySet<string>>> = {
  Data: new Set(['Class', 'Error', 'TaggedClass', 'TaggedError', 'taggedEnum']),
  Schema: new Set(['Error', 'ErrorClass', 'TaggedError', 'TaggedErrorClass']),
  Brand: new Set(['all', 'nominal', 'refined']),
};
const EFFECT_DATA_SUBPATHS: Readonly<Record<string, string>> = {
  'effect/Brand': 'Brand',
  'effect/Data': 'Data',
  'effect/Schema': 'Schema',
};
export const ALLOWED_EFFECT_ERROR_ROOTS: ReadonlySet<string> = new Set([
  'Data.TaggedError',
  'Data.Error',
  'Schema.TaggedError',
  'Schema.Error',
  'Schema.ErrorClass',
  'Schema.TaggedErrorClass',
]);
export const BUILTIN_ERROR_CLASSES: ReadonlySet<string> = new Set([
  'AggregateError',
  'DOMException',
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
]);

/** Global objects whose builtin Error constructors a class can extend through property access. */
export const GLOBAL_OBJECT_NAMES: ReadonlySet<string> = new Set(['globalThis', 'self', 'window']);

export interface EffectDataBindings {
  /** Local names bound to effect's Data, Schema and Brand modules. */
  modules: Map<string, string>;
  /** Local names bound directly to a data-type constructor through an effect subpath, such as `TaggedError`. */
  constructors: Map<string, string>;
}

/** Local names bound to effect's Data, Schema and Brand modules, and to their constructors, in one file. */
export function effectDataBindings(sourceFile: ts.SourceFile): EffectDataBindings {
  const modules = new Map<string, string>();
  const constructors = new Map<string, string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const named = statement.importClause?.namedBindings;
    if (!named) continue;
    const specifier = statement.moduleSpecifier.text;
    const subpathOwner = EFFECT_DATA_SUBPATHS[specifier];
    if (ts.isNamespaceImport(named)) {
      if (subpathOwner) modules.set(named.name.text, subpathOwner);
      continue;
    }
    if (subpathOwner) {
      for (const element of named.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (
          EFFECT_DATA_CONSTRUCTORS[subpathOwner]?.has(imported) ||
          (subpathOwner === 'Data' && imported === 'TaggedEnum')
        )
          constructors.set(element.name.text, `${subpathOwner}.${imported}`);
      }
      continue;
    }
    if (specifier !== 'effect') continue;
    for (const element of named.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (imported in EFFECT_DATA_CONSTRUCTORS) modules.set(element.name.text, imported);
    }
  }
  return { modules, constructors };
}

/** The allowed Effect error constructor a heritage expression invokes, if any. */
export function effectErrorRoot(expression: ts.Expression, bindings: EffectDataBindings): string | undefined {
  let current: ts.Expression = expression;
  while (ts.isParenthesizedExpression(current) || ts.isCallExpression(current)) {
    current = current.expression;
  }
  if (ts.isIdentifier(current)) {
    const constructor = bindings.constructors.get(current.text);
    return constructor && ALLOWED_EFFECT_ERROR_ROOTS.has(constructor) ? constructor : undefined;
  }
  if (ts.isPropertyAccessExpression(current) && ts.isIdentifier(current.expression)) {
    const owner = bindings.modules.get(current.expression.text);
    if (!owner) return undefined;
    const candidate = `${owner}.${current.name.text}`;
    return ALLOWED_EFFECT_ERROR_ROOTS.has(candidate) ? candidate : undefined;
  }
  return undefined;
}

/** The builtin Error class a heritage expression names, directly or through a global object. */
export function builtinErrorBase(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return BUILTIN_ERROR_CLASSES.has(expression.text) ? expression.text : undefined;
  if (
    ts.isPropertyAccessExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    GLOBAL_OBJECT_NAMES.has(expression.expression.text) &&
    BUILTIN_ERROR_CLASSES.has(expression.name.text)
  )
    return `${expression.expression.text}.${expression.name.text}`;
  return undefined;
}

interface DataTypeImportBindings {
  identifiers: Set<string>;
  namespaces: Set<string>;
}

function isDataTypeImportSpecifier(specifier: string): boolean {
  if (specifier.includes('/dataTypes/')) return true;
  return specifier.startsWith('.') && /(?:^|\/)dataTypes(?:\/|$)/u.test(specifier);
}

function dataTypeImportBindings(sourceFile: ts.SourceFile): DataTypeImportBindings {
  const identifiers = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!isDataTypeImportSpecifier(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (!clause) continue;
    if (clause.name) identifiers.add(clause.name.text);
    const named = clause.namedBindings;
    if (!named) continue;
    if (ts.isNamespaceImport(named)) {
      namespaces.add(named.name.text);
      continue;
    }
    for (const element of named.elements) {
      identifiers.add(element.name.text);
    }
  }
  return { identifiers, namespaces };
}

function collectLocalClasses(sourceFile: ts.SourceFile): Map<string, ts.ClassLikeDeclaration> {
  const classes = new Map<string, ts.ClassLikeDeclaration>();
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name) {
      classes.set(node.name.text, node);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isClassExpression(node.initializer)
    ) {
      classes.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return classes;
}

function isErrorLikeHeritageExpression(
  expression: ts.Expression,
  bindings: EffectDataBindings,
  dataTypeImports: DataTypeImportBindings,
  localClasses: Map<string, ts.ClassLikeDeclaration>,
  visited: Set<string>,
): boolean {
  if (builtinErrorBase(expression)) return true;
  if (effectErrorRoot(expression, bindings)) return true;
  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
    return dataTypeImports.namespaces.has(expression.expression.text);
  }
  if (!ts.isIdentifier(expression)) return false;
  const name = expression.text;
  if (dataTypeImports.identifiers.has(name) || name.endsWith('Error')) return true;
  return isLocalErrorClass(name, bindings, dataTypeImports, localClasses, visited);
}

function isLocalErrorClass(
  name: string,
  bindings: EffectDataBindings,
  dataTypeImports: DataTypeImportBindings,
  localClasses: Map<string, ts.ClassLikeDeclaration>,
  visited: Set<string>,
): boolean {
  if (visited.has(name)) return false;
  const declaration = localClasses.get(name);
  if (!declaration?.heritageClauses) return false;
  visited.add(name);
  for (const clause of declaration.heritageClauses) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    for (const type of clause.types) {
      if (isErrorLikeHeritageExpression(type.expression, bindings, dataTypeImports, localClasses, visited)) {
        return true;
      }
    }
  }
  return false;
}

/** The builtin or local error base a class extends, named for a diagnostic. */
function errorClassBase(
  expression: ts.Expression,
  bindings: EffectDataBindings,
  dataTypeImports: DataTypeImportBindings,
  localClasses: Map<string, ts.ClassLikeDeclaration>,
): string | undefined {
  const builtin = builtinErrorBase(expression);
  if (builtin) return builtin;
  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
    if (dataTypeImports.namespaces.has(expression.expression.text)) {
      return `${expression.expression.text}.${expression.name.text}`;
    }
    return undefined;
  }
  if (!ts.isIdentifier(expression)) return undefined;
  const name = expression.text;
  if (dataTypeImports.identifiers.has(name)) return name;
  if (name.endsWith('Error')) return name;
  if (isLocalErrorClass(name, bindings, dataTypeImports, localClasses, new Set())) return name;
  return undefined;
}

/** The first Effect data type or Error subclass a file declares, named for a diagnostic. */
export function declaredDataType(sourceFile: ts.SourceFile): string | undefined {
  const effectBindings = effectDataBindings(sourceFile);
  const { modules: bindings, constructors } = effectBindings;
  const dataTypeImports = dataTypeImportBindings(sourceFile);
  const localClasses = collectLocalClasses(sourceFile);
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const constructor = constructors.get(node.expression.text);
      if (constructor && constructor !== 'Data.TaggedEnum') {
        found = constructor;
        return;
      }
    }
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
      if (constructors.get(node.typeName.text) === 'Data.TaggedEnum') {
        found = 'Data.TaggedEnum';
        return;
      }
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const owner = bindings.get(node.expression.text);
      if (owner && EFFECT_DATA_CONSTRUCTORS[owner]?.has(node.name.text)) {
        found = `${owner}.${node.name.text}`;
        return;
      }
    }
    if (
      ts.isTypeReferenceNode(node) &&
      ts.isQualifiedName(node.typeName) &&
      ts.isIdentifier(node.typeName.left) &&
      bindings.get(node.typeName.left.text) === 'Data' &&
      node.typeName.right.text === 'TaggedEnum'
    ) {
      found = 'Data.TaggedEnum';
      return;
    }
    if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.heritageClauses) {
      for (const clause of node.heritageClauses) {
        if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
        for (const type of clause.types) {
          const base = errorClassBase(type.expression, effectBindings, dataTypeImports, localClasses);
          if (base) {
            found = `a class extending ${base}`;
            return;
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}
export const dataTypePlacement: RuleDefinition = {
  preflight: true,
  rule: 'Effect data types and error classes live under src/dataTypes',
  rationale:
    'Tagged errors, tagged enums, Data classes, brands and Error subclasses are runtime values that services, models, schemas and both extension sides share. One browser-safe root keeps them discoverable and importable from every layer.',
  check(filePath) {
    const root = sourceRoot(filePath);
    if (!root || root === 'dataTypes') return null;
    const sourceFile = readSource(filePath);
    const declared = sourceFile ? declaredDataType(sourceFile) : undefined;
    return declared ? `Move ${declared} under src/dataTypes and import it from there.` : null;
  },
};

interface PackageLayerOptions {
  order: string[];
  layers: Record<string, string>;
}

function packageLayerOptions(options: Readonly<RuleOptions> | undefined): PackageLayerOptions {
  return {
    order: stringListOption(options, 'packageLayerOrder', DEFAULT_PACKAGE_LAYER_ORDER),
    layers: stringRecordOption(options, 'packageLayers', DEFAULT_PACKAGE_LAYERS),
  };
}

function workspaceRootOf(directory: string): string | undefined {
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, WORKSPACE_MARKER))) return current;
    if (path.dirname(current) === current) return undefined;
  }
}

/** The tier of a package directory, from the workspace group it sits in. */
function directoryLayer(workspaceRoot: string, packageRoot: string): string | undefined {
  const relative = path.relative(workspaceRoot, packageRoot).split(path.sep).join('/');
  const group = Object.keys(PACKAGE_DIRECTORY_LAYERS).find((prefix) => relative.startsWith(`${prefix}/`));
  return group === undefined ? undefined : PACKAGE_DIRECTORY_LAYERS[group];
}

/**
 * Where a workspace package lives, found by its unscoped name under each tiered group
 * (`packages/core/po-x`, `layers/<layer>/po-x`). Read fresh on every call, so a long-lived
 * lint host sees packages added after it started.
 * ponytail: a package whose directory differs from its unscoped name is unranked; scan the
 * groups' manifests if one appears.
 */
function workspacePackageRoot(workspaceRoot: string, packageName: string): string | undefined {
  const directory = packageName.replace(/^@[^/]+\//u, '');
  for (const group of Object.keys(PACKAGE_DIRECTORY_LAYERS)) {
    const groupRoot = path.join(workspaceRoot, group);
    const nested = fs.existsSync(groupRoot)
      ? fs
          .readdirSync(groupRoot, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => path.join(groupRoot, entry.name, directory))
      : [];
    for (const candidate of [path.join(groupRoot, directory), ...nested]) {
      if (readPackageManifest(candidate)?.name === packageName) return candidate;
    }
  }
  return undefined;
}

/** Tier index, or undefined for a package this distribution does not rank. */
function packageLayerRank(
  packageName: string,
  options: PackageLayerOptions,
  workspaceRoot: string | undefined,
  packageRoot?: string,
): number | undefined {
  const root = packageRoot ?? (workspaceRoot && workspacePackageRoot(workspaceRoot, packageName));
  const named =
    options.layers[packageName] ?? (workspaceRoot && root ? directoryLayer(workspaceRoot, root) : undefined);
  if (!named) return undefined;
  const rank = options.order.indexOf(named);
  return rank >= 0 ? rank : undefined;
}

function packageReferences(filePath: string, relativePath: string, manifest: ArchitectureManifest): string[] {
  if (relativePath === PACKAGE_MANIFEST_PATH) return dependencyNames(manifest);
  if (!relativePath.startsWith('src/')) return [];
  const sourceFile = readSource(filePath);
  return sourceFile ? collectSpecifiers(sourceFile).map(packageNameFromSpecifier) : [];
}

export const packageLayerOrder: RuleDefinition = {
  preflight: true,
  rule: 'A package depends on its own tier or a lower one, never on a higher one',
  rationale:
    'The distribution is a layered graph: contracts, then platform, then integration, then extensions, then the host. An edge that points up closes a cycle. nx orders builds by `dependsOn: ["^build"]` over that same graph, so a cycle is not a slow build, it is a build with no valid order, and it surfaces as an error in an unrelated package long after the import was written. The tiers are dependency depth, not activation role: a package can be fixed host core and still sit above the platform it needs.',
  check(filePath, configRoot, context) {
    const manifest = readPackageManifest(configRoot) as ArchitectureManifest | null;
    const packageName = manifest?.name;
    const relativePath = projectPath(filePath, configRoot);
    if (!manifest || !packageName || !relativePath) return null;

    const options = packageLayerOptions(context?.options);
    const workspaceRoot = workspaceRootOf(configRoot);
    const rank = packageLayerRank(packageName, options, workspaceRoot, configRoot);
    if (rank === undefined) return null;

    const ranks = new Map<string, number | undefined>();
    const above = [...new Set(packageReferences(filePath, relativePath, manifest))].filter((name) => {
      if (name === packageName) return false;
      const targetRank = packageLayerRank(name, options, workspaceRoot);
      ranks.set(name, targetRank);
      return targetRank !== undefined && targetRank > rank;
    });
    if (above.length === 0) return null;

    const topRank = options.order.length - 1;
    const cyclic = above.filter((name) => ranks.get(name) === topRank);
    const cycleDetail =
      cyclic.length > 0 ? ` Depending on ${cyclic.sort().join(', ')} makes the nx project graph cyclic.` : '';
    return `${packageName} is a ${options.order[rank]} package and depends on a higher tier: ${above.sort().join(', ')}.${cycleDetail}`;
  },
};

export const poCleanArchitectureBoundary: RuleDefinition = {
  preflight: true,
  rule: 'Po composition stays layer-driven and publishes only native extension surfaces',
  rationale:
    'Keeping feature activation in presets.yaml and package manifests prevents fixed feature inventories, compatibility ABIs, and host-owned lifecycle coupling from returning.',
  check(filePath, configRoot, context) {
    const relativePath = projectPath(filePath, configRoot);
    if (!relativePath) return null;
    const options = cleanArchitectureOptions(context?.options);
    const manifest = readPackageManifest(configRoot) as ArchitectureManifest | null;
    if (!manifest) return null;

    const violations: string[] = [];
    if (configRoot.includes(CAPABILITIES_PACKAGE_FRAGMENT) || relativePath.includes(CAPABILITIES_PACKAGE_FRAGMENT)) {
      violations.push('po-capabilities package paths are forbidden');
    }
    if (LEGACY_PO_ENTRY_PATTERN.test(relativePath)) {
      violations.push(`legacy extensions/po file: ${relativePath}`);
    }
    if (relativePath === PACKAGE_MANIFEST_PATH) {
      violations.push(...packageManifestViolations(manifest, configRoot, options));
    }

    const sourceFile = readSource(filePath);
    if (sourceFile) {
      violations.push(...sourceArchitectureViolations(relativePath, sourceFile, manifest, options));
    }

    const unique = [...new Set(violations)];
    return unique.length > 0 ? `Clean architecture boundary violations: ${unique.join('; ')}` : null;
  },
};

const SERVER_PLUGIN_ENTRIES = new Set(['src/extensions/server.ts', 'generated/server.ts']);
/** What a plugin root may declare: its identity, its dependencies and its contracts, then one entry per level. */
const SERVER_PLUGIN_ROOT_KEYS = new Set(['name', 'providerOverrides', 'provides', 'host', 'workspace', 'session']);
const SERVER_PLUGIN_HELPER = 'defineEffectServerPlugin';

export const poServerPluginShape: RuleDefinition = {
  preflight: true,
  rule: 'Server plugins use defineEffectServerPlugin with explicit host, workspace, and session levels',
  rationale:
    'The shared helper owns root injection, scope selection, rollback, and disposal. Package apply functions duplicate this lifecycle and allow contributions to leak between scopes.',
  check(filePath, configRoot) {
    const relativePath = projectPath(filePath, configRoot);
    if (!fs.existsSync(filePath)) return null;
    if (relativePath === 'src/adapters/headless/facet.ts')
      return `Remove the legacy headless entry; declare contributions in ${SERVER_PLUGIN_HELPER}.`;
    if (relativePath === null) return null;
    if (!SERVER_PLUGIN_ENTRIES.has(relativePath) && relativePath !== 'src/adapters/server/facet.ts') return null;
    const source = readSource(filePath);
    if (!source) return null;
    const violations: string[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'apply'
      ) {
        violations.push('Do not nest plugin.apply lifecycles; declare contributions and onStart/onStop hooks.');
      }
      if (
        ts.isVariableDeclaration(node) &&
        (/(?:^s|S)erverPlugin$/u.test(node.name.getText(source)) ||
          /^Po(?:Effect)?ServerPlugin$/u.test(node.type?.getText(source) ?? ''))
      ) {
        const value = node.initializer;
        if (!value || !ts.isCallExpression(value) || value.expression.getText(source) !== SERVER_PLUGIN_HELPER) {
          violations.push(`${node.name.getText(source)} must use ${SERVER_PLUGIN_HELPER}`);
        }
      }
      if (ts.isCallExpression(node) && node.expression.getText(source) === SERVER_PLUGIN_HELPER) {
        const config = node.arguments[0];
        if (!config || !ts.isObjectLiteralExpression(config)) {
          violations.push(`${SERVER_PLUGIN_HELPER} requires an explicit level object`);
        } else {
          for (const property of config.properties) {
            const name = property.name?.getText(source).replace(/['"]/gu, '');
            if (!name || !SERVER_PLUGIN_ROOT_KEYS.has(name)) {
              violations.push(
                'Only name, providerOverrides, provides, host, workspace, and session belong at the plugin root; remove legacy apply, inject, and spread properties',
              );
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return violations.length ? [...new Set(violations)].join('; ') : null;
  },
};
