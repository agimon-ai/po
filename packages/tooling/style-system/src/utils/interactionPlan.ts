import { csfTools } from './csfTools';
import type { StyleSystemHost } from '../services/host';
import type { Node } from '@babel/types';

export const actions = ['click', 'toggle', 'press', 'type', 'key', 'hover'] as const;
export const roles = ['button', 'link', 'textbox', 'checkbox', 'switch', 'tab', 'combobox', 'menuitem'] as const;
export interface InteractionStep {
  action: (typeof actions)[number];
  selector?: string;
  role?: (typeof roles)[number];
  accessibleName?: string;
  value?: string;
}
export interface InteractionPlan {
  steps: InteractionStep[];
}
export type Interactions = 'off' | 'safe-auto' | 'declared-fixture' | InteractionPlan;
export interface ActivePlan {
  policy: 'safe-auto' | 'declared-fixture' | 'explicit-plan';
  steps: InteractionStep[];
}

function property(node: Node | undefined, key: string): Node | undefined {
  if (node?.type !== 'ObjectExpression') return;
  let result: Node | undefined;
  for (const item of node.properties) {
    if (item.type === 'SpreadElement' || item.computed) throw new Error('Expected literal fixture properties');
    const name =
      item.key.type === 'Identifier' ? item.key.name : item.key.type === 'StringLiteral' ? item.key.value : undefined;
    if (name === key) {
      if (result || item.type !== 'ObjectProperty') throw new Error('Expected unique literal fixture property');
      result = item.value;
    }
  }
  return result;
}
function literal(node: Node | null, depth = 0): unknown {
  if (depth < 4) {
    if (node?.type === 'StringLiteral') return node.value;
    if (node?.type === 'ArrayExpression' && node.elements.length <= 7)
      return node.elements.map((item) => literal(item, depth + 1));
    if (node?.type === 'ObjectExpression')
      return Object.fromEntries(
        node.properties.map((item) => {
          if (
            item.type === 'ObjectProperty' &&
            !item.computed &&
            (item.key.type === 'Identifier' || item.key.type === 'StringLiteral')
          ) {
            const name = item.key.type === 'Identifier' ? item.key.name : item.key.value;
            return [name, literal(property(node, name)!, depth + 1)];
          }
          throw new Error('Expected literal interaction fixture');
        }),
      );
  }
  throw new Error('Expected bounded literal interaction fixture');
}
// Never import the module or evaluate play, identifiers, getters or spreads.
export function declaredFixture(source: string, storyExport: string, host?: StyleSystemHost): unknown {
  const file = csfTools(host).babelParse(source);
  for (const statement of file.program.body) {
    if (statement.type !== 'ExportNamedDeclaration' || statement.declaration?.type !== 'VariableDeclaration') continue;
    for (const declaration of statement.declaration.declarations) {
      if (declaration.id.type !== 'Identifier' || declaration.id.name !== storyExport) continue;
      let node = declaration.init;
      while (node?.type === 'TSAsExpression' || node?.type === 'TSSatisfiesExpression') node = node.expression;
      const fixture = property(property(property(node as Node | undefined, 'parameters'), 'po'), 'interactions');
      if (fixture) {
        const value = literal(fixture);
        return Array.isArray(value) ? { steps: value } : value;
      }
    }
  }
  throw new Error('Missing literal parameters.po.interactions for story export');
}
export function resolvePlan(input: unknown, fixture?: unknown): ActivePlan | undefined {
  if (input === undefined || input === 'off') return;
  if (input === 'safe-auto') return { policy: input, steps: [] };
  const plan = input === 'declared-fixture' ? fixture : input;
  if (
    !plan ||
    typeof plan !== 'object' ||
    Object.keys(plan).length !== 1 ||
    !('steps' in plan) ||
    !Array.isArray(plan.steps) ||
    !plan.steps.length ||
    plan.steps.length > 7
  )
    throw new Error('Expected 1-7 interaction steps plus rest');
  const steps = Array.from(plan.steps, (step: InteractionStep) => {
    if (
      !step ||
      !actions.includes(step.action) ||
      Object.keys(step).some((key) => !['action', 'selector', 'role', 'accessibleName', 'value'].includes(key)) ||
      Object.values(step).some((v) => typeof v !== 'string' || !v.length || v.length > 120) ||
      (step.selector !== undefined
        ? !/^[a-zA-Z0-9_#.[\]="': -]+$/u.test(step.selector) ||
          step.role !== undefined ||
          step.accessibleName !== undefined
        : !step.role || !roles.includes(step.role)) ||
      (step.action === 'type'
        ? !step.value
        : step.action === 'key' || step.action === 'press'
          ? !/^(Enter|Space|Escape|Tab|Arrow(Up|Down|Left|Right)|Backspace|Home|End|[a-zA-Z0-9])$/.test(
              step.value ?? (step.action === 'press' ? 'Space' : ''),
            )
          : step.value !== undefined)
    )
      throw new Error('Invalid interaction step');
    return { ...step };
  });
  return { policy: input === 'declared-fixture' ? input : 'explicit-plan', steps };
}
