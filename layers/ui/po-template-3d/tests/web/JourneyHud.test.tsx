// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { it, vi, expect, afterEach } from 'vitest';

import { bounds, type Journey } from '../../src/extensions/(frontend)/template/_views/Journey.fixture';
import { JourneyHud } from '../../src/extensions/(frontend)/template/_views/JourneyHud.fixture';

function setup(initialActions = false) {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const div = document.createElement('div');
  document.body.append(div);
  const root = createRoot(div);
  const selected = { id: 'po', profile: 'po', assistant: 'Po', title: 'General', running: true };
  const select = vi.fn(),
    back = vi.fn(),
    setRunning = vi.fn(),
    open = vi.fn(),
    setDraft = vi.fn();
  const props: Journey = {
    ...bounds(390, 844),
    initialActions,
    sessions: [selected],
    selected,
    subject: selected,
    recipient: 'Po',
    opening: false,
    draft: '',
    setDraft,
    setRunning,
    open,
    back,
    panel: null,
    select,
    create: vi.fn(),
    preview: vi.fn(),
    preferences: { day: true, reduced: false, paused: false, opacity: 1, dark: false },
    graphicsLost: false,
    retryGraphics: vi.fn(),
  };
  const render = (changes: Partial<Journey> = {}) =>
    act(() => {
      root.render(<JourneyHud {...props} {...changes} />);
    });
  const click = (name: string) =>
    act(() => {
      Array.from(div.querySelectorAll('button'))
        .find((el) => (el.getAttribute('aria-label') ?? el.textContent) === name)!
        .click();
    });
  render();
  return {
    div,
    click,
    render,
    selected,
    select,
    setRunning,
    back,
    open,
    setDraft,
    dispose: () => act(() => root.unmount()),
  };
}
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
it('keeps the composer mounted and never stops on escape', () => {
  const { div, click, back, setRunning, dispose } = setup();
  const input = div.querySelector('input')!;
  expect(document.activeElement).toBe(div.querySelector('section'));
  expect(div.querySelector('[role=log]')?.children).toHaveLength(4);
  act(() => input.focus());
  expect(div.querySelector('[role=log]')?.children).toHaveLength(2);
  click('Expand');
  const escape = () =>
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
  escape();
  expect(back).not.toHaveBeenCalled();
  expect(div.querySelector('input')).toBe(input);
  escape();
  expect(back).toHaveBeenCalledOnce();
  expect(setRunning).not.toHaveBeenCalled();
  click('Stop');
  expect(setRunning).toHaveBeenCalledWith(false);
  dispose();
});
it('dismisses Actions on panel entry, restores Git focus and intercepts cancel', () => {
  const { click, render, div, open, back, dispose } = setup();
  click('Actions');
  click('Run');
  click('More tools');
  expect(open).toHaveBeenCalledWith('tools', 'po');
  render({ panel: 'tools' });
  click('Git');
  expect(open).toHaveBeenCalledWith('git', 'po');
  render({ panel: 'git' });
  const cancel = new Event('cancel', { cancelable: true });
  act(() => {
    div.querySelector('dialog')!.dispatchEvent(cancel);
  });
  expect(cancel.defaultPrevented).toBe(true);
  expect(back).toHaveBeenCalledOnce();
  render({ panel: 'tools' });
  expect(document.activeElement?.textContent).toBe('Git');
  render();
  expect(div.querySelector('dialog')).toBeNull();
  dispose();
});
it('keeps failed drafts, sends attachments and queues follow-ups', () => {
  const { div, render, click, setDraft, setRunning, dispose } = setup();
  render({ draft: '/fail' });
  click('Queue message');
  expect(div.querySelector('[role=alert]')).toBeTruthy();
  expect(setDraft).not.toHaveBeenCalled();
  render({ draft: 'Check' });
  click('Queue message');
  expect(div.textContent).toContain('Queued: Check');
  expect(setDraft).toHaveBeenCalledWith('');
  render({ selected: { id: 'po', profile: 'po', assistant: 'Po', title: 'General', running: false } });
  click('Actions');
  click('Attach');
  click('Attach Camp.png');
  click('Send');
  expect(setRunning).toHaveBeenCalledWith(true);
  expect(div.textContent).toContain('Camp.png');
  dispose();
});
it('keeps dock available, dismissing the wheel before the dock click', () => {
  const { div, click, dispose, back, setRunning, render } = setup(true);
  const wheel = () => div.querySelector('dialog[aria-label=Actions]');
  expect(document.activeElement?.textContent).toBe('Attach');
  click('Voice');
  expect(div.querySelector('dialog button:disabled')?.textContent).toBe('Voice unavailable');
  click('Back');
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });
  expect(wheel()).toBeNull();
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Actions');
  click('Actions');
  const dock = document.createElement('button');
  document.body.append(dock);
  act(() => {
    dock.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  });
  expect(wheel()).toBeNull();
  render({ panel: 'sessions' });
  render();
  expect(wheel()).toBeNull();
  expect(back).not.toHaveBeenCalled();
  expect(setRunning).not.toHaveBeenCalled();
  dispose();
});
it.each([
  ['Document', 'document'],
  ['Image', 'image'],
  ['Calendar', 'sessionCalendar'],
  ['Author', 'author'],
  ['Tasks', 'tasks'],
] as const)('routes %s with the session and restores its group', (group, panel) => {
  const { div, click, render, open, back, dispose } = setup();
  render({ panel: 'tools' });
  div.querySelector('fieldset')!.scrollTop = 47;
  click(group);
  expect(open).toHaveBeenCalledWith(panel, 'po');
  render({ panel, ancestors: ['tools'] });
  expect(div.querySelector('dialog')?.textContent).toContain('Po · General');
  click('Back');
  expect(back).toHaveBeenCalledOnce();
  render({ panel: 'tools' });
  expect(document.activeElement?.textContent).toBe(group);
  expect(div.querySelector('fieldset')!.scrollTop).toBe(47);
  dispose();
});
it('recovers missing tabs and removed origins without leaving the session', () => {
  const { div, click, render, select, dispose } = setup();
  render({ panel: 'git', ancestors: ['tools'] });
  click('Disable Worktrees');
  expect(div.querySelector('[role=alert]')?.textContent).toContain('unavailable');
  click('Back');
  render({ panel: 'tools' });
  expect(document.activeElement?.textContent).toBe('Git');
  click('Restore Git tools');
  click('Git');
  render({ panel: 'git', ancestors: ['tools'] });
  click('Remove Git group');
  click('Back');
  expect(select).toHaveBeenCalledWith('po');
  render();
  render({ panel: 'tools' });
  expect(div.querySelector('[data-group=Git]')).toBeNull();
  expect(select).toHaveBeenCalledTimes(1);
  dispose();
});
it('keeps Activity mounted under Queue and preserves the draft during graphics recovery', () => {
  const { div, click, render, open, dispose } = setup();
  const input = div.querySelector('input');
  render({ graphicsLost: true, draft: 'Resume', panel: 'activity' });
  const caller = div.querySelector('dialog');
  click('Queue');
  expect(open).toHaveBeenCalledWith('queue', 'po');
  render({ panel: 'queue', ancestors: ['activity'], draft: 'Resume', graphicsLost: true });
  expect(div.querySelector('dialog')).toBe(caller);
  render({ panel: 'activity', draft: 'Resume' });
  expect(div.querySelector('dialog')).toBe(caller);
  render({ draft: 'Resume' });
  expect(div.querySelector('input')).toBe(input);
  expect(input?.value).toBe('Resume');
  dispose();
});
it('opens the admitted child and returns to its parent', () => {
  const { click, render, selected, select, dispose } = setup();
  const mira = { ...selected, id: 'mira', assistant: 'Mira', title: 'Design review' };
  const tuck = { ...mira, id: 'tuck', assistant: 'Tuck', title: 'Build' };
  const sessions = [mira, tuck];
  render({ sessions, selected: mira, subject: mira, panel: 'tools' });
  click('Child conversation · Tuck · Build');
  expect(select).toHaveBeenCalledWith('tuck');
  render({ sessions, selected: tuck, subject: tuck });
  click('Return to Mira · Design review');
  expect(select).toHaveBeenLastCalledWith('mira');
  dispose();
});
