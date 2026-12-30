import { EmptyState } from '@agimon-ai/po-web-components';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

/**
 * A failed plan read is reached only after the fetch effect settles, which a
 * static render never runs. The panel's state is seeded in hook order instead:
 * detail, error, loading, view, draft, saving, saveNote, attempt.
 */
const seeded = vi.hoisted(() => ({ values: [] as unknown[], setters: [] as ReturnType<typeof vi.fn>[], index: 0 }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect: () => {},
    useState: (initial: unknown) => {
      const at = seeded.index++;
      const setter = vi.fn();
      seeded.setters[at] = setter;
      return [at in seeded.values ? seeded.values[at] : initial, setter];
    },
  };
});

vi.mock('@agimon-ai/po-core/web', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-core/web')>()),
  useT: () => (_key: string, fallback: string) => fallback,
}));

const { PlanPanel } = await import('../../src/extensions/workspaces/sessions/(frontend)/fill/_components/PlanPanel');

function find(
  node: ReactNode,
  match: (element: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, match);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (match(node)) return node;
  return find(node.props.children as ReactNode, match);
}

describe('the plan tab after a failed read', () => {
  it('shows an error card whose Retry runs the same fetch again', () => {
    seeded.values = [undefined, 'plan file is gone'];
    seeded.index = 0;
    const tree = PlanPanel(slotPropsFixture().props);
    const card = find(tree, (element) => element.type === EmptyState);

    expect(card?.props.tone).toBe('error');
    expect(card?.props.title).toBe("Couldn't read this plan");
    expect(card?.props.description).toBe('plan file is gone');
    const action = card?.props.action as { label: string; onAction: () => void };
    expect(action.label).toBe('Retry');

    action.onAction();
    const bumpAttempt = seeded.setters[7]!;
    expect(bumpAttempt).toHaveBeenCalledTimes(1);
    const update = bumpAttempt.mock.calls[0]![0] as (count: number) => number;
    expect(update(2)).toBe(3);
  });

  it('keeps a loaded plan on screen with no Retry card when only a later refresh failed', () => {
    seeded.values = [{ title: 'plan', content: '# plan', hash: 'h', unavailable: false }, 'refresh failed'];
    seeded.index = 0;
    const tree = PlanPanel(slotPropsFixture().props);

    expect(find(tree, (element) => element.type === EmptyState)).toBeUndefined();
  });
});
