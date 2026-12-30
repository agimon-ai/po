import { realpath } from 'node:fs/promises';

/** Package managers may invoke the installed executable through a symlink. */
export function isCliEntry(entry: string, moduleUrl: string): Promise<boolean> {
  return realpath(entry).then(
    async (target) => target === (await realpath(new URL(moduleUrl))),
    () => false,
  );
}
