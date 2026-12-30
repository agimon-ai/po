import type { ReactNode } from 'react';

import { ACTIVE_IDENTITY, ASLEEP_IDENTITY, CRASHED_IDENTITY, IDLE_IDENTITY } from './browser.fixture';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * shape, so no Storybook types are needed.
 */
import { BrowserLiveView } from './BrowserLiveView';

const meta = {
  title: 'Browser/BrowserLiveView',
  component: BrowserLiveView,
  tags: ['style-system', 'mockup', 'web'],
};

export default meta;

/** A drawn checkout page, so the story never depends on a network image. */
function MockCheckoutFrame() {
  return (
    <div className="absolute inset-0 mx-auto flex max-w-xl flex-col gap-3 bg-white p-4">
      <div className="h-3 w-24 rounded-xs bg-neutral-800" />
      <div className="h-2 w-40 rounded-xs bg-neutral-300" />
      <div className="mt-2 flex flex-col gap-2">
        <div className="h-6 w-full rounded-xs border border-neutral-300" />
        <div className="h-6 w-full rounded-xs border-2 border-blue-500" />
        <div className="h-6 w-2/3 rounded-xs border border-neutral-300" />
      </div>
      <div className="mt-auto h-7 w-28 self-end rounded-xs bg-neutral-800" />
    </div>
  );
}

const activeTab = ACTIVE_IDENTITY.tabs[0];
const idleTab = IDLE_IDENTITY.tabs[0];

/** A labelled frame of fixed size, so every state renders at the same scale. */
function Frame({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-2xs text-po-dim uppercase tracking-widest">{label}</span>
      <div className="flex h-96 w-3xl max-w-full flex-col rounded-md border border-po-border bg-po-deep">
        {children}
      </div>
    </div>
  );
}

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame label="temporary tab · po is working in this tab · view only">
        <BrowserLiveView identity={ACTIVE_IDENTITY} tab={activeTab} frame={<MockCheckoutFrame />} snapshot="idle" />
      </Frame>
      <Frame label="temporary tab · idle browser · before the first frame">
        <BrowserLiveView identity={IDLE_IDENTITY} tab={idleTab} snapshot="idle" />
      </Frame>
    </div>
  ),
};

/** Every state of the Snapshot to Author button. */
export const Snapshot = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame label="snapshot · taking">
        <BrowserLiveView identity={ACTIVE_IDENTITY} tab={activeTab} frame={<MockCheckoutFrame />} snapshot="taking" />
      </Frame>
      <Frame label="snapshot · failed">
        <BrowserLiveView
          identity={ACTIVE_IDENTITY}
          tab={activeTab}
          frame={<MockCheckoutFrame />}
          snapshot={{ error: 'Could not save the snapshot' }}
        />
      </Frame>
    </div>
  ),
};

/** The tab went away, or Po moved to another tab, while someone was watching. */
export const NotCurrent = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame label="closed while watching · last frame kept">
        <BrowserLiveView
          identity={ACTIVE_IDENTITY}
          tab={activeTab}
          frame={<MockCheckoutFrame />}
          snapshot="idle"
          closed
        />
      </Frame>
      <Frame label="frame stalled · po is on another tab">
        <BrowserLiveView
          identity={ACTIVE_IDENTITY}
          tab={ACTIVE_IDENTITY.tabs[1]}
          frame={<MockCheckoutFrame />}
          snapshot="idle"
          stale="Po is on another tab. This frame may be out of date."
        />
      </Frame>
    </div>
  ),
};

const noop = () => undefined;
const asleepTab = ASLEEP_IDENTITY.tabs[0] ?? activeTab;
const crashedTab = CRASHED_IDENTITY.tabs[0] ?? activeTab;

/** Po is not on the tab shown, but the browser is open: the frame stays live and nothing covers it. */
export const Watching = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame label="watching · po is on another tab">
        <BrowserLiveView
          identity={ACTIVE_IDENTITY}
          tab={ACTIVE_IDENTITY.tabs[1] ?? activeTab}
          frame={<MockCheckoutFrame />}
          snapshot="idle"
        />
      </Frame>
    </div>
  ),
};

/** The browser went to sleep while someone watched: the cause and the way back cover the last frame. */
export const ClosedAsleep = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame label="asleep · wake and watch">
        <BrowserLiveView
          identity={ASLEEP_IDENTITY}
          tab={asleepTab}
          frame={<MockCheckoutFrame />}
          snapshot="idle"
          closed
          notCurrent={{ cause: 'asleep' }}
          onWake={noop}
          onOpenBrowsers={noop}
        />
      </Frame>
    </div>
  ),
};

