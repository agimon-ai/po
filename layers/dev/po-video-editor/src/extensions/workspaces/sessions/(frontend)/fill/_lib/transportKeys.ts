export type TransportKeyAction =
  | { type: 'togglePlay' }
  | { type: 'toggleMute' }
  | { type: 'seekBy'; delta: number }
  | { type: 'seekTo'; time: number };

const INTERACTIVE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A']);

export interface TransportKeyEventLike {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  target: EventTarget | null;
}

/**
 * Maps a keyboard event on the Video preview wrapper to a transport action.
 * Ignores Ctrl/Meta/Alt shortcuts and events originating inside interactive form controls.
 */
export function mapTransportKey(event: TransportKeyEventLike, durationSeconds: number): TransportKeyAction | null {
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  const target = event.target as { tagName?: string; isContentEditable?: boolean } | null;
  if (target?.isContentEditable) return null;
  if (typeof target?.tagName === 'string' && INTERACTIVE_TAGS.has(target.tagName.toUpperCase())) return null;

  switch (event.key) {
    case ' ':
    case 'k':
    case 'K':
      return { type: 'togglePlay' };
    case 'm':
    case 'M':
      return { type: 'toggleMute' };
    case 'ArrowLeft':
      return { type: 'seekBy', delta: event.shiftKey ? -5 : -1 };
    case 'ArrowRight':
      return { type: 'seekBy', delta: event.shiftKey ? 5 : 1 };
    case 'Home':
      return { type: 'seekTo', time: 0 };
    case 'End':
      return { type: 'seekTo', time: Math.max(0, durationSeconds) };
    default:
      return null;
  }
}
