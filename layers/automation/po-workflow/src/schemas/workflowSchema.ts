import { Schema as S } from 'effect';

/** Keep mutation available for workflow normalization, registry updates and recovery. */
export function workflowStruct<const F extends S.Struct.Fields>(fields: F) {
  const mutable = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, S.mutableKey(field)])) as {
    [K in keyof F]: S.mutableKey<F[K]>;
  };
  return S.Struct(mutable);
}

/** Reject extra keys at this boundary without imposing that policy on nested schemas. */
export function closedStruct<const F extends S.Struct.Fields>(fields: F) {
  return S.StructWithRest(workflowStruct(fields), [S.Record(S.String, S.Unknown)]).check(
    S.makeFilter((value) =>
      Object.keys(value)
        .filter((key) => !Object.hasOwn(fields, key))
        .map((key) => ({ path: [key], issue: `Unrecognized key: "${key}"` })),
    ),
  );
}

/** Tool descriptors use omission for undefined and closed objects for fixed fields. */
export function workflowToolJson(schema: S.Constraint): Record<string, unknown> {
  const { schema: json, definitions } = S.toJsonSchemaDocument(S.toType(schema), { onExcessProperty: 'error' });
  function visit(node: Record<string, unknown>) {
    if (node.properties) {
      // StructWithRest captures excess keys only to report them as errors.
      delete node.allOf;
      node.additionalProperties = false;
      for (const field of Object.values(node.properties) as Record<string, unknown>[]) {
        // Effect emits a trailing null for undefined. Keep an explicitly nullable branch.
        if (Array.isArray(field.anyOf) && field.anyOf.at(-1)?.type === 'null') {
          field.anyOf.pop();
          if (field.anyOf.length === 1) {
            Object.assign(field, field.anyOf[0]);
            delete field.anyOf;
          }
        }
        visit(field);
      }
    }
    if (Array.isArray(node.anyOf)) node.anyOf.forEach(visit);
    if (Array.isArray(node.allOf)) node.allOf.forEach(visit);
    if (node.additionalProperties && typeof node.additionalProperties === 'object')
      visit(node.additionalProperties as Record<string, unknown>);
  }
  visit(json);
  for (const definition of Object.values(definitions)) visit(definition);
  return Object.keys(definitions).length ? { ...json, $defs: definitions } : json;
}
