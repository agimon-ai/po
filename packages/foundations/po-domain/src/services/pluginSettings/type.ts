import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

/** The host pieces Settings > Plugins reads and writes through. */
export interface PluginSettingsHost {
  fs: FileSystem;
  path: Path.Path;
  readOrigin: () => Promise<string>;
  /** The person's home; `~/.po/domains.yaml` and `~/.po/plugins` hang off it. */
  homeDirectory: string;
  /** Host-admitted environment; never read from the process or an API payload. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Set when the page is opened for one workspace: edits land in its `.po/domains.yaml`, over the personal file. */
  workspaceRoot?: string;
  /** On the computer's page, every workspace Po knows: deleting a plugin clears it from their files too. */
  workspaceRoots?: readonly string[];
}
