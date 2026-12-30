// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { isFencedProcessGlobal } from './conventions.js';
import { isNodeVariant, readSource, isHostCapabilityModule, isTypeOnlyModuleReference } from './edgePortable.js';
import { projectPath, readPackageManifest } from './manifestEntries.js';

const SOURCE_FILE_PATTERN = /\.(?:cts|mts|ts|tsx)$/;
const SKIPPED_FILE_PATTERN = /\.(?:test\.tsx?|d\.(?:cts|mts|ts))$/;
const EFFECT_RUN_PATTERN = /^run(?:Promise|Sync|Fork|Callback)(?:Exit)?$/;
const HOST_OBSERVABILITY_MODULE =
  /^(?:@opentelemetry\/(?:sdk-|exporter-|auto-instrumentations-)|@effect\/opentelemetry(?:\/|$)|effect\/(?:unstable\/)?observability(?:\/|$)|@agimon-ai\/po-logsink\/telemetry\/(?:node|metrics)(?:\/|$))/;
const LEGACY_NODE_TELEMETRY = '@agimon-ai/po-logsink/telemetry/node';
// Wave 2 moves the old producer and its CLI configuration to host-owned Effect observability.
const LEGACY_EXPORTER_FILES = [
  '/packages/core/po-core/src/services/poTelemetry/index.ts',
  '/packages/cli/po-cli/src/builders/server/hostTelemetry.ts',
];
const MANAGED_RUNTIME_MODULES = new Set(['effect', 'effect/ManagedRuntime']);
const SCOPES = new Set(['host', 'workspace', 'session']);
const SCOPED_PROVIDERS = new Set([
  'defineService',
  'defineServiceContract',
  'defineLazyService',
  'defineLazyServiceContract',
]);
const RESOLVE_SUFFIXES = ['.ts', '.tsx', '/index.ts'];
const UNSTABLE_EFFECT_PRIMITIVES = new Set(['LayerMap', 'LayerRef']);
const LAZY_EXECUTION_CALLS = new Set(['acquireExecution', 'acquireReadyLease', 'awaitDispatchReady']);
const METADATA_READ_METHODS = new Set(['inspectCapabilities', 'readMetadata', 'listMetadata']);
const LAZY_EXECUTION_HINT =
  'do not acquire lazy execution resources or await dispatch readiness during mount or metadata/loader reads; use defineLazyService loader factories for cold reads and defer execution acquisition to demand (see skill help-how-to-create-plugin)';

interface ServiceTagFields {
  readonly scope?: string;
  readonly description?: string;
}

/** Every server plugin is an Effect plugin: a package with a routed src/extensions tree or a declared poServer entry. */
function isEffectPluginPackage(configRoot: string): boolean {
  if (fs.existsSync(path.join(configRoot, 'src/extensions'))) return true;
  const manifest = readPackageManifest(configRoot) as { poServer?: unknown } | null;
  return manifest?.poServer !== undefined;
}

/** The extension folder level a routed file sits at, or undefined outside src/extensions. */
function folderLevel(relativePath: string): string | undefined {
  if (!relativePath.startsWith('src/extensions/')) return undefined;
  const routed = relativePath.slice('src/extensions/'.length);
  if (routed.startsWith('workspaces/sessions/')) return 'session';
  return routed.startsWith('workspaces/') ? 'workspace' : 'host';
}

/**
 * Fields of a contract declaration, or undefined when the node is not one:
 * Direct and curried defineServiceContract calls carry metadata in the second argument.
 */
function serviceTagFields(node: ts.Node): ServiceTagFields | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const factory = ts.isCallExpression(node.expression) ? node.expression.expression : node.expression;
  // The one-argument pluginAbi publication helper references an existing tag.
  if (
    !ts.isIdentifier(factory) ||
    (factory.text !== 'defineServiceContract' && factory.text !== 'defineLazyServiceContract') ||
    node.arguments.length < 2
  )
    return undefined;
  const options = node.arguments[1];
  if (!options || !ts.isObjectLiteralExpression(options)) return {};
  const fields: Record<string, string> = {};
  for (const property of options.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) continue;
    if (ts.isStringLiteralLike(property.initializer)) fields[property.name.text] = property.initializer.text;
  }
  return fields;
}

function importedFrom(sourceFile: ts.SourceFile, name: string): string | undefined {
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings) && bindings.elements.some((element) => element.name.text === name))
      return statement.moduleSpecifier.text;
  }
  return undefined;
}

