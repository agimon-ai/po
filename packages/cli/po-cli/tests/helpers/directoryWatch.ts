import { EventEmitter, on } from 'node:events';

import type { DirectoryWatch } from '@agimon-ai/po-host-node';

export function fakeDirectoryWatch() {
  const watched = new Map<string, (filename: string) => void>();
  const watch: DirectoryWatch = async function* (directory, { signal }) {
    const events = new EventEmitter();
    watched.set(directory, (filename) => events.emit('change', filename));
    try {
      for await (const event of on(events, 'change', { signal })) yield { filename: String(event[0]) };
    } finally {
      watched.delete(directory);
    }
  };
  return { watched, watch };
}
