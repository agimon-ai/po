---
name: help-how-to-browse-profiles
description: Review and clean up saved browser profiles with the person. Use when they ask why there are so many profiles, which ones are unused, or to delete stale ones.
---

# Clean up browser profiles

A browser profile keeps its own sign-ins, cookies and fingerprint on disk. Deleting one signs the person out of every site it held, and nothing brings it back. Clean up with the person, never on your own.

## Why profiles pile up

Profiles accumulate when agents create one-off profiles per ticket or run (`publication-qa-axx1-52`, `...-mobile`, `...-v2`) instead of reusing existing ones. `browser.launch({ profileName })` refuses unknown names; only `browser.createProfile` creates a new profile.

## Workflow

```ts
// exec({ code }): list, newest use first
const { profiles } = JSON.parse(await browser.listProfiles()) as Browser.ListProfilesResult;
return profiles
  .map((p) => ({ name: p.name, lastUsedAt: p.lastUsedAt, updatedAt: p.updatedAt }))
  .sort((a, b) => (b.lastUsedAt ?? b.updatedAt).localeCompare(a.lastUsedAt ?? a.updatedAt));
```

1. List the profiles and group the likely candidates:
   - per-task names: a ticket id, date, `-v2`, `-temp`, `-fresh`, `-repair`, or near-copies of another profile;
   - not launched for a long time: `lastUsedAt` old, or `null` with an old `updatedAt`.
2. Show the person the candidates as a list, with the reason for each. `lastUsedAt: null` only means no launch since Po began recording it, not that it was never used: say so.
3. Ask which to delete with `feedback.ask` in code mode (or `ask_user_question` without code mode). Never delete a profile the person did not name or confirm, even an obvious duplicate.
4. Delete the confirmed ones one by one and report each result:

```ts
// exec({ code }): only names the person confirmed
const results = [];
for (const name of confirmed) {
  try {
    results.push({ name, ...JSON.parse(await browser.deleteProfile({ name })) });
  } catch (error) {
    results.push({ name, error: String(error) });
  }
}
return results;
```

## Refusals and mistakes to avoid

- A profile open in a browser is refused ("Cannot delete an active browser profile"). Sessions can share one profile browser, so closing this session's tabs does not prove the browser is inactive. Close or release every session using it first, or leave the profile and say so. The last session leaving closes its browser while preserving login state.
- There is no Po profile file lease. Old `.browse-runtime.lock` files are inert, not proof of activity or a reason to delete a profile. Leave them alone; never remove Chrome's native singleton locks to force access.
- A profile a session profile binds (in `profiles.yaml`, `integration.browser.profileName`) is recreated on that session's next launch. Tell the person to change the binding if they want it gone for good.
- Do not create replacement profiles during cleanup.
- The person can also delete profiles one at a time in Settings, Browser profiles.
