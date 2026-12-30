/** `artifacts-grouped-by-plugin-1792656000000.md` reads as `Artifacts grouped by plugin`. */
export function planArtifactTitle(name: string): string {
  const words = name.replace(/(?:-\d+)?\.md$/u, '').replaceAll('-', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
