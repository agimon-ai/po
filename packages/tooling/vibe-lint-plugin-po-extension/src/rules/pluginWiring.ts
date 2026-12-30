// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { projectPath } from './manifestEntries.js';

const ENTRY_HELPER = 'defineEffectServerPlugin';
const ENTRIES = new Map([
  ['src/extensions/server.ts', ENTRY_HELPER],
  // A folder-routed package has the build write this instead of an author.
  ['generated/server.ts', ENTRY_HELPER],
  ['src/adapters/server/facet.ts', ENTRY_HELPER],
]);
const ROUTED_DECLARATIVE_SURFACES = new Map([
  ['api', { helper: 'defineRoute', forbidden: 'registerApi' }],
  ['channel', { helper: 'defineChannel', forbidden: 'registerChannel' }],
  ['method', { helper: 'defineMethod', forbidden: 'registerMethod' }],
  ['hook', { helper: 'defineHook', forbidden: 'registerHook' }],
  ['tool', { helper: 'defineTool', forbidden: 'registerTool' }],
  ['command', { helper: 'defineCommand', forbidden: 'registerCommand' }],
  ['activity', { helper: 'defineActivity', forbidden: 'registerActivity' }],
]);
const REGISTRATIONS = new Set([
  'registerApi',
  'registerChannel',
  'registerMethod',
  'registerTool',
  'registerCommand',
  'registerResource',
  'registerHook',
  'registerMode',
  'registerToolRestriction',
  'registerActivity',
]);
const HOST_RECEIVERS = new Set(['ctx', 'context', 'scope', 'host', 'agent', 'pi', 'root', 'connection']);
/** PoServerScope access and Pi registration; an entry declares roots and contributions instead. */
const HOST_METHODS = new Set(['get', 'lookup', 'resolve', 'follow', 'bind', 'on']);
/** Effect-era lifecycle names; an Effect root registers cleanup with Effect.addFinalizer instead. */
const OLD_HOOKS = new Set(['setup', 'teardown', 'start', 'stop', 'dispose', 'apply', 'onStart', 'onStop', 'onDispose']);
const LEVELS = new Set(['host', 'workspace', 'session']);
const CONTRIBUTIONS = new Set([
  'services',
  'tools',
  'commands',
  'resources',
  'modes',
  'toolRestrictions',
  'toolOverrides',
  'activities',
  'methods',
  'channels',
  'api',
  'events',
  'hooks',
  'providers',
  'messageRenderers',
  'entryRenderers',
  'markdownTransformers',
  'shortcuts',
  'flags',
]);

function propertyName(node: ts.PropertyName | undefined): string | undefined {
  return node && (ts.isIdentifier(node) || ts.isStringLiteral(node)) ? node.text : undefined;
}

/** Recognize generic and aliased calls without accepting comments or string literals. */
export function hasPluginHelperCall(source: ts.SourceFile, helper: string): boolean {
  const names = new Set([helper]);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const binding of bindings.elements)
        if ((binding.propertyName?.text ?? binding.name.text) === helper) names.add(binding.name.text);
    }
  }
  let found = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && names.has(node.expression.text)) found = true;
    if (!found) ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

