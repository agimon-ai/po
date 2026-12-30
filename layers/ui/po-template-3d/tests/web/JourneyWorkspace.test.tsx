// @vitest-environment jsdom
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { bounds, type Journey } from '../../src/extensions/(frontend)/template/_views/Journey.fixture';
import { JourneyAttentionProvider } from '../../src/extensions/(frontend)/template/_views/JourneyGlobal.fixture';
import { cast } from '../../src/extensions/(frontend)/template/_views/JourneyNavigation.fixture';
import { JourneyWorkspace } from '../../src/extensions/(frontend)/template/_views/JourneyWorkspace.fixture';

const sessions = cast(100);
const back = vi.fn(),
  open = vi.fn(),
  select = vi.fn(),
  create = vi.fn();
const container = document.createElement('div');
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.clearAllMocks();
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
});
afterEach(() => {
  vi.useRealTimers();
  root.unmount();
  container.remove();
});
function render(panel: Journey['panel'], subject: Journey['subject'] = null, rows = sessions) {
  const noop = () => {};
  flushSync(() =>
    root.render(
      <JourneyAttentionProvider>
        <JourneyWorkspace
          {...bounds(390, 844)}
          {...{
            sessions: rows,
            back,
            open,
            select,
            create,
            panel,
            subject,
            selected: null,
            draft: '',
            recipient: '',
            opening: false,
            graphicsLost: false,
            preferences: { day: false, reduced: false, dark: true, opacity: 1, paused: false },
            preview: noop,
            retryGraphics: noop,
            setDraft: noop,
            setRunning: noop,
          }}
        />
      </JourneyAttentionProvider>,
    ),
  );
}
function click(name: string) {
  const button = [...container.querySelectorAll('button')].find(
    (item) => (item.getAttribute('aria-label') ?? item.textContent) === name,
  );
  expect(button).toBeDefined();
  flushSync(() => button!.click());
}
it('keeps running filter and scroll behind a scoped queue and cancels one layer', () => {
  render('sessions');
  expect(container.textContent).toContain('visitor-100');
  click('Running');
  expect(container.textContent).not.toContain('visitor-100');
  const list = container.querySelector('dialog')!;
  list.scrollTop = 42;
  click('Queue for Build');
  expect(open).toHaveBeenCalledWith('queue', 'tuck');
  render('queue', sessions[2]);
  const queue = container.querySelectorAll('dialog[open]')[1]!;
  expect(queue.textContent).toContain('previews/camp.png');
  expect(queue.textContent).not.toContain('Design review');
  expect(queue.dispatchEvent(new Event('cancel', { cancelable: true }))).toBe(false);
  expect(back).toHaveBeenCalledTimes(1);
  render('sessions');
  expect(container.querySelector('dialog')?.scrollTop).toBe(42);
  expect(container.textContent).not.toContain('visitor-100');
  expect(select).not.toHaveBeenCalled();
});
it('scopes monitor counts, keeps a pin, and travels once', () => {
  render('monitor');
  expect(container.textContent).toContain('2 approvals');
  click('Pin');
  click('Queue for Design review');
  render('queue', sessions[1]);
  click('Open session');
  expect(select).toHaveBeenCalledExactlyOnceWith('mira');
  render('monitor');
  expect(container.textContent).toContain('Unpin');
  render('activity');
  expect(container.childElementCount).toBe(0);
});
it('binds profile and prevents duplicate creation', () => {
  render('create');
  click('Mira');
  click('Create session');
  click('Create session');
  expect(create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ assistant: 'Mira', profile: 'mira', title: 'New session' }),
  );
});
function choose(value: string, selector = 'select') {
  const select = container.querySelector<HTMLSelectElement>(selector)!;
  select.value = value;
  flushSync(() => {
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
it('clears profile on workspace change and retries without falling back', () => {
  vi.useFakeTimers();
  render('create');
  click('Mira');
  choose('Archive');
  expect(container.textContent).toContain('Office Mac · Archive · Checking');
  flushSync(() => {
    vi.advanceTimersByTime(400);
  });
  expect(container.textContent).toContain('Read-only');
  click('Create session');
  expect(create).not.toHaveBeenCalled();
  click('Retry');
  expect(container.textContent).toContain('Archive · Checking');
  choose('Outback');
  click('Create session');
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ profile: 'po' }));
});
it('filters General and Recent, and opens a question separately', () => {
  render('sessions');
  choose('General');
  expect(container.textContent).toContain('No matching sessions');
  choose('Outback');
  click('Recent');
  expect(container.textContent).not.toContain('Build · tuck');
  click('All');
  click('Question');
  expect(container.textContent).toContain('Which lighting');
  click('Day');
  expect(container.textContent).toContain('Build lighting: Day');
  expect(open).not.toHaveBeenCalled();
});
it('searches overflow by ID and shows empty results', () => {
  render('sessions');
  const input = container.querySelector('input')!;
  function search(value: string) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    flushSync(() => {
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  search('missing');
  expect(container.textContent).toContain('No matching sessions');
  search('VISITOR-100');
  expect(container.textContent).toContain('Research');
  expect(container.textContent).not.toContain('Build');
});

it('restores focus to the exact queue and creation callers', () => {
  render('sessions');
  const caller = container.querySelector('[aria-label="Queue for Build"]');
  click('Queue for Build');
  render('queue', sessions[2]);
  container.querySelectorAll('dialog')[1]!.querySelector('button')!.focus();
  render('sessions');
  expect(document.activeElement).toBe(caller);
  click('New session');
  const start = document.activeElement;
  render('create');
  container.querySelector('input#journey-name')!.closest('dialog')!.querySelector('button')!.focus();
  render('sessions');
  expect(document.activeElement).toBe(start);
});
function disconnect(value: string) {
  render('create');
  click('Mira');
  choose(value, '[aria-label="Creation connection"]');
  click('Create session');
  expect(create).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain('Retry');
}
it('reconciles a lost reply across cancellation before permitting one retry', () => {
  disconnect('missing');
  click('Back');
  render(null);
  render('create');
  click('Check session');
  expect(create).not.toHaveBeenCalled();
  click('Retry');
  expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'new-101', assistant: 'Mira' }));
});
it('opens a reconciled result without repeating the request', () => {
  disconnect('accepted');
  render('create', null, [{ ...sessions[1]!, title: 'New session', id: 'new-101' }, ...sessions]);
  click('Check session');
  expect(select).toHaveBeenCalledExactlyOnceWith('new-101');
  expect(create).not.toHaveBeenCalled();
});
it('reports the accepted result once when the host response precedes roster refresh', () => {
  disconnect('accepted');
  click('Check session');
  expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'new-101', profile: 'mira' }));
  expect(container.textContent).not.toContain('Retry');
});
it('clears rows during Archive access checks, denial and retry', () => {
  vi.useFakeTimers();
  render('sessions');
  choose('Archive');
  expect(container.textContent).not.toContain('Design review');
  flushSync(() => {
    vi.advanceTimersByTime(400);
  });
  expect(container.textContent).toContain('Office Mac · Archive · You do not have access');
  click('Retry');
  expect(container.textContent).toContain('Office Mac · Archive · Checking');
  choose('Outback');
  expect(container.textContent).toContain('Design review');
});
it('shows General separately from the Outback monitor', () => {
  const rows = [...sessions, { ...sessions[0]!, id: 'guest', profile: '', title: 'Guest notes' }];
  render('sessions', null, rows);
  choose('General');
  expect(container.textContent).toContain('Guest notes');
  expect(container.textContent).not.toContain('Design review');
  render('monitor', null, rows);
  expect(container.textContent).not.toContain('Guest notes');
});
it('resolves only the reviewed approval and refreshes the monitor behind the queue', () => {
  render('monitor');
  click('Queue for Design review');
  render('queue', sessions[1]);
  click('Review');
  click('Allow');
  expect(container.textContent).toContain('No pending approvals');
  render('monitor');
  expect(container.querySelector('[aria-label="Queue for Design review"]')).toBeNull();
  expect(container.querySelector('[aria-label="Queue for Build"]')).toBeTruthy();
  expect(container.textContent).toContain('1 question');
});