export const ClosedCrashed = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame label="closed unexpectedly · wake and watch">
        <BrowserLiveView
          identity={CRASHED_IDENTITY}
          tab={crashedTab}
          snapshot="idle"
          closed
          notCurrent={{ cause: 'crashed' }}
          onWake={noop}
          onOpenBrowsers={noop}
        />
      </Frame>
      <Frame label="tab closed · browser still open">
        <BrowserLiveView
          identity={ACTIVE_IDENTITY}
          tab={activeTab}
          frame={<MockCheckoutFrame />}
          snapshot="idle"
          closed
          notCurrent={{ cause: 'closed' }}
          onWake={noop}
          onOpenBrowsers={noop}
        />
      </Frame>
    </div>
  ),
};

export const Waking = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame label="waking up · busy">
        <BrowserLiveView
          identity={ASLEEP_IDENTITY}
          tab={asleepTab}
          frame={<MockCheckoutFrame />}
          closed
          notCurrent={{ cause: 'waking' }}
          onWake={noop}
          onOpenBrowsers={noop}
        />
      </Frame>
    </div>
  ),
};

export const WakeFailed = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame label="wake failed · try again">
        <BrowserLiveView
          identity={ASLEEP_IDENTITY}
          tab={asleepTab}
          frame={<MockCheckoutFrame />}
          closed
          notCurrent={{
            cause: 'wake-failed',
            error: 'This workspace has no screen, so the browser runs without a window.',
          }}
          onWake={noop}
          onOpenBrowsers={noop}
        />
      </Frame>
    </div>
  ),
};

/** A 390px phone: the header wraps so the badge and the snapshot button never clip. */
export const Phone390 = {
  render: () => (
    <div className="flex w-[390px] flex-col gap-6 bg-po-bg p-2">
      <Frame label="phone · working">
        <BrowserLiveView identity={ACTIVE_IDENTITY} tab={activeTab} frame={<MockCheckoutFrame />} snapshot="idle" />
      </Frame>
      <Frame label="phone · asleep">
        <BrowserLiveView
          identity={ASLEEP_IDENTITY}
          tab={asleepTab}
          frame={<MockCheckoutFrame />}
          snapshot="idle"
          closed
          notCurrent={{ cause: 'asleep' }}
          onWake={noop}
          onOpenBrowsers={noop}
        />
      </Frame>
    </div>
  ),
};

/** The person took control: Jade pill, Back / Forward / Reload in the address bar, the frame takes clicks and keys. */
export const Interactive = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame label="view only · take control offered">
        <BrowserLiveView
          identity={ACTIVE_IDENTITY}
          tab={activeTab}
          frame={<MockCheckoutFrame />}
          snapshot="idle"
          onToggleControl={noop}
          onAction={noop}
        />
      </Frame>
      <Frame label="in control">
        <BrowserLiveView
          identity={ACTIVE_IDENTITY}
          tab={activeTab}
          frame={<MockCheckoutFrame />}
          snapshot="idle"
          control
          onToggleControl={noop}
          onAction={noop}
        />
      </Frame>
    </div>
  ),
};

/** A 390px phone in control; on a touch screen a field below the frame types into the page. */
export const InteractivePhone390 = {
  render: () => (
    <div className="flex w-[390px] flex-col gap-6 bg-po-bg p-2">
      <Frame label="phone · in control">
        <BrowserLiveView
          identity={ACTIVE_IDENTITY}
          tab={activeTab}
          frame={<MockCheckoutFrame />}
          snapshot="idle"
          control
          onToggleControl={noop}
          onAction={noop}
        />
      </Frame>
    </div>
  ),
};

/** A page in the person's own browser refused input: control ends and the footer says why, in neutral ink. */
export const ViewOnlyExtension = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame label="extension page · stays view only">
        <BrowserLiveView
          identity={ACTIVE_IDENTITY}
          tab={activeTab}
          frame={<MockCheckoutFrame />}
          snapshot="idle"
          onToggleControl={noop}
          onAction={noop}
          controlNotice="This page runs in your own browser, so it stays view only."
        />
      </Frame>
    </div>
  ),
};

/** A password or code is on screen: input pauses until the page moves on. */
export const SensitiveLocked = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame label="sensitive field · control paused">
        <BrowserLiveView
          identity={ACTIVE_IDENTITY}
          tab={activeTab}
          frame={<MockCheckoutFrame />}
          snapshot="idle"
          onToggleControl={noop}
          onAction={noop}
          controlNotice="Control paused because a password or code is on screen. It stays view only until the page moves on."
        />
      </Frame>
    </div>
  ),
};
