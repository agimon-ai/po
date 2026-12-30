import { isCanvasReferencePath } from '../../../../../types/canvasBoard';
import type { CanvasAddableType } from './canvasBoardEdits';

/**
 * The reference a Po drag payload (`PoDragReference` JSON) carries, when it
 * belongs to `sessionId` and names a file a card can point at; undefined otherwise.
 */
export function dropReferenceFrom(raw: string, sessionId: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A payload that is not JSON came from somewhere else; the drop adds nothing.
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { sessionId: owner, reference } = parsed as Record<string, unknown>;
  return owner === sessionId && typeof reference === 'string' && isCanvasReferencePath(reference)
    ? reference
    : undefined;
}
/** One path the Add card form offers: a session temporary file, session artifact, or workspace file. */
export interface CanvasPathSuggestion {
  path: string;
  source: 'temporary' | 'artifact' | 'workspace';
}

const MAX_TEMPORARY = 8;
const MAX_ARTIFACTS = 8;
const MAX_WORKSPACE = 12;
const MEDIA = /\.(png|jpe?g|gif|webp|svg|avif|mp4|webm|mov|m4v)$/iu;
const STORY = /\.stories\.[cm]?[jt]sx?$/iu;

/**
 * Suggestions for one Add card form, temporary and artifacts first (callers pass
 * them newest first). Frames keep media only; stories keep story files from the workspace.
 */
export function rankSuggestions(
  type: Exclude<CanvasAddableType, 'note'>,
  query: string,
  artifacts: readonly string[],
  files: readonly string[],
  temporary: readonly string[] = [],
): CanvasPathSuggestion[] {
  const needle = query.trim().toLowerCase();
  const keep = (path: string) =>
    (needle === '' || path.toLowerCase().includes(needle)) &&
    (type === 'frame' ? MEDIA.test(path) : type === 'story' ? STORY.test(path) : true);
  const seen = new Set<string>();
  const pick = (paths: readonly string[], source: CanvasPathSuggestion['source'], limit: number) =>
    paths
      .filter((path) => keep(path) && !seen.has(path) && seen.add(path))
      .slice(0, limit)
      .map((path) => ({ path, source }));
  return [
    ...(type === 'story' ? [] : pick(temporary, 'temporary', MAX_TEMPORARY)),
    ...(type === 'story' ? [] : pick(artifacts, 'artifact', MAX_ARTIFACTS)),
    ...pick(files, 'workspace', MAX_WORKSPACE),
  ];
}

/**
 * A story file path split into the project and the story file inside it.
 * ponytail: splits at the first `/src/`; a story index route would know each project's real root.
 */
export function storyRefFrom(path: string): { projectPath?: string; storyPath: string } {
  const at = path.indexOf('/src/');
  return at > 0 ? { projectPath: path.slice(0, at), storyPath: path.slice(at + 1) } : { storyPath: path };
}
