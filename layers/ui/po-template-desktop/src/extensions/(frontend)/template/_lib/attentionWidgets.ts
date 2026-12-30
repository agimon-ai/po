import { chosenWidgets, type DesktopLayout } from './windowLayout';

/** Display only. Editing and persistence must continue to use the saved layout. */
export function attentionWidgets(layout: DesktopLayout, available: readonly string[], actionable: readonly string[]) {
  const chosen = chosenWidgets(layout, available);
  const priority = available.filter((name) => actionable.includes(name));
  const temporary = priority.filter((name) => !chosen.includes(name));
  return {
    shown: [...priority, ...chosen.filter((name) => !priority.includes(name))],
    expanded: [...chosen.filter((name) => !layout.collapsed.includes(name)), ...temporary],
  };
}
