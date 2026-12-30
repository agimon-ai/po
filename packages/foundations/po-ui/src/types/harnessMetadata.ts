/**
 * The slice of harness state the header renders.
 *
 * A projection of the store rather than its own reader. This used to
 * re-implement five of the state keys with its own list parser and its own
 * default mode, which is two definitions of one protocol to keep in step.
 */

const DEFAULT_PRESET = 'copilot';

export interface PoHarnessMetadata {
  root?: string;
  /** The one named preset this session runs under. */
  preset: string;
  domains: string[];
  /** The layer components the preset resolved to. */
  layers: string[];
  profile?: string;
}

function parseList(value: string | undefined): string[] {
  return value
    ? value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
}

export function parsePoHarnessMetadata(environment: Record<string, string | undefined> = {}): PoHarnessMetadata {
  return {
    root: environment.PO_ROOT,
    preset: environment.PO_PRESET?.trim() || DEFAULT_PRESET,
    domains: parseList(environment.PO_DOMAINS),
    layers: parseList(environment.PO_LAYERS),
    profile: environment.PO_PROFILE?.trim() || undefined,
  };
}
