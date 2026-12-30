/**
 * Fingerprint the files a bash call may have touched and report which moved
 * between two such manifests.
 *
 * A manifest holds only the files worth watching, which the tracker chooses:
 * what git calls dirty plus what it already follows. It is never a walk of the
 * whole tree, because statting every file after every command kept the host busy
 * for the life of a session.
 *
 * Declared here, not beside its implementation: services may import types but
 * never adapters, so a port living in src/adapters would be unreachable from
 * the code that needs it.
 */
export interface TreeManifest {
  /** Absolute path to an opaque fingerprint of the file's size and modification time. */
  readonly entries: ReadonlyMap<string, string>;
}

export interface TreeManifestPort {
  /**
   * One file's fingerprint, or undefined when it is not there. A caller that
   * already handled a file folds this into its manifest so the next comparison
   * does not report the same change twice.
   */
  fingerprint(filePath: string): Promise<string | undefined>;
  /**
   * When the file was last written, in epoch milliseconds, or undefined when it
   * is not there.
   *
   * A comparison of two manifests only says a file differs between them, not
   * when it moved, so a path left dirty by earlier work looks the same as one a
   * command just wrote. Reading the modification time back tells the two apart.
   */
  modifiedAt(filePath: string): Promise<number | undefined>;
  /** Every path added, removed, or modified between two manifests, sorted. */
  changed(before: TreeManifest, after: TreeManifest): string[];
  /**
   * Whether two fingerprints disagree about the file's size.
   *
   * A fingerprint is opaque to everything outside the adapter that wrote it, so
   * the size question is asked here rather than by parsing the string at the
   * call site. Size is the cheap half of the answer to "did the bytes move": a
   * different size proves they did, while an equal size proves nothing either
   * way and leaves the caller to compare content.
   *
   * Answers false when either side is absent. A path that appeared or vanished
   * is a creation or a deletion, which the caller already knows from the
   * manifests themselves and must not route through here.
   */
  sizeChanged(before: string | undefined, after: string | undefined): boolean;
}