/** Follows one relative import to the contract declaration that exports `name`. */
function importedTagFields(filePath: string, sourceFile: ts.SourceFile, name: string): ServiceTagFields | undefined {
  const specifier = importedFrom(sourceFile, name);
  if (!specifier?.startsWith('.')) return undefined;
  const base = path.resolve(path.dirname(filePath), specifier);
  const target = RESOLVE_SUFFIXES.map((suffix) => `${base}${suffix}`).find((candidate) => fs.existsSync(candidate));
  const declaring = target ? readSource(target) : null;
  if (!declaring) return undefined;
  for (const statement of declaring.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name && declaration.initializer)
        return serviceTagFields(declaration.initializer);
    }
  }
  return undefined;
}

function isManagedRuntimeImport(statement: ts.ImportDeclaration): boolean {
  if (!ts.isStringLiteral(statement.moduleSpecifier) || statement.importClause?.isTypeOnly) return false;
  if (!MANAGED_RUNTIME_MODULES.has(statement.moduleSpecifier.text)) return false;
  if (statement.moduleSpecifier.text === 'effect/ManagedRuntime') return true;
  const bindings = statement.importClause?.namedBindings;
  return (
    bindings !== undefined &&
    ts.isNamedImports(bindings) &&
    bindings.elements.some(
      (element) => !element.isTypeOnly && (element.propertyName ?? element.name).text === 'ManagedRuntime',
    )
  );
}

function observabilityReference(node: ts.Node): ts.Node | undefined {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    const bindings = clause?.namedBindings;
    if (
      clause?.isTypeOnly ||
      (!clause?.name &&
        bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.length > 0 &&
        bindings.elements.every((element) => element.isTypeOnly))
    )
      return undefined;
    return node.moduleSpecifier;
  }
  if (ts.isExportDeclaration(node)) {
    const clause = node.exportClause;
    if (
      node.isTypeOnly ||
      (clause &&
        ts.isNamedExports(clause) &&
        clause.elements.length > 0 &&
        clause.elements.every((element) => element.isTypeOnly))
    )
      return undefined;
    return node.moduleSpecifier;
  }
  if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference))
    return node.moduleReference.expression;
  if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
  )
    return node.arguments[0];
  return undefined;
}

// Only direct local coordination primitives, never arbitrary programs or detached work.
function localCoordination(node: ts.CallExpression, member: string): boolean {
  const [program, options] = node.arguments;
  if (!program || !ts.isCallExpression(program) || !ts.findAncestor(node, ts.isFunctionLike)) return false;
  const operation = program.expression.getText();
  const [first, second] = program.arguments;
  if (member === 'runSync' && !options) {
    if (operation === 'Scope.close') return second?.getText() === 'Exit.void';
    if (operation !== 'Cache.make' || !first || !ts.isObjectLiteralExpression(first)) return false;
    const fields = new Map<string, string>();
    for (const field of first.properties) {
      if (!ts.isPropertyAssignment(field)) return false;
      fields.set(field.name.getText(), field.initializer.getText());
    }
    return fields.get('timeToLive') === '0' && /^[1-9]\d*$/.test(fields.get('capacity') ?? '');
  }
  if (
    member !== 'runPromise' ||
    !ts.isAwaitExpression(node.parent) ||
    options?.getText().replace(/\s/g, '') !== '{signal}'
  )
    return false;
  if (operation === 'Cache.get') return program.arguments.length === 2;
  return (
    operation === 'Scope.provide' &&
    !!second &&
    !!first &&
    ts.isCallExpression(first) &&
    ts.isPropertyAccessExpression(first.expression) &&
    first.expression.name.text === 'takeScoped'
  );
}

function setsFlag(statement: ts.Statement, flag: string, value: ts.SyntaxKind): boolean {
  if (!ts.isExpressionStatement(statement)) return false;
  const assignment = statement.expression;
  return (
    ts.isBinaryExpression(assignment) &&
    assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isIdentifier(assignment.left) &&
    assignment.left.text === flag &&
    assignment.right.kind === value
  );
}

