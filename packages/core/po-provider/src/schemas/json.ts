/** Any JSON value. Equal to po-core's `JsonValue`; a type-equality test keeps the two in step. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
