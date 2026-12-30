/**
 * A path split into its folder (with trailing slash) and final segment, so a
 * narrow row can truncate the folder and keep the filename readable. A trailing
 * slash stays with the final segment, matching how directory listings print it.
 */
export function splitDisplayPath(path: string): { folder: string; name: string } {
  const cut = path.lastIndexOf('/', path.length - 2);
  return cut < 0 ? { folder: '', name: path } : { folder: path.slice(0, cut + 1), name: path.slice(cut + 1) };
}
