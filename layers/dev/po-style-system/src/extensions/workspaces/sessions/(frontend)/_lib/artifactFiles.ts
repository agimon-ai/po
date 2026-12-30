/** Reads what the Artifacts section shows from `renderArtifactName` names in `style-system-renders/` (see services/renderImages). */

const NAME_PATTERN = /^(.+?)(-dark)?-[0-9a-f]{8}\.png$/u;

export interface RenderFile {
  /** Shared by the light and dark render of one story. */
  story: string;
  title: string;
  dark: boolean;
}

/**
 * `artifacts-sourcesface-closed-dark-5e6f7a8b.png` reads story `Artifacts sourcesface closed`, dark.
 * ponytail: slugs lose the component and story split and their casing; read the render metadata to title `Artifacts/SourcesFace: Closed`.
 */
export function renderFile(name: string): RenderFile {
  const match = NAME_PATTERN.exec(name);
  const story = match?.[1] ?? name.replace(/\.png$/u, '');
  const words = story.replace(/-+/gu, ' ').trim();
  return { story, title: words ? words[0]!.toUpperCase() + words.slice(1) : name, dark: match?.[2] !== undefined };
}
