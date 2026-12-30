import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import { dashboardStateFor, useDashboardState } from '../../src/web/stores/dashboardStateStore';

it('retains a draft and pending admission when another app mounts the same form', () => {
  let current!: ReturnType<typeof useDashboardState<{ draft: string; pending: boolean }>>;
  const initial = vi.fn(() => ({ draft: '', pending: false }));
  function Form({ resource }: { resource: string }) {
    current = useDashboardState(resource, initial);
    return createElement('output', null, current[0].draft);
  }
  expect(renderToStaticMarkup(createElement(Form, { resource: 'form/one' }))).toContain('<output></output>');
  const [, update, original] = current;
  update({ draft: 'unsaved', pending: true });
  expect(original.state.pending).toBe(true);
  expect(renderToStaticMarkup(createElement(Form, { resource: 'form/one' }))).toContain('unsaved');
  expect(current[2]).toBe(original);
  expect(initial).toHaveBeenCalledTimes(1);
  current[1]((state) => ({ ...state, pending: false }));
  expect(original.state).toEqual({ draft: 'unsaved', pending: false });
  renderToStaticMarkup(createElement(Form, { resource: 'form/two' }));
  expect(current[0]).toEqual({ draft: '', pending: false });
  // A callback admitted by the old view updates its resource, not the current form.
  update((state) => ({ ...state, draft: 'acknowledged' }));
  expect(current[0].draft).toBe('');
  expect(dashboardStateFor('form/one', { draft: '', pending: false }).state.draft).toBe('acknowledged');
});

it('supports falsy state without reinitialization', () => {
  expect(dashboardStateFor('empty', undefined)).toBe(dashboardStateFor('empty', undefined));
  const store = dashboardStateFor('busy', false);
  store.setState(() => true);
  expect(dashboardStateFor('busy', false).state).toBe(true);
});
