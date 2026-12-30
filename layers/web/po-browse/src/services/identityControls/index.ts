/**
 * Sleep, wake and window switching for one session's profile browsers. Every launch goes through
 * the session's profile binding, exactly as an agent's `browser.launch` does, and a browser that
 * also holds another session's tabs is never closed.
 */
import { Cause, Effect } from 'effect';

import { MANAGED_BROWSER_NAME } from '../../constants/browse';
import { containedLaunchInput, runProvider } from '../browseRuntime';
import type { BrowseHost } from '../browseRuntime/type';
import type { ProfileBrowser } from '../profileBrowserAdapter/type';
import type { IdentityControls } from './type';

export type { IdentityControls } from './type';

export const SHARED_BROWSER_MESSAGE = "This browser also has another session's tabs, so Po leaves it open.";
export const NO_SCREEN_MESSAGE = 'This workspace has no screen, so the browser runs without a window.';

export function createIdentityControls(
  host: BrowseHost,
  profile: ProfileBrowser,
  owner: string,
  retired?: AbortSignal,
): IdentityControls {
  const active = (signal: AbortSignal) => {
    retired?.throwIfAborted();
    const selection = profile.selection?.()?.signal;
    return AbortSignal.any([signal, ...(retired ? [retired] : []), ...(selection ? [selection] : [])]);
  };
  const { browserService, pageRegistry } = host.runtime;

  /** Closes the profile's browser and answers the URLs of this session's tabs in it. */
  const putToSleep = Effect.fnUntraced(function* (profileName: string, signal: AbortSignal, switching = false) {
    if (MANAGED_BROWSER_NAME.test(profileName.trim()))
      throw new Error('Managed browsers require an explicit resource.');
    const browser = browserService.getBrowserByProfile(profileName);
    if (!browser) return [];
    const pages = pageRegistry.findByBrowser(browser.id);
    const shared = pages.some((page) => page.ownerId !== undefined && page.ownerId !== owner);
    if ((switching && shared) || !pages.some((page) => page.ownerId === owner)) {
      throw new Error(SHARED_BROWSER_MESSAGE);
    }
    const urls = pages
      .filter((page) => page.ownerId === owner)
      .map((page) => page.url)
      .filter((url) => /^https?:\/\//.test(url));
    if (!shared)
      yield* Effect.tryPromise({
        try: () => host.call(owner, 'browser_save_profile_state', { profileName, browserId: browser.id }, signal),
        catch: (cause) => new Cause.UnknownError(cause),
      });
    yield* Effect.tryPromise({
      try: () => host.call(owner, 'browser_close', { browserId: browser.id }, signal),
      catch: (cause) => new Cause.UnknownError(cause),
    });
    return urls;
  });

  return {
    async sleep(profileName, signal) {
      signal = active(signal);
      return runProvider(Effect.asVoid(putToSleep(profileName, signal)), signal);
    },
    async relaunch(profileName, headless, urls, signal) {
      signal = active(signal);
      return runProvider(
        Effect.gen(function* () {
          if (host.contained && !headless) throw new Error(NO_SCREEN_MESSAGE);
          const held = yield* putToSleep(profileName, signal, true);
          const [first, ...rest] = held.length > 0 ? held : urls;
          let input: Record<string, unknown> = {
            profileName,
            headless,
            ...(first === undefined ? {} : { url: first }),
          };
          if (host.contained) input = containedLaunchInput(input);
          input = yield* Effect.tryPromise({
            try: () => profile.launchInput(input, signal),
            catch: (cause) => new Cause.UnknownError(cause),
          });
          const policy = profile.policy(signal);
          const launched = yield* Effect.tryPromise({
            try: () => host.call(owner, 'browser_launch', input, signal, policy),
            catch: (cause) => new Cause.UnknownError(cause),
          });
          signal.throwIfAborted();
          profile.opened();
          const { browserId } = JSON.parse(launched.text) as { browserId: string };
          for (const url of rest) {
            yield* Effect.tryPromise({
              try: () => host.call(owner, 'browser_new_page', { browserId, url, setAsCurrent: false }, signal, policy),
              catch: (cause) => new Cause.UnknownError(cause),
            });
          }
        }),
        signal,
      );
    },
  };
}