/** Only follow straight-line finalizers. A reset inside deferred work may never run on interrupted admission. */
function recursiveFinalizer(call: ts.CallExpression): string | undefined {
  const owner = ts.findAncestor(call, ts.isFunctionLike);
  if (!owner || !(ts.isFunctionDeclaration(owner) || ts.isArrowFunction(owner) || ts.isFunctionExpression(owner)))
    return;
  const binding = owner.name ?? (ts.isVariableDeclaration(owner.parent) ? owner.parent.name : undefined);
  if (!binding || !ts.isIdentifier(binding)) return;
  const name = binding.text;
  const callback = call.arguments[0];
  if (!callback) return;
  if (ts.isIdentifier(callback)) return callback.text === name ? name : undefined;
  if (!(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) || callback.parameters.length) return;

  function recurs(node: ts.Node): boolean {
    if (ts.isBlock(node)) return node.statements.length === 1 && recurs(node.statements[0]);
    if (ts.isReturnStatement(node)) return !!node.expression && recurs(node.expression);
    if (ts.isExpressionStatement(node) || ts.isVoidExpression(node) || ts.isAwaitExpression(node))
      return recurs(node.expression);
    return (
      ts.isCallExpression(node) &&
      !node.questionDotToken &&
      !node.arguments.length &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === name
    );
  }

  if (!ts.isBlock(callback.body)) return recurs(callback.body) ? name : undefined;
  const statements = callback.body.statements;
  for (const statement of statements) {
    if (recurs(statement)) return name;
    if (ts.isExpressionStatement(statement)) continue;
    if (ts.isIfStatement(statement) && ts.isIdentifier(statement.expression) && recurs(statement.thenStatement)) {
      const flag = statement.expression.text;
      if (!owner.body || !ts.isBlock(owner.body)) return;
      const before = owner.body.statements.filter((item) => item.end <= call.pos);
      const busy = before.some(
        (item) =>
          ts.isIfStatement(item) &&
          ts.isIdentifier(item.expression) &&
          ts.isBlock(item.thenStatement) &&
          item.thenStatement.statements.some(ts.isReturnStatement) &&
          item.thenStatement.statements.some((line) => setsFlag(line, flag, ts.SyntaxKind.TrueKeyword)),
      );
      if (
        busy &&
        ![...before, ...statements.filter((line) => line.end <= statement.pos)].some((line) =>
          setsFlag(line, flag, ts.SyntaxKind.FalseKeyword),
        )
      )
        return name + ' (clear ' + flag + ' before admission, not inside deferred work)';
    }
    break;
  }
  return;
}

