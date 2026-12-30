import { normalizeClientDeviceName, isPoClientToken } from '../../exports/clientMetadata';
import type { PoClientDevice, PoClientDeviceRegistry, PoClientDeviceStorage } from '../../schemas/clientDevices';
const MAX_DEVICES = 1024;
const OBSERVATION_INTERVAL_MS = 30_000;
/** One instance per logical host. Storage failures remain visible to the caller. */
export function createClientDeviceRegistry(storage: PoClientDeviceStorage, now = Date.now): PoClientDeviceRegistry {
  let records: PoClientDevice[];
  const loaded = storage.load().then((value) => {
    records = value.slice(-MAX_DEVICES);
  });
  let queue = loaded;
  let dirty = false;
  let lastWrite = 0;
  function run<T>(operation: () => Promise<T>): Promise<T> {
    const result = queue.then(operation);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  async function persist(next: PoClientDevice[]): Promise<void> {
    await storage.save(next.map((record) => ({ ...record })));
    records = next;
    dirty = false;
    lastWrite = now();
  }
  return {
    list: () => run(async () => records.map((record) => ({ ...record }))),
    get: (id) =>
      run(async () => {
        const record = records.find((item) => item.deviceId === id);
        return record && { ...record };
      }),
    observe: (metadata) =>
      run(async () => {
        const at = now();
        const previous = records.find((record) => record.deviceId === metadata.deviceId);
        const timestamp = Math.min(at, metadata.nameUpdatedAt);
        const record: PoClientDevice = {
          deviceId: metadata.deviceId,
          deviceName: previous && previous.nameUpdatedAt >= timestamp ? previous.deviceName : metadata.deviceName,
          nameUpdatedAt: previous ? Math.max(previous.nameUpdatedAt, timestamp) : timestamp,
          clientKind: metadata.clientKind,
          browser: metadata.browser,
          platform: metadata.platform,
          firstSeen: previous?.firstSeen ?? at,
          lastSeen: at,
        };
        const next = records.filter((item) => item.deviceId !== record.deviceId);
        if (next.length >= MAX_DEVICES) next.sort((a, b) => a.lastSeen - b.lastSeen).shift();
        next.push(record);
        records = next;
        dirty = true;
        // ponytail: only lastSeen coalesces; a crash inside the interval loses at most that, never a device or name.
        const structural =
          !previous || previous.deviceName !== record.deviceName || previous.nameUpdatedAt !== record.nameUpdatedAt;
        if (structural || at - lastWrite >= OBSERVATION_INTERVAL_MS) await persist(next);
        return { ...record };
      }),
    rename: (id, name) =>
      run(async () => {
        const normalized = normalizeClientDeviceName(name);
        if (!isPoClientToken(id) || !normalized) throw new Error('Invalid client device name or id.');
        const previous = records.find((record) => record.deviceId === id);
        if (!previous) return undefined;
        const record = { ...previous, deviceName: normalized, nameUpdatedAt: now() };
        await persist(records.map((item) => (item.deviceId === id ? record : item)));
        return { ...record };
      }),
    flush: () =>
      run(async () => {
        if (dirty) await persist(records);
      }),
  };
}
