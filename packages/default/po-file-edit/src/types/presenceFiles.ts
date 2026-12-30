/**
 * What edit presence reads of a file.
 *
 * Presence only needs to know that a path is a file, where it really lives, and
 * the bytes it holds to tag them. Asking the host for those, rather than Node,
 * is what lets the same presence run where the files are a Durable Object's.
 *
 * Declared here, not beside its implementation: services may import types but
 * never adapters.
 */
export interface PresenceFiles {
  isFile(filePath: string): Promise<boolean>;
  /** The path with links resolved, or undefined when the file is not there. */
  realpath(filePath: string): Promise<string | undefined>;
  /** The file's bytes, or undefined when they cannot be read. */
  read(filePath: string): Promise<Uint8Array | undefined>;
}
