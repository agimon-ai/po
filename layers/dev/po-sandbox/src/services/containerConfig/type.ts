/** A host Po config file rewritten for a container, and the host-local paths it left out. */
export interface ContainerConfig {
  readonly text: string;
  readonly dropped: readonly string[];
}

/**
 * The catalog package a host-local package path stands for: the name in its package.json when the container runtime's
 * catalog holds it, else undefined.
 */
export type LocalPackageName = (specifier: string) => Promise<string | undefined>;
