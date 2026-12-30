// @vitest-environment jsdom
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { bounds, type Panel } from '../../src/extensions/(frontend)/template/_views/Journey.fixture';
import {
  JourneyGlobal,
  JourneyAttentionProvider,
  useJourneyAttention,
} from '../../src/extensions/(frontend)/template/_views/JourneyGlobal.fixture';
import { cast } from '../../src/extensions/(frontend)/template/_views/JourneyNavigation.fixture';

function Counts() {
  const { items } = useJourneyAttention();
  return <output>{items.filter((item) => item.host === 'Office Mac' && item.session === 'tuck').length}</output>;
}
function Harness() {
  const [selected, select] = useState('mira');
  const [stack, setStack] = useState<Panel[]>(['home']);
  const [preferences, preview] = useState({ day: false, dark: true, opacity: 0.85, reduced: false, paused: false });
  const noop = () => {};
  return (
    <JourneyAttentionProvider>
      <Counts />
      <span data-selection={selected} data-panel={stack.at(-1)} />
      <JourneyGlobal
        ancestors={stack.slice(0, -1)}
        {...bounds(390, 844)}
        sessions={cast(5)}
        panel={stack.at(-1) ?? null}
        open={(panel) => setStack([...stack, panel])}
        back={() => setStack(stack.slice(0, -1))}
        preferences={preferences}
        preview={preview}
        graphicsLost={false}
        retryGraphics={noop}
        subject={null}
        selected={null}
        draft=""
        recipient=""
        opening={false}
        setRunning={noop}
        setDraft={noop}
        select={select}
        create={noop}
      />
    </JourneyAttentionProvider>
  );
}
const container = document.createElement('div');
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(<Harness />));
});
afterEach(() => {
  root.unmount();
  container.remove();
});
function top() {
  return [...container.querySelectorAll('dialog[open]')].at(-1)!;
}
function button(label: string) {
  const match = [...top().querySelectorAll('button')].find((node) => node.textContent?.includes(label));
  expect(match, label).toBeDefined();
  return match!;
}
function click(label: string) {
  flushSync(() => button(label).click());
}
function escape() {
  flushSync(() => expect(top().dispatchEvent(new Event('cancel', { cancelable: true }))).toBe(false));
}
it('returns through the event and global calendar without replacing Home', () => {
  const home = top();
  home.scrollTop = 104;
  click('Calendar');
  click('Camp review');
  expect(top().textContent).toContain('14:30');
  escape();
  expect(top().getAttribute('aria-label')).toBe('Calendar');
  escape();
  expect(top()).toBe(home);
  expect(home.scrollTop).toBe(104);
});
it('restores the preference preview on Escape and keeps applied changes through Metrics', () => {
  click('Office Mac · Settings');
  const settings = top();
  click('Preferences');
  const toggle = () => flushSync(() => top().querySelectorAll('input')[1]!.click());
  toggle();
  expect(settings.getAttribute('data-theme')).toBe('light');
  escape();
  expect(settings.getAttribute('data-theme')).toBe('dark');
  click('Preferences');
  toggle();
  click('Apply');
  click('Metrics');
  expect(top().textContent).toContain('Running');
  click('Back');
  expect(top()).toBe(settings);
  expect(settings.getAttribute('data-theme')).toBe('light');
});
it('requires inspection, closes without deciding and isolates questions and repeated IDs', () => {
  click('2 approvals');
  click('save the camp preview');
  expect(button('Allow').disabled).toBe(true);
  click('Inspect preview');
  expect(button('Allow').disabled).toBe(true);
  flushSync(() => top().querySelector('img')!.dispatchEvent(new Event('load')));
  expect(button('Allow').disabled).toBe(false);
  click('Close');
  click('save the camp preview');
  click('Inspect preview');
  expect(button('Allow').disabled).toBe(true);
  flushSync(() => top().querySelector('img')!.dispatchEvent(new Event('load')));
  click('Allow');
  expect(top().textContent).toContain('Approved');
  click('Which lighting');
  expect(top().querySelector('textarea')).not.toBeNull();
  expect(top().textContent).not.toContain('Reject');
  escape();
  escape();
  expect(button('Office Mac').textContent).toContain('1 approval');
  expect(button('Travel Mac').textContent).toContain('1 approval');
});
function choose(value: string) {
  const select = [...top().querySelectorAll('select')].find((node) =>
    [...node.options].some((option) => option.value === value),
  )!;
  flushSync(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
it('guards dirty switches and restores inheritance on undo', () => {
  click('Settings');
  choose('Elegant');
  choose('Office Mac');
  click('Cancel');
  choose('Office Mac');
  click('Save & switch');
  expect(top().textContent).toContain('Launch checked: Elegant');
  click('Undo');
  choose('Outback');
  expect(top().textContent).toContain('Saved: Inherit');
});
it('blocks actions when preview loading fails or access changes and updates counts after remote resolution', () => {
  click('2 approvals');
  click('save the camp preview');
  click('Inspect preview');
  flushSync(() => top().querySelector('img')!.dispatchEvent(new Event('error')));
  expect(button('Allow').disabled).toBe(true);
  choose('Revoked access');
  expect(top().textContent).not.toContain('previews/camp.png');
  choose('Resolved elsewhere');
  expect(top().textContent).toContain('Resolved elsewhere');
  escape();
  expect(button('Office Mac').textContent).toContain('1 approval');
});
function writeFeedback(value: string) {
  const field = top().querySelector('textarea')!;
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
it('requires rejection feedback and answers the scoped question independently', () => {
  click('2 approvals');
  click('Design review');
  click('Reject');
  expect(button('Confirm rejection').disabled).toBe(true);
  writeFeedback('Keep the notes private');
  click('Confirm rejection');
  expect(top().textContent).toContain('Rejected: Keep the notes private');
  click('Which lighting');
  writeFeedback('Dusk');
  click('Send answer');
  expect(top().textContent).toContain('Build: Answered: Dusk');
  expect(top().textContent).toContain('save the camp preview');
});
it.each([
  'Loading',
  'Connecting',
  'Missing',
  'Empty',
  'Identity unresolved',
  'Revoked',
  'Denied',
  'Unreachable',
  'Offline',
  'Partial',
])('hides requests when %s and restores current counts on recovery', (state) => {
  choose(state);
  expect(top().textContent).not.toContain('2 approvals');
  click(state === 'Offline' ? 'Reconnect' : 'Retry');
  expect(button('Office Mac').textContent).toContain('2 approvals');
});
it('does not save a graphics layout on cancellation, timeout, conflict or offline', () => {
  click('Settings');
  const layout = top().querySelectorAll('select')[1]!;
  flushSync(() => {
    layout.value = 'Outback';
    layout.dispatchEvent(new Event('change', { bubbles: true }));
  });
  choose('Checking');
  click('Cancel check');
  expect(button('Set as default').disabled).toBe(true);
  for (const state of ['Timeout', 'Conflict', 'Offline', 'Unavailable']) {
    choose(state);
    expect(button('Set as default').disabled).toBe(true);
    expect(top().textContent).toContain('Saved: Inherit');
  }
  click('Retry');
  expect(button('Set as default').disabled).toBe(false);
});
it('keeps Home mounted under Sessions and targets the running Build session from Today', () => {
  const home = top();
  home.scrollTop = 72;
  click('Sessions');
  expect(container.querySelector('[data-panel]')?.getAttribute('data-panel')).toBe('sessions');
  expect(top()).toBe(home);
  expect(home.scrollTop).toBe(72);
  flushSync(() => root.render(<Harness key="today" />));
  click('Tuck · Build · Running');
  expect(container.querySelector('[data-selection]')?.getAttribute('data-selection')).toBe('tuck');
});
it.each(['Reconnect', 'Reload', 'Restart', 'Switch window', 'Switch device'])(
  'refreshes exact host counts on %s without replay',
  (reason) => {
    const count = () => container.querySelector('output')?.textContent;
    expect(count()).toBe('2');
    if (reason === 'Reconnect') {
      choose('Offline');
      expect(count()).toBe('0');
      expect(top().textContent).toContain('stale');
    }
    choose('Build resolved elsewhere');
    click(reason);
    expect(top().textContent).toContain('No actions replayed');
    expect(count()).toBe('1');
    expect(button('Travel Mac').textContent).toContain('1 approval');
    click('Office Mac');
    expect(top().textContent).not.toContain('save the camp preview');
    click('Check missing request');
    expect(top().getAttribute('aria-label')).toBe('Requests');
    click('Which lighting');
    expect(top().getAttribute('aria-label')).toBe('Answer Build');
    writeFeedback('Dusk');
    choose('Offline');
    expect(button('Send answer').disabled).toBe(true);
    click('Reconnect');
    expect(top().querySelector('textarea')?.value).toBe('Dusk');
    expect(count()).toBe('1');
    click('Send answer');
    expect(count()).toBe('0');
  },
);
it.each(['Changed evidence', 'Missing evidence', 'Stale revision', 'Offline'])(
  'invalidates inspection after %s',
  (condition) => {
    click('2 approvals');
    click('save the camp preview');
    click('Inspect preview');
    const img = top().querySelector('img')!;
    expect(img.dataset.preview).toBe('camp-dusk-v3');
    flushSync(() => img.dispatchEvent(new Event('load')));
    expect(button('Allow').disabled).toBe(false);
    choose(condition);
    expect(button('Reject').disabled).toBe(true);
    click(condition === 'Offline' ? 'Reconnect' : 'Refresh request');
    expect(button('Allow').disabled).toBe(true);
  },
);
it('isolates access, pending approvals and preferences across mounted owners', () => {
  click('Settings');
  click('Preferences');
  flushSync(() => top().querySelectorAll('input')[1]!.click());
  click('Apply');
  click('Back');
  expect(top().getAttribute('data-theme')).toBe('light');
  click('2 approvals');
  click('Design review');
  click('Allow');
  click('Back');
  expect(button('Office Mac').textContent).toContain('1 approval');
  choose('Identity unresolved');
  expect(top().textContent).not.toContain('Office Mac');
  expect(top().textContent).not.toContain('Profiles');
  flushSync(() => root.render(<Harness key="new-owner" />));
  expect(top().getAttribute('data-theme')).toBe('dark');
  expect(button('Office Mac').textContent).toContain('2 approvals');
});