export const effectPluginBoundary: RuleDefinition = {
  preflight: true,
  rule: 'Effect plugin packages leave the runtime, DI, observability exporters, and host capabilities to the Po host and declare scoped, described service tags',
  rationale:
    'The host owns plugin lifetimes. Only service-local zero-TTL cache and scoped permit adapters may use direct Effect runners. Keep other programs, DI and exporters on the host runtime. Avoid persistent Symbol.for registries and use platform tags for host capabilities. Service tags need descriptions and providers at their declared scope.',
  check(filePath, configRoot) {
    const relativePath = projectPath(filePath, configRoot);
    if (!relativePath?.startsWith('src/') || !SOURCE_FILE_PATTERN.test(relativePath)) return null;
    if (SKIPPED_FILE_PATTERN.test(relativePath) || !isEffectPluginPackage(configRoot)) return null;
    const sourceFile = readSource(filePath);
    if (!sourceFile) return null;
    const level = folderLevel(relativePath);
    const nodeOnly = isNodeVariant(filePath, configRoot);
    const found = new Set<string>();
    const effectNames = new Set(['Effect']);
    const detached = 'Effect.forkDetach outlives reload (use Effect.forkScoped in the owning scope)';
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      if (isManagedRuntimeImport(statement)) found.add('ManagedRuntime import');
      const specifier = statement.moduleSpecifier.text;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && !statement.importClause?.isTypeOnly) {
        if (ts.isNamespaceImport(bindings) && specifier === 'effect/Effect') effectNames.add(bindings.name.text);
        if (ts.isNamedImports(bindings))
          for (const item of bindings.elements) {
            if (item.isTypeOnly) continue;
            const name = (item.propertyName ?? item.name).text;
            if (specifier === 'effect' && name === 'Effect') effectNames.add(item.name.text);
            if (specifier === 'effect/Effect' && name === 'forkDetach') found.add(detached);
            if (specifier === 'effect' && UNSTABLE_EFFECT_PRIMITIVES.has(name))
              found.add(
                `unstable Effect primitive ${name} (use Effect.tx/TxRef/TxHashMap, RcRef/RcMap, Layer.makeMemoMap; see skill help-how-to-create-plugin)`,
              );
            if (
              specifier.startsWith('effect/unstable/') &&
              (UNSTABLE_EFFECT_PRIMITIVES.has(name) || name === 'PartitionedSemaphore')
            )
              found.add(
                `unstable Effect primitive ${name} (use stable Semaphore/TxRef/RcRef; see skill help-how-to-create-plugin)`,
              );
          }
      }
      const unstableSubpath = specifier.match(/^effect\/(?:unstable\/)?([^/]+)$/u)?.[1];
      if (
        !statement.importClause?.isTypeOnly &&
        unstableSubpath &&
        (UNSTABLE_EFFECT_PRIMITIVES.has(unstableSubpath) ||
          (specifier.startsWith('effect/unstable/') && unstableSubpath === 'PartitionedSemaphore'))
      )
        found.add(
          `unstable Effect primitive ${unstableSubpath} (use Effect.tx/TxRef/TxHashMap, Semaphore, RcRef/RcMap, Layer.makeMemoMap; see skill help-how-to-create-plugin)`,
        );
      if (!nodeOnly && !isTypeOnlyModuleReference(statement) && isHostCapabilityModule(specifier))
        found.add(`${specifier} import (use the platform service tags)`);
    }
    let legacyExporter = LEGACY_EXPORTER_FILES.some((suffix) => filePath.split(path.sep).join('/').endsWith(suffix));
    const isLazyExecutionCall = (node: ts.Node): boolean => {
      if (!ts.isCallExpression(node)) return false;
      const callee = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : ts.isIdentifier(node.expression)
          ? node.expression.text
          : '';
      return LAZY_EXECUTION_CALLS.has(callee);
    };
    const visit = (node: ts.Node, inColdRead = false): void => {
      let nextColdRead = inColdRead;
      if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'loader' &&
        ts.isObjectLiteralExpression(node.parent) &&
        ts.isCallExpression(node.parent.parent) &&
        ts.isIdentifier(node.parent.parent.expression) &&
        node.parent.parent.expression.text === 'defineLazyService'
      ) {
        nextColdRead = true;
      } else if (
        (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) &&
        node.name &&
        ts.isIdentifier(node.name) &&
        METADATA_READ_METHODS.has(node.name.text)
      ) {
        nextColdRead = true;
      } else if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        METADATA_READ_METHODS.has(node.name.text)
      ) {
        nextColdRead = true;
      }
      if (nextColdRead && isLazyExecutionCall(node)) found.add(LAZY_EXECUTION_HINT);
      if (ts.isIdentifier(node) && node.text === 'defineServiceTag')
        found.add(
          'replace defineServiceTag with defineServiceContract<Shape>()(id, { scope, description }) from @agimon-ai/po-core/serverPlugin for Po Brain',
        );
      const reference = observabilityReference(node);
      if (reference && ts.isStringLiteralLike(reference) && HOST_OBSERVABILITY_MODULE.test(reference.text)) {
        if (legacyExporter && reference.text === LEGACY_NODE_TELEMETRY) legacyExporter = false;
        else found.add(`${reference.text} (use host-owned observability)`);
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === 'forkDetach' &&
        effectNames.has(node.expression.getText(sourceFile))
      )
        found.add(detached);
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const target = node.expression.expression.getText(sourceFile);
        const member = node.expression.name.text;
        if (
          effectNames.has(target) &&
          EFFECT_RUN_PATTERN.test(member) &&
          !(relativePath.startsWith('src/services/') && localCoordination(node, member))
        )
          found.add(`Effect.${member}`);
        if (member === 'finally') {
          const retry = recursiveFinalizer(node);
          if (retry) found.add(`recursive Promise.finally reschedules ${retry}; drain only fresh work`);
        }
        if (target === 'Symbol' && member === 'for' && !isFencedProcessGlobal(filePath, configRoot))
          found.add('Symbol.for global');
      }
      const tag = serviceTagFields(node);
      if (tag) {
        if (!tag.description?.trim()) found.add('service contract without a literal description');
        if (!tag.scope || !SCOPES.has(tag.scope))
          found.add('service contract without a literal host, workspace, or session scope');
      }
      if (
        level &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        SCOPED_PROVIDERS.has(node.expression.text) &&
        node.arguments[0] &&
        ts.isIdentifier(node.arguments[0])
      ) {
        const name = node.arguments[0].text;
        const scope = importedTagFields(filePath, sourceFile, name)?.scope;
        if (scope && scope !== level) found.add(`${name} has scope ${scope} but is provided at the ${level} folder`);
      }
      ts.forEachChild(node, (child) => visit(child, nextColdRead));
    };
    visit(sourceFile);
    return found.size ? `Effect plugin boundary: ${[...found].sort().join('; ')}.` : null;
  },
};

