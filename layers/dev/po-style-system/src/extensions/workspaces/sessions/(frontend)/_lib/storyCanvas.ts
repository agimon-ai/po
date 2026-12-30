import type { CanvasStoryNode } from '../../../../../types/infiniteCanvas';

/** A canvas story card as a preview request; the story path is workspace-relative, as Infinite canvas opens it. */
export function storyCardRequest(
  node: CanvasStoryNode,
): { appPath: string; storyPath: string; storyExport?: string } | undefined {
  const { projectPath, storyPath, storyExport } = node.ref ?? {};
  if (!projectPath || !storyPath) return undefined;
  const projectPrefix = `${projectPath}/`;
  return {
    appPath: projectPath,
    storyPath: storyPath.startsWith(projectPrefix) ? storyPath : `${projectPrefix}${storyPath}`,
    ...(storyExport ? { storyExport } : {}),
  };
}
