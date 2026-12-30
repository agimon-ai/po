import { deliveryStorage } from '../src/services/networkDatabase/delivery';
import { replayDatabase } from './replayDatabase';
export async function openDelivery(
  file: string,
): Promise<ReturnType<typeof deliveryStorage> & { close(): Promise<void> }> {
  const db = await replayDatabase(file);
  return { ...deliveryStorage(db), close: db.close };
}
