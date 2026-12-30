import type { PoIsolateRequest } from '@agimon-ai/po-core/platform';
import { parseAst } from 'rolldown/parseAst';

import type { AstNode } from './compile';

function node(value: unknown): AstNode | undefined {
  return value && typeof value === 'object' && 'type' in value ? (value as AstNode) : undefined;
}

function children(value: unknown): AstNode[] {
  return Array.isArray(value) ? value : [];
}

function annotation(field: AstNode): AstNode | undefined {
  return node(node(field.typeAnnotation)?.typeAnnotation);
}

/** Only reject a literal when every alternative is understood and incompatible. */
function incompatible(value: AstNode, type?: AstNode): boolean {
  if (!type) return false;
  if (type.type === 'TSUnionType') return children(type.types).every((part) => incompatible(value, part));
  if (value.type === 'ObjectExpression' && type.type === 'TSTypeLiteral') {
    const fields = children(value.properties);
    if (fields.some((field) => field.type !== 'Property' || field.computed || field.kind !== 'init')) return false;
    return children(type.members).some((member) => {
      if (member.type !== 'TSPropertySignature' || member.computed) return false;
      const key = node(member.key)?.name;
      if (!key) return false;
      const field = fields.findLast((item) => (node(item.key)?.name ?? node(item.key)?.value) === key);
      const literal = node(field?.value);
      return literal ? incompatible(literal, annotation(member)) : !member.optional;
    });
  }
  if (value.type === 'ObjectExpression' || value.type === 'ArrayExpression') {
    return ['TSStringKeyword', 'TSNumberKeyword', 'TSBooleanKeyword', 'TSLiteralType'].includes(type.type);
  }
  if (value.type !== 'Literal') return false;
  switch (type.type) {
    case 'TSStringKeyword':
      return typeof value.value !== 'string';
    case 'TSNumberKeyword':
      return typeof value.value !== 'number';
    case 'TSBooleanKeyword':
      return typeof value.value !== 'boolean';
    case 'TSLiteralType':
      return node(type.literal)?.type === 'Literal' && value.value !== node(type.literal)?.value;
    case 'TSTypeLiteral':
    case 'TSArrayType':
      return true;
    default:
      return false;
  }
}

function invalidArguments(signature: string, args: AstNode[]): boolean {
  try {
    const declaration = parseAst('interface Check { ' + signature + ' }', { lang: 'ts' }, 'signature.ts').body[0];
    if (declaration?.type !== 'TSInterfaceDeclaration') return false;
    const field = node(declaration.body.body[0]);
    const method = field?.type === 'TSPropertySignature' ? annotation(field) : field;
    if ((method?.type !== 'TSMethodSignature' && method?.type !== 'TSFunctionType') || method.typeParameters)
      return false;
    const params = children(method.params);
    if (params.some((param) => param.type !== 'Identifier' || param.name === 'this')) return false;
    return params.some((param, index) =>
      args[index] ? incompatible(args[index], annotation(param)) : !param.optional,
    );
  } catch {
    return false;
  }
}

/** Inspect unconditional expressions in the generated main wrapper, never callbacks or guarded branches. */
export function preflight(
  program: AstNode,
  request: PoIsolateRequest,
  code: string,
  builtins: ReadonlySet<string>,
): string | undefined {
  const lookup = request.lookupScriptCall;
  if (!lookup) return;
  const wrapper = node(node(children(program.body)[0]?.expression)?.callee);
  const statements = children(node(wrapper?.body)?.body);
  // A script may install its own globals or hoist a var from a nested block.
  const dynamicScope = /\b(?:var|globalThis)\b/u.test(code);
  const local = new Set(['arguments', '__po_main']);
  function bind(pattern: unknown): void {
    const item = node(pattern);
    if (!item) return;
    if (item.type === 'Identifier') local.add(String(item.name));
    else if (item.type === 'ObjectPattern')
      for (const prop of children(item.properties)) bind(prop.value ?? prop.argument);
    else if (item.type === 'ArrayPattern') children(item.elements).forEach(bind);
    else bind(item.left ?? item.argument);
  }
  for (const statement of statements) {
    bind(statement.id);
    const assignment = node(statement.expression);
    if (assignment?.type === 'AssignmentExpression') bind(assignment.left);
    for (const decl of children(statement.declarations)) bind(decl.id);
  }
  for (const statement of statements) {
    const expressions =
      statement.type === 'VariableDeclaration'
        ? children(statement.declarations).map((decl) => decl.init)
        : [statement.expression ?? statement.argument];
    for (const expression of expressions) {
      const outer = node(expression);
      const call = outer?.type === 'AwaitExpression' ? node(outer.argument) : outer;
      let target = call?.type === 'CallExpression' ? node(call.callee) : call;
      const path: string[] = [];
      while (target?.type === 'MemberExpression' && !target.computed && !target.optional) {
        path.unshift(String(node(target.property)?.name));
        target = node(target.object);
      }
      if (target?.type !== 'Identifier' || call?.optional) continue;
      const global = String(target.name);
      if (local.has(global) || builtins.has(global)) continue;
      const member = path.join('.');
      const known = Object.hasOwn(request.globals, global);
      const match = lookup(global, member);
      const hint = match
        ? ' Use ' + match.name.slice(0, match.name.lastIndexOf('.') + 1) + match.signatures[0].slice(0, 500)
        : '';
      if (!known && dynamicScope) continue;
      if (!known) return global + ' is not defined.' + (hint || ' Check available globals with discover().');
      if (!match || call?.type !== 'CallExpression' || !member) continue;
      const name = global + '.' + member;
      if (match.name !== name) {
        const bound = request.globals[global];
        if (path.length === 1 && bound && typeof bound === 'object' && !(member in bound))
          return name + ' is not a function.' + hint;
        request.onDiagnostic?.(name + ' is not declared. Did you mean ' + match.name + '?' + hint);
        continue;
      }
      const args = children(call.arguments);
      if (
        !args.some((arg) => arg.type === 'SpreadElement') &&
        match.signatures.every((signature) => invalidArguments(signature, args))
      )
        return 'Invalid arguments for ' + name + '.' + hint;
    }
    if (statement.type === 'ReturnStatement' || statement.type === 'ThrowStatement') break;
  }
  return undefined;
}
