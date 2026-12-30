import type { BrowserIdentityView } from '../_lib/browseModel';

/**
 * Deterministic identities for the browser stories. Times are pre-formatted so
 * a render never depends on the clock. Runtime code never imports this file.
 */
export const ACTIVE_IDENTITY: BrowserIdentityView = {
  id: 'shopping',
  name: 'shopping',
  state: 'active',
  window: 'headed',
  activity: 'Filling in the delivery address',
  lastUsed: 'now',
  tabs: [
    {
      id: 'tab-1',
      title: 'Checkout: delivery details',
      url: 'https://shop.example.com/checkout/delivery',
      current: true,
    },
    { id: 'tab-2', title: 'Order history', url: 'https://shop.example.com/account/orders', current: false },
    { id: 'tab-3', title: 'Parcel tracking', url: 'https://track.example.org/parcel/AU55120', current: false },
  ],
};

export const IDLE_IDENTITY: BrowserIdentityView = {
  id: 'research',
  name: 'research',
  state: 'idle',
  window: 'headless',
  lastUsed: '4 min ago',
  tabs: [{ id: 'tab-4', title: 'Release notes 0.6', url: 'https://docs.example.dev/release-notes', current: true }],
};

export const ASLEEP_IDENTITY: BrowserIdentityView = {
  id: 'work-mail',
  name: 'work-mail',
  state: 'asleep',
  window: 'headed',
  lastUsed: '22 min ago',
  tabs: [
    { id: 'tab-5', title: 'Inbox', url: 'https://mail.example.com/inbox', current: true },
    { id: 'tab-6', title: 'Calendar', url: 'https://calendar.example.com/week', current: false },
    { id: 'tab-7', title: 'Shared drive', url: 'https://drive.example.com/team', current: false },
  ],
};

export const CRASHED_IDENTITY: BrowserIdentityView = {
  id: 'banking',
  name: 'banking',
  state: 'crashed',
  window: 'headed',
  lastUsed: '1 min ago',
  tabs: [],
};
