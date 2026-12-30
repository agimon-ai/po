import { UnsupportedCapabilityError } from '../../dataTypes/dbErrors';
import type { DbCapabilities } from '../../schemas/db';

/** Nested transactions are savepoints; refuse them where the connection has none (Durable Objects). */
export function assertSavepoints(capabilities: DbCapabilities): void {
  if (!capabilities.supportsSavepoints)
    throw new UnsupportedCapabilityError({
      message: `Nested transactions need savepoints, which this ${capabilities.dialect} connection does not support.`,
      capability: 'supportsSavepoints',
    });
}

/** Runs `body` inside a savepoint on `exec`, releasing it on success and rolling back to it on failure. */
export async function withSavepoint<T>(
  exec: (sql: string) => Promise<void>,
  name: string,
  body: () => Promise<T>,
): Promise<T> {
  await exec(`SAVEPOINT ${name}`);
  try {
    const result = await body();
    await exec(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (error) {
    await exec(`ROLLBACK TO SAVEPOINT ${name}`);
    throw error;
  }
}
