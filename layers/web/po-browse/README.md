# @agimon-ai/po-browse

Browser identities for Po sessions, backed by the in-process browser runtime.

Requires Node.js 24 or newer and a Po server host.

## Private and shared browsers in one session

Keep the existing private `integration.browser` (including its proxy and required fingerprint) unchanged. For a dedicated signed-in Chrome for Testing profile, add a host grant in the personal `~/.po/profiles.yaml` and opt in from each existing personal profile's `integration`. Merge these keys, do not replace existing entries or credentials:

```yaml
profiles:
  browserResources:
    search-console: { mode: extension, profiles: [alice, bob] }
  entries:
    alice:
      integration:
        browserResources: [search-console]
```

**The grant shares the entire signed-in account and storage, not just the URL.** Repository profiles cannot issue or inherit grants. Use a dedicated account. Refresh profile selection after a grant change. Revocation invalidates access without deleting saved data. Managed profiles use reserved `po-shared-` names and are not available to raw profile management or live controls.

```ts
const social = await browser.launch({ url: 'https://www.linkedin.com/' });
const search = await browser.launch({ resource: 'search-console', url: 'https://search.google.com/search-console/' });
console.log(await browser.snapshot({ pageId: search.pageId }));
```

The host needs Chrome for Testing and the Po extension. If unavailable, the shared launch fails rather than switching engines. Each session controls its own tabs. Pass a page ID when both browsers are open. Close only the pages you opened.

## Install

Check the seeded `browser` layer first: `po init` defines it and selects it in `copilot`. For another preset, append `browser` to its existing layers and run `po sync`. Hosted Cloud uses a remote browser supplied by the host when available, not the local in-process browser.

## Use

Open the **Browsers** tab or the Browser section in Activity to see the browsers this session uses, watch a tab live, take a snapshot, or put a browser to sleep. Browser settings and saved profiles live under Settings, Browser.

Agents operate browsers through the `browser` namespace in code mode; read the [browser guide](src/prompts/codemode-how-to-browse/SKILL.md). In Help mode, load [help-how-to-browse-profiles](src/prompts/help-how-to-browse-profiles/SKILL.md) to review and clean up saved browser profiles with the person.

## Browser updates and cleanup

On the host, new CloakBrowser launches share one update check while it is running. The installed wrapper tracks the latest stable binary by default and verifies downloads. Its own release channel, update interval, version pin and `CLOAKBROWSER_AUTO_UPDATE=false` settings still apply. A local binary override or the read-only container image stays fixed. Updates do not restart open browsers or install npm packages at runtime.

Operations hold a lease until their underlying work settles. After 15 minutes idle, Po closes tabs through their owner and waits for confirmation before forgetting extension tabs. The owning assistant gets an informational message when a tab disappears or is reclaimed, without starting another turn. A shared browser can stay open for other sessions.

## Runtime, clients, and exports

- `poServer` provides the session-scoped `po/browse` service contract (a narrow facade for navigate, snapshot, click, fill, screenshot, and download).
- `poWeb` and `poNative` contribute the Activity browser section, `browse_activity` channel, and help guides (`poWeb` also contributes a browser artifacts source).
- `./contract` exports the `po/browse` and browse manager service contracts and types; `./edge` exports `edgeBrowsePlugin`, `createEdgeBrowserNamespace`, and remote browser status contracts for edge hosts.

## Page ownership

A session owns its tabs and holds one attachment per compatible browser. `browser.closePage({ pageId })` releases that attachment when the last owned tab closes, including a tab closed outside code mode. `browser.close({ browserId })` releases all this session’s tabs in one browser. `browser.close()` and `browser.closeOwnedPages()` release all its browsers. Profile invalidation and session teardown drain outstanding work and release the same attachments. Ending one execution does not end the session. A grant alone holds nothing.

Other sessions keep their tabs. Po waits for extension acknowledgements, saves profile state and closes its browser after the last user leaves. It detaches from external browsers without terminating them. Failed releases remain retryable. The session root waits up to ten seconds and reports unfinished cleanup, which continues in the host. This does not promise cleanup after a process crash.

Restricted integrations use separate canonical storage. Each bound view holds a lease even with no tabs. Compatible views share one backing until the last disposal. At session mount, capture `generation = manager.mountSession(sessionId)` once. The host requires that token for `createBoundBrowser(sessionId, options, generation)` and `releaseSession(sessionId, generation)`. Do not look up a new token from a retired caller.

## Development

```bash
pnpm exec nx run-many -t lint typecheck build test -p @agimon-ai/po-browse
```

Maintained by [Agimon](https://agimon.ai/about).

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
