import type { Mode } from '@agimon-ai/po-web-dashboard';

/** The modes a session reports as loaded but off: the only ones that can be turned on next. */
export function offModes(modes: readonly Mode[]): ReadonlySet<string> {
  return new Set(modes.filter((mode) => mode.availability === 'off').map((mode) => mode.id));
}

/**
 * The dock tab to show for a mode that just turned on: the mode's own face, else Activity when
 * one of its groups lives there. Null when no mode turned on or the one that did shows nothing.
 * Only a reported off counts as the start, so a session attaching with modes already on stays quiet.
 */
export function revealedTab(
  wasOff: ReadonlySet<string>,
  modes: readonly Mode[],
  faces: readonly { id: string; requiredMode?: string }[],
  groups: readonly { name: string }[],
): string | null {
  for (const mode of modes) {
    if (mode.availability !== 'on' || !wasOff.has(mode.id)) continue;
    const face = faces.find((candidate) => candidate.requiredMode === mode.name);
    if (face !== undefined) return face.id;
    const groupNames = [mode.name, mode.id, mode.activityGroup];
    if (groups.some((group) => groupNames.includes(group.name))) return 'activity';
  }
  return null;
}
