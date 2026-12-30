/**
 * The message of a thrown value, without throwing itself: `String()` throws for values such as `Object.create(null)`,
 * and code that formats an error must not fail for the value it formats.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return Object.prototype.toString.call(error);
  }
}

// One class per error across every package: the stores in @agimon-ai/po-persist, po-db and this kernel all throw
// these, so `instanceof` and `Effect.catchTag` match whichever package raised them.
export { NewerSchemaError, UnsupportedSchemaError } from '@agimon-ai/po-contract/db';
