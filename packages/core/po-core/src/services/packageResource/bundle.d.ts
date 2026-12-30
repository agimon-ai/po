/** The Worker build's resource map: `/bundle/<package folder>/<path>` to file text. */
declare module 'virtual:po-bundle' {
  const files: Readonly<Record<string, string>>;
  export default files;
}