const PLUGIN_ABI = '@agimon-ai/po-core/pluginAbi';
const ROOT_FILE = 'root.server.ts';
/** A yielded service key: a PO_X_CONTRACT constant or a PascalCase Context.Service class such as PoHeadlessHost. */
const SERVICE_KEY_PATTERN = /^[A-Z]/;

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current))
    current = current.expression;
  return current;
}

/** Local names bound by imports, mapped to their module specifier. */
function importedNames(sourceFile: ts.SourceFile): Map<string, { module: string; name: string }> {
  const names = new Map<string, { module: string; name: string }>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const clause = statement.importClause;
    if (clause?.name) names.set(clause.name.text, { module: statement.moduleSpecifier.text, name: 'default' });
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings))
      for (const element of bindings.elements)
        names.set(element.name.text, {
          module: statement.moduleSpecifier.text,
          name: (element.propertyName ?? element.name).text,
        });
  }
  return names;
}

function identifierList(node: ts.Expression | undefined): string[] | undefined {
  if (!node) return undefined;
  const value = unwrapExpression(node);
  if (!ts.isArrayLiteralExpression(value)) return undefined;
  return value.elements.flatMap((element) => (ts.isIdentifier(element) ? [element.text] : []));
}

/** Contract keys declared by `defineServiceContract(KEY)` in the level's contract/ folder. */
function declaredContracts(rootPath: string): Set<string> {
  const declared = new Set<string>();
  const folder = path.join(path.dirname(rootPath), 'contract');
  if (!fs.existsSync(folder)) return declared;
  for (const entry of fs.readdirSync(folder)) {
    if (!SOURCE_FILE_PATTERN.test(entry)) continue;
    const source = readSource(path.join(folder, entry));
    if (!source) continue;
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        (node.expression.text === 'defineServiceContract' || node.expression.text === 'defineLazyServiceContract') &&
        node.arguments[0] &&
        ts.isIdentifier(node.arguments[0])
      )
        declared.add(node.arguments[0].text);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return declared;
}

