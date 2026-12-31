import { Option, Schema } from 'effect';

export function objectiveGuard<S extends Schema.ConstraintDecoder<unknown>>(schema: S) {
  const decode = Schema.decodeUnknownOption(schema, { onExcessProperty: 'error' });
  return (value: unknown): value is S['Type'] => Option.isSome(decode(value));
}

export function mutableStruct<F extends Record<string, Schema.Constraint>>(fields: F) {
  return Schema.Struct(
    Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, Schema.mutableKey(field)])) as {
      [K in keyof F]: Schema.mutableKey<F[K]>;
    },
  );
}

// JSON Schema measures strings in Unicode code points, not UTF-16 units.
export function objectiveText(max: number) {
  return Schema.String.check(Schema.makeFilter((value) => value.length > 0 && Array.from(value).length <= max));
}
export const nonnegativeInteger = Schema.Finite.check(
  Schema.makeFilter(Number.isInteger),
  Schema.isGreaterThanOrEqualTo(0),
);
export const positiveInteger = nonnegativeInteger.check(Schema.isGreaterThanOrEqualTo(1));
