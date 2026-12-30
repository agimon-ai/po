import { createSessionGroupStore } from '../src/services/sessionGroups';
import { replayDatabase } from './replayDatabase';

export async function openTestGroupStore(file: string) {
  const connection = await replayDatabase(file);
  try {
    const groups = await createSessionGroupStore({ connection });
    return { ...groups, close: connection.close };
  } catch (error) {
    await connection.close();
    throw error;
  }
}