export const pluginCompositionWiring: RuleDefinition = {
  preflight: true,
  rule: 'Plugin entries use defineEffectServerPlugin with declared roots and contributions',
  rationale:
    'The helper owns host initialization, contribution registration, and disposal: each level scope builds its roots and closes them on unload. Imperative registration, Pi host discovery, or scope access in the entry bypasses that ownership.',
  check(filePath, configRoot) {
    const relative = projectPath(filePath, configRoot);
    if (!relative) return null;
    const helper = ENTRIES.get(relative);
    if (!helper) {
      const surface = relative.startsWith('src/extensions/')
        ? /\/([^/]+)\/[^/]+\.server\.ts$/u.exec(relative)?.[1]
        : undefined;
      const contract = surface ? ROUTED_DECLARATIVE_SURFACES.get(surface) : undefined;
      if (!contract || !fs.existsSync(filePath)) return null;
      const text = fs.readFileSync(filePath, 'utf8');
      if (!text.includes(contract.forbidden)) return null;
      const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
      let bypass: string | null = null;
      const visitBypass = (node: ts.Node): void => {
        if (bypass) return;
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === contract.forbidden
        ) {
          bypass = `Register routed ${surface} contributions declaratively through export default ${contract.helper}(...), not imperative ${contract.forbidden}(...).`;
          return;
        }
        ts.forEachChild(node, visitBypass);
      };
      visitBypass(source);
      return bypass;
    }
    if (!fs.existsSync(filePath)) return null;
    const source = ts.createSourceFile(filePath, fs.readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true);
    const helpers = new Set([helper]);
    const connectors = new Set(['connectPoExtensionRunnerHost']);
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const binding of bindings.elements) {
        const imported = binding.propertyName?.text ?? binding.name.text;
        if (imported === helper) helpers.add(binding.name.text);
        if (imported === 'connectPoExtensionRunnerHost') connectors.add(binding.name.text);
      }
    }
    let composed = false;
    const violations = new Set<string>();
    const unwrap = (node: ts.Expression): ts.Expression =>
      ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node) || ts.isAsExpression(node)
        ? unwrap(node.expression)
        : node;
    const declaration = (node: ts.Expression, contributions = false): void => {
      const value = unwrap(node);
      if (!ts.isObjectLiteralExpression(value)) return;
      for (const property of value.properties) {
        const name = propertyName(property.name);
        if (!name) continue;
        if (OLD_HOOKS.has(name)) violations.add(`legacy lifecycle ${name}`);
        const initializer = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : undefined;
        const imperative =
          ts.isMethodDeclaration(property) ||
          (initializer !== undefined && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)));
        if (LEVELS.has(name) && !contributions) {
          if (imperative) violations.add(`imperative ${name} level factory`);
          else if (initializer) declaration(initializer);
          continue;
        }
        if (name === 'contributions' && initializer) declaration(initializer, true);
        else if (CONTRIBUTIONS.has(name) && imperative) violations.add(`imperative ${name} registration`);
      }
    };
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        if (ts.isIdentifier(node.expression) && helpers.has(node.expression.text)) {
          composed = true;
          for (const argument of node.arguments) declaration(argument);
        }
        if (ts.isIdentifier(node.expression) && connectors.has(node.expression.text))
          violations.add('connectPoExtensionRunnerHost');
        if (ts.isPropertyAccessExpression(node.expression)) {
          const method = node.expression.name.text;
          const receiver = node.expression.expression;
          if (
            REGISTRATIONS.has(method) ||
            (ts.isIdentifier(receiver) && HOST_RECEIVERS.has(receiver.text) && HOST_METHODS.has(method))
          )
            violations.add(`${receiver.getText(source)}.${method}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (!composed) return `Use ${helper} in the extension entry; the helper owns host initialization and disposal.`;
    return violations.size
      ? `Use ${helper} with declared roots and contributions: ${[...violations].join(', ')}.`
      : null;
  },
};

function unwrapHookExpression(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node) || ts.isAsExpression(node)) {
    node = node.expression;
  }
  return node;
}

const KEBAB_HOOK_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const HOOK_STAGES = new Set(['guard', 'prepare', 'normal', 'settle', 'finalize']);
const SERIAL_HOOK_EVENTS = new Set([
  'tool_call',
  'tool_result',
  'context',
  'before_agent_start',
  'before_provider_request',
  'operation_before',
  'input',
  'session_before_compact',
  'session_before_fork',
  'session_before_switch',
  'session_before_tree',
  'session_start',
  'operation_after',
]);

function toSnake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/gu, '$1-$2')
    .toLowerCase()
    .replaceAll('-', '_');
}

function isKebabHookName(value: string): boolean {
  return value.length <= 64 && KEBAB_HOOK_NAME.test(value);
}

function findEffectiveProperty(node: ts.ObjectLiteralExpression, key: string): ts.ObjectLiteralElementLike | undefined {
  return [...node.properties]
    .reverse()
    .find(
      (property) =>
        ts.isSpreadAssignment(property) ||
        (property.name && ts.isComputedPropertyName(property.name)) ||
        propertyName(property.name) === key,
    );
}

function hookMetadataError(expression: ts.Expression, routedEvent?: string): string | undefined {
  const node = unwrapHookExpression(expression);
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    if (!ts.isBlock(node.body)) return hookMetadataError(node.body, routedEvent);
    let error: string | undefined;
    let returns = false;
    const visit = (child: ts.Node): void => {
      if (error || ts.isFunctionLike(child)) return;
      if (ts.isReturnStatement(child)) {
        returns = true;
        if (child.expression) error = hookMetadataError(child.expression, routedEvent);
      } else ts.forEachChild(child, visit);
    };
    visit(node.body);
    return error ?? (returns ? undefined : 'Return a hook object with literal name and description.');
  }
  // An Effect-built hook, `Effect.map(root.tag, (root) => ({ ... }))`, is checked through its callback.
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'Effect'
  ) {
    const callback = node.arguments.at(-1);
    if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)))
      return hookMetadataError(callback, routedEvent);
    if (node.expression.name.text === 'succeed' && node.arguments[0])
      return hookMetadataError(node.arguments[0], routedEvent);
  }
  if (ts.isIdentifier(node) && node.text === 'undefined') return undefined;
  if (ts.isConditionalExpression(node))
    return hookMetadataError(node.whenTrue, routedEvent) ?? hookMetadataError(node.whenFalse, routedEvent);
  if (!ts.isObjectLiteralExpression(node)) return 'Declare the hook object directly in defineHook or its factory.';

  let hookName: string | undefined;
  for (const key of ['name', 'description'] as const) {
    const field = findEffectiveProperty(node, key);
    if (!field || !ts.isPropertyAssignment(field) || !ts.isStringLiteralLike(field.initializer))
      return `Declare hook ${key} as a string literal after any spread.`;
    const value = field.initializer.text;
    if (key === 'name') {
      if (!isKebabHookName(value)) return `Hook name '${value}' must be kebab case and at most 64 characters.`;
      hookName = value;
    }
    if (key === 'description' && (!value.trim() || value.length > 240 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)))
      return 'Hook description must be nonblank, one line and at most 240 characters.';
  }

  const eventField = findEffectiveProperty(node, 'event');
  let effectiveEvent: string | undefined;
  if (eventField && ts.isPropertyAssignment(eventField) && !ts.isComputedPropertyName(eventField.name)) {
    const eventValue = unwrapHookExpression(eventField.initializer);
    if (!ts.isStringLiteralLike(eventValue) || !eventValue.text.trim())
      return 'Declare hook event as a nonblank string literal (or omit it to inherit the routed filename).';
    effectiveEvent = eventValue.text;
  } else if (!eventField) {
    effectiveEvent = routedEvent;
  }

  const stageField = findEffectiveProperty(node, 'stage');
  if (
    stageField &&
    !ts.isSpreadAssignment(stageField) &&
    !(stageField.name && ts.isComputedPropertyName(stageField.name))
  ) {
    if (!ts.isPropertyAssignment(stageField)) return `Declare hook stage as one of: ${[...HOOK_STAGES].join(', ')}.`;
    const stageValue = unwrapHookExpression(stageField.initializer);
    if (!(ts.isIdentifier(stageValue) && stageValue.text === 'undefined')) {
      if (!ts.isStringLiteralLike(stageValue) || !HOOK_STAGES.has(stageValue.text))
        return `Declare hook stage as one of: ${[...HOOK_STAGES].join(', ')}.`;
    }
  }

  const edgeSets: Record<'before' | 'after', Set<string>> = { before: new Set(), after: new Set() };
  for (const key of ['before', 'after'] as const) {
    const field = findEffectiveProperty(node, key);
    if (!field || ts.isSpreadAssignment(field) || (field.name && ts.isComputedPropertyName(field.name))) continue;
    if (!ts.isPropertyAssignment(field)) return `Declare hook ${key} as an array of kebab-case string literals.`;
    const value = unwrapHookExpression(field.initializer);
    if (ts.isIdentifier(value) && value.text === 'undefined') continue;
    if (!ts.isArrayLiteralExpression(value)) return `Declare hook ${key} as an array of kebab-case string literals.`;
    for (const element of value.elements) {
      if (ts.isSpreadElement(element)) return `Declare hook ${key} entries as kebab-case string literals.`;
      const entry = unwrapHookExpression(element);
      if (!ts.isStringLiteralLike(entry)) return `Declare hook ${key} entries as kebab-case string literals.`;
      const target = entry.text;
      if (!isKebabHookName(target))
        return `Hook ${key} target '${target}' must be kebab case and at most 64 characters.`;
      if (edgeSets[key].has(target)) return `Hook ${key} contains duplicate target '${target}'.`;
      if (hookName !== undefined && target === hookName) return `Hook ${key} cannot reference itself ('${target}').`;
      edgeSets[key].add(target);
    }
  }
  for (const target of edgeSets.before) {
    if (edgeSets.after.has(target)) return `Hook cannot declare '${target}' in both before and after.`;
  }

  const failureField = findEffectiveProperty(node, 'failure');
  const failureValue =
    failureField && ts.isPropertyAssignment(failureField) && !ts.isComputedPropertyName(failureField.name)
      ? unwrapHookExpression(failureField.initializer)
      : undefined;
  const bestEffortField = findEffectiveProperty(node, 'bestEffort');
  const isBestEffort =
    bestEffortField &&
    ts.isPropertyAssignment(bestEffortField) &&
    !ts.isComputedPropertyName(bestEffortField.name) &&
    unwrapHookExpression(bestEffortField.initializer).kind === ts.SyntaxKind.TrueKeyword;
  const concurrentField = findEffectiveProperty(node, 'concurrent');
  const isConcurrent =
    concurrentField &&
    ts.isPropertyAssignment(concurrentField) &&
    !ts.isComputedPropertyName(concurrentField.name) &&
    unwrapHookExpression(concurrentField.initializer).kind === ts.SyntaxKind.TrueKeyword;

  if (failureValue && ts.isStringLiteralLike(failureValue) && failureValue.text === 'block') {
    if (isBestEffort) return "Hook cannot combine failure: 'block' with bestEffort: true.";
    if (effectiveEvent !== undefined && effectiveEvent !== 'operation_before')
      return `Hook failure: 'block' is only valid on 'operation_before', not '${effectiveEvent}'.`;
  }
  if (isConcurrent && effectiveEvent !== undefined && SERIAL_HOOK_EVENTS.has(effectiveEvent))
    return `Hook concurrent: true is not allowed on serial event '${effectiveEvent}'.`;

  return undefined;
}

export const hookMetadata: RuleDefinition = {
  preflight: true,
  rule: 'Declare lifecycle hooks through defineHook with a purpose name and one-line description',
  rationale: 'Brain describes each live interceptor from its declaration, not from comments or inferred file names.',
  check(filePath, configRoot) {
    const relative = projectPath(filePath, configRoot);
    if (!relative?.startsWith('src/') || !relative.endsWith('.ts') || !fs.existsSync(filePath)) return null;
    const text = fs.readFileSync(filePath, 'utf8');
    const routedMatch = relative.startsWith('src/extensions/') ? /\/hook\/([^/]+)\.server\.ts$/u.exec(relative) : null;
    const routed = routedMatch !== null;
    const routedEvent = routedMatch?.[1] ? toSnake(routedMatch[1]) : undefined;
    if (!routed && !text.includes('defineHook') && !text.includes('registerHook')) return null;
    const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
    const helpers = new Set(['defineHook']);
    const routedContainers = new Set(['defineRoutedContribution']);
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const binding of bindings.elements) {
          const imported = binding.propertyName?.text ?? binding.name.text;
          if (imported === 'defineHook') helpers.add(binding.name.text);
          if (imported === 'defineRoutedContribution') routedContainers.add(binding.name.text);
        }
      }
    }
    if (routed) {
      const shadowsHelper = source.statements.some(
        (statement) =>
          ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
            statement.name !== undefined &&
            (helpers.has(statement.name.text) || routedContainers.has(statement.name.text))) ||
          (ts.isVariableStatement(statement) &&
            statement.declarationList.declarations.some(
              (declaration) =>
                ts.isIdentifier(declaration.name) &&
                (helpers.has(declaration.name.text) || routedContainers.has(declaration.name.text)),
            )),
      );
      if (shadowsHelper)
        return 'Import defineHook from @agimon-ai/po-core/pluginAbi instead of shadowing it in a routed hook file.';
    }
    const isDefineHook = (node: ts.Node): boolean =>
      ts.isCallExpression(node) && ts.isIdentifier(node.expression) && helpers.has(node.expression.text);
    const isRoutedHook = (node: ts.Expression): boolean => {
      const value = unwrapHookExpression(node);
      return (
        isDefineHook(value) ||
        (ts.isCallExpression(value) &&
          ts.isIdentifier(value.expression) &&
          routedContainers.has(value.expression.text) &&
          !!value.arguments[0] &&
          isDefineHook(unwrapHookExpression(value.arguments[0])))
      );
    };
    if (
      routed &&
      !source.statements.some((statement) => ts.isExportAssignment(statement) && isRoutedHook(statement.expression))
    )
      return 'Default-export the routed hook through defineHook, inside defineRoutedContribution for optional hooks.';

    let finding: string | null = null;
    const visit = (node: ts.Node): void => {
      if (finding) return;
      if (ts.isCallExpression(node)) {
        const argument = node.arguments[0];
        if (isDefineHook(node)) {
          finding = argument
            ? (hookMetadataError(argument, routedEvent) ?? null)
            : 'Pass a described hook to defineHook.';
        } else if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'registerHook') {
          if (routed) {
            finding =
              'Register routed hooks declaratively through export default defineHook(...), not imperative registerHook(...).';
          } else if (argument && ts.isObjectLiteralExpression(unwrapHookExpression(argument))) {
            // A runtime registration takes a plain hook object; defineHook builds a routed Effect contribution.
            finding = hookMetadataError(argument) ?? null;
          }
        }
      }
      if (!finding) ts.forEachChild(node, visit);
    };
    visit(source);
    return finding;
  },
};