export const effectRootContracts: RuleDefinition = {
  preflight: true,
  rule: 'A routed root.server.ts default-exports defineRoot from the plugin ABI, declares every service it yields in inject, and lists every contract it binds in a contract/ file',
  rationale:
    'The host builds a root inside its level scope and only provides the keys the root declares in defineRoot({ inject }), so an undeclared yield fails at mount or silently reads a parent binding. A service the root binds through defineService is discoverable only when a contract/<name>.server.ts file at the same level declares it with defineServiceContract.',
  check(filePath, configRoot) {
    const relativePath = projectPath(filePath, configRoot);
    if (!relativePath?.startsWith('src/extensions/') || path.basename(relativePath) !== ROOT_FILE) return null;
    const entry = readSource(filePath);
    if (!entry) return null;
    // A routed facade may default-export its colocated private root. Validate that definition too.
    const exportedRoot = entry.statements.find(ts.isExportAssignment)?.expression;
    const facade =
      exportedRoot &&
      ts.isIdentifier(exportedRoot) &&
      entry.statements.find(
        (item): item is ts.ImportDeclaration =>
          ts.isImportDeclaration(item) && item.importClause?.name?.text === exportedRoot.text,
      );
    const target = facade && ts.isStringLiteral(facade.moduleSpecifier) ? facade.moduleSpecifier.text : '';
    const sourceFile = /^\.\/_lib\/[\w-]+$/u.test(target)
      ? (readSource(path.resolve(path.dirname(filePath), target + '.ts')) ?? entry)
      : entry;
    const imports = importedNames(sourceFile);
    const exported = sourceFile.statements.find(
      (statement): statement is ts.ExportAssignment => ts.isExportAssignment(statement) && !statement.isExportEquals,
    );
    // A root whose activities read its own tag is bound to a local const and default-exported by name.
    const resolveLocal = (expression: ts.Expression): ts.Expression => {
      if (!ts.isIdentifier(expression)) return expression;
      for (const statement of sourceFile.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.name.text === expression.text && declaration.initializer)
            return unwrapExpression(declaration.initializer);
        }
      }
      return expression;
    };
    const call = exported && resolveLocal(unwrapExpression(exported.expression));
    if (
      !call ||
      !ts.isCallExpression(call) ||
      !ts.isIdentifier(call.expression) ||
      call.expression.text !== 'defineRoot' ||
      imports.get('defineRoot')?.module !== PLUGIN_ABI
    )
      return `Default-export defineRoot(Effect, { id, inject, services }) imported from ${PLUGIN_ABI}.`;

    const options = call.arguments[1] ? unwrapExpression(call.arguments[1]) : undefined;
    const property = (name: string): ts.Expression | undefined => {
      if (!options || !ts.isObjectLiteralExpression(options)) return undefined;
      for (const entry of options.properties)
        if (ts.isPropertyAssignment(entry) && entry.name.getText(sourceFile) === name) return entry.initializer;
      return undefined;
    };
    const injectNode = property('inject');
    // Every level grants its own scope, host, and invocation implicitly.
    const inject = new Set([
      ...(identifierList(injectNode) ?? []),
      'PO_SERVER_SCOPE_CONTRACT',
      'PO_SERVER_HOST_CONTRACT',
      'PO_PACKAGE_RESOURCE_CONTRACT',
    ]);
    for (const [local, imported] of imports) {
      if (
        (imported.module === PLUGIN_ABI && imported.name === 'PoInvocation') ||
        (['effect', 'effect/Path'].includes(imported.module) && imported.name === 'Path') ||
        (imported.module === 'effect/crypto' && imported.name === 'Digest')
      )
        inject.add(local);
    }
    const found = new Set<string>();
    const exclusive = property('exclusive');
    if (
      !exclusive ||
      ![ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(unwrapExpression(exclusive).kind)
    )
      found.add('declare exclusive: true or false in defineRoot options');
    const isDeferredOwner = (node: ts.Node): boolean => {
      if (ts.isCallExpression(node)) {
        const name = ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : ts.isIdentifier(node.expression)
            ? node.expression.text
            : '';
        if (['forkScoped', 'forkIn', 'forkChild', 'onAdmissionReady', 'defineActivity'].includes(name)) return true;
      }
      if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        ['activities', 'handlers', 'services', 'routes', 'methods', 'channels'].includes(node.name.text)
      )
        return true;
      return false;
    };
    const visit = (node: ts.Node, deferred = false): void => {
      const nextDeferred = deferred || isDeferredOwner(node);
      if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === 'scope.provide') {
        // Dynamic providers own a release handle or pass the binding to a scoped acquisition.
        let owner: ts.Node = node.parent;
        while (ts.isAwaitExpression(owner) || ts.isYieldExpression(owner) || ts.isParenthesizedExpression(owner))
          owner = owner.parent;
        if (ts.isExpressionStatement(owner) || ts.isVoidExpression(owner))
          found.add('use defineService for static bindings or own the release handle of dynamic scope.provide');
      }
      if (!nextDeferred && ts.isCallExpression(node)) {
        const callee = ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : ts.isIdentifier(node.expression)
            ? node.expression.text
            : '';
        if (LAZY_EXECUTION_CALLS.has(callee)) found.add(LAZY_EXECUTION_HINT);
      }
      if (
        ts.isYieldExpression(node) &&
        node.asteriskToken &&
        node.expression &&
        ts.isIdentifier(node.expression) &&
        SERVICE_KEY_PATTERN.test(node.expression.text) &&
        imports.has(node.expression.text) &&
        !inject.has(node.expression.text)
      )
        found.add(`${node.expression.text} is yielded but not declared in defineRoot({ inject })`);
      ts.forEachChild(node, (child) => visit(child, nextDeferred));
    };
    visit(call);

    const servicesNode = property('services');
    const services = servicesNode ? unwrapExpression(servicesNode) : undefined;
    if (services && ts.isArrayLiteralExpression(services)) {
      const declared = declaredContracts(filePath);
      for (const element of services.elements) {
        const service = unwrapExpression(element);
        if (
          !ts.isCallExpression(service) ||
          !ts.isIdentifier(service.expression) ||
          (service.expression.text !== 'defineService' && service.expression.text !== 'defineLazyService')
        )
          continue;
        const key = service.arguments[0];
        if (key && ts.isIdentifier(key) && !declared.has(key.text))
          found.add(`${key.text} is bound but no contract/*.server.ts declares defineServiceContract(${key.text})`);
      }
    }
    return found.size ? `Invalid root: ${[...found].sort().join('; ')}.` : null;
  },
};
