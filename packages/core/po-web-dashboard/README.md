# Po dashboard library

Shared browser state and actions for complete Po template applications. The client starts the runtime once; changing templates never owns or resets that runtime.

- `@agimon-ai/po-web-dashboard`: headless browser state, actions, and subscriptions.
- `@agimon-ai/po-web-dashboard/core`: DOM-free dashboard state, stores, and helpers for non-browser hosts such as `po-native`.
- `@agimon-ai/po-web-dashboard/views`: optional dashboard views. Templates choose which to reuse or replace.
- `@agimon-ai/po-web-dashboard/types`: browser/server contracts used by those capabilities.
- `@agimon-ai/po-web-dashboard/testing`: story fixtures (`Story.fixture`, `Template.fixture`, `seedSettingsStory`, `seedConversationStory`) and `resetDashboardState`.
- `@agimon-ai/po-web-dashboard/styles.css`: utility scanning for the optional views.

Dashboard roots belong in `layers/ui/`. This package does not select a template, start a session, mount a router or render an application root.

## Session sidebar status

In the Elegant sidebar, a green dot means the session is running. An amber dot and **background** mean the session is idle but waiting for jobs that can wake it. The clock starts when the host first observed the oldest remaining job. Hover over the row for the count and names, also available to screen readers. Unwatched services such as dev servers do not count.

## Org library

Org library treats a signed-out Desktop as a sign-in state, without organization details or release actions. An unreachable library remains a separate error state; cached releases never authorize changes while offline.

## Session pinning

Personal, account-scoped, device-local pinning covers top-level regular and Coordinator sessions. It is separate from coordinator-first base workspace ordering.

## Verify

Run `pnpm test` from this package. Expect the contributed settings tests to confirm translated
metadata without changing routes or remote host names.
