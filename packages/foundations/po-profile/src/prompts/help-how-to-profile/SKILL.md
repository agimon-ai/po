---
name: help-how-to-profile
description: Configure Po profile discovery, personas, instructions file, starting model, thinking, preset and domains, environment defaults, and precedence in profiles.yaml or profile.yaml. Use when creating or changing personal or repository profiles. Do not use for config.yaml runtime settings, presets.yaml, or domains.yaml.
---

# Author Po profiles

Configure a profile as one persona plus optional environment defaults and session settings. To set a profile's instructions file, model, thinking level, preset or domains, see [shared settings](references/profiles-contract.md#shared-settings-instructions-preset-domains-model-objectives-and-wake).

For shared Chrome, use the [personal browser grants](references/profiles-contract.md#shared-browser-grants) example. Confirm account-level access before adding a grant.

## Workflow

1. Read both `~/.po/profiles.yaml` and the repository's `.po/profiles.yaml` when they exist.
2. Use `profiles.roots` for one-level persona discovery. A discovered directory may add `env`, `integration`, and scoped vault `secrets` through a strict `profile.yaml` sidecar. Use `profiles.entries` when a profile needs an explicit persona path.
3. Resolve relative roots and persona paths against the file that declares them. Keep an explicit persona inside that file's `agents/` directory or one of its configured roots.
4. Put instructions in `profile.md`, `SOUL.md`, or `AGENTS.md`. Po concatenates non-empty files in that order. Set `instructions: guides/review.md` to read that file inside the persona folder instead of `AGENTS.md`; a missing file is an error. A whole line such as `@playbook:roles/reviewer` pulls in a shared playbook. For rules every assistant in the repository shares, write `ASSISTANTS.md` at the repository root instead of repeating them per profile: trusted assistant and coordinator sessions read it in place of the repository's `AGENTS.md`, and fall back to `AGENTS.md` without it.
5. Keep every `env` value a nonsecret string. An already exported value wins for process defaults; input templates read only the profile's declared mapping. Never put secret references in `env`, including Liquid syntax. Give each integration secret the narrowest `purposes` (`browser`, `proxy`, `env`, or `input`).
6. Preserve the precedence rules. Explicit entries override discoveries, including sidecar-synced ones, and repository entries override personal entries at the same precedence level.
7. Verify the selection with `po --profile <name> --explain`, then smoke-test `/profile` when changing live switching behavior.
8. For profiles a plugin contributes, read the contract's section on plugin sources before relying on a name or default: a name no file declares waits for the plugin for at most ten seconds, then the session starts with no profile and one warning.
9. To advertise a trusted assistant profile's specialist capabilities in Brain (@skill:codemode-how-to-brain), declare `peerCapabilities` with up to 16 exact `{ kind: 'skill' | 'tool', source, name }` tuples matching `inspectCapabilities`. `peerCapabilities` grants discovery visibility only, never messaging or delivery authority. Profile `contact` is display text only, not a routable session ID.

For a person-created assistant, see [assistant objectives](references/profiles-contract.md#assistant-objectives). Use @skill:codemode-how-to-profile-admin to propose revision-bound changes, never to authorize execution.

## Input templates

Pass `{{ env.LOGIN_EMAIL }}` or `{{ secrets.PASSWORD }}` directly as input text to an integrated surface, not through a secret-reading tool. `secret` is a synonym for `secrets`; legacy `${env.NAME}` and `${secrets.NAME}` remain supported. Values resolve host-side, once, just before input. Only interpolation is supported: no tags, filters, bracket access, expressions, or recursive templates. Missing names and malformed templates fail rather than being typed literally.

For a vault-backed alias, add profile-level `secrets.PASSWORD` with `vault: { namespace: logins, key: example, field: password }`. Omit `field` only when the stored value itself is a string. Never put the actual credential into YAML. Browser delivery needs `purposes: [browser]` and exact `allowedOrigins`. Native delivery needs `purposes: [input]` and exact app identifiers in `allowedTargets`, for example `{ ios: [com.example.app], computer: [com.example.desktop] }`. Combine purposes only when both are needed. Provider-backed integration aliases may use the same input purpose and target allowlist. Do not reuse an alias in both mappings.

A person without YAML saves a secret from the composer's '+' menu (Secret). It lands in the vault as `secrets/<NAME>` holding `{ value, purposes, allowedOrigins?, allowedTargets? }`, and resolves as `{{ secrets.NAME }}` in every session when no profile alias has that name. The same allowlist checks apply, and a malformed entry resolves as missing.

Use only surface methods that explicitly implement this boundary. A target supplied by the model is not proof of the foreground app. Native surfaces may refuse unsupported targets, recording, or later observations to keep values out of captures. Never bypass those refusals with shell commands, clipboard tricks, raw API calls, or direct vault access. Arbitrary tool arguments and scripts are not globally templated.

Read [references/profiles-contract.md](references/profiles-contract.md) before changing discovery, precedence, path handling, instructions, model, thinking, preset, domains, or profile application.

## Proposing playbook improvements (optional)

When recurring check-ins surface the same missing routine or ambiguous playbook rule, attach one optional, reviewable proposal (never silently mutating profile files) with four parts: (1) observed evidence (window/gap count), (2) exact proposed `AGENTS.md` or skill change, (3) how to inspect it, and (4) how to reverse it.

For assistant evidence checks and daily KPI targets, see [structured routines](references/profiles-contract.md#structured-routines). Use @skill:codemode-how-to-profile-admin in Help, not playbook editing.
