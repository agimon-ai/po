# Create a personal Po plugin

[Back to Po guides](README.md)

Choose how you want to use your private plugin. Neither option requires publishing to npm or GitHub.

- **Already have a plugin archive?** [Upload it to your personal library](#use-a-plugin-across-computers-and-in-po-cloud) to use it on other computers or in private Cloud sessions.
- **Want to build a plugin from source?** [Create and test it in one workspace](#create-and-test-a-plugin-in-one-workspace) without uploading anything.

## Use a plugin across computers and in Po Cloud

1. Sign in to Po Cloud, choose your organization, then open **Plugins** and select **Personal library**. An ordinary member can upload here. The organization library is a different, shared destination.
2. Upload an agent plugin as a ZIP or .tgz archive, or a built runtime plugin as a .tgz archive. For a .tgz, include package.json with a name and exact version. For agent plugins, match the name and version in the plugin manifest. Leave out secrets. To replace a release, upload a new version.
3. On each computer, run `po`, sign in with the same account and organization, open **Personal library**, and review and enable the release. Activation is per computer. Po verifies the archive and does not run install scripts or build source for you.
4. For Cloud use, enable an agent release separately and start a private session with your personal profile. Cloud reads skills and agent instructions, not hooks or executable code. Shared sessions do not receive personal plugins. Personal runtime archives run locally only.

Your personal library belongs to your membership in that organization. Signing out, switching accounts or losing verification deactivates personal plugins locally. Keep your source files separately, especially before leaving an organization.

## Create and test a plugin in one workspace

### Prerequisites

Check that `po` is installed:

```bash
po --version
```

Po installs the packages it needs and records their versions automatically. Before you begin, ask the assistant to check that Po's code checker is enabled in this session. Po needs it to verify your plugin before you can approve it.

### 1. Create the starter files

In Help mode, ask the assistant: “Preview a private workspace plugin in `plugins/po-standup` that adds a `/standup` command.” Review the proposed files, then ask the assistant to create them. The [workspace plugin template](../../packages/foundations/po-scaffold/templates/po-extension/scaffold.yaml) uses these settings:

- `packageName`: npm package name for your plugin (for example `@me/po-standup`).
- `packageDescription`: short summary of what the plugin does.
- `commandName`: starter slash-command name without the leading `/` (for example `standup`).
- `poVersion`: your installed Po version from `po --version`.
- `pnpmVersion`: package manager version string if you also install dev dependencies locally inside the plugin folder.
  If scaffolding stops partway through and reports an incomplete result, inspect the created files before editing or re-running rather than overwriting blindly.

### 2. Implement behavior and install dependencies

Edit the generated files under `src/` to implement your command, hook, or route:

- Use Po's declarative routed helpers (`defineCommand`, `defineHook`, `defineRoute`, `defineRoot`) from `@agimon-ai/po-core/pluginAbi` instead of imperative registration calls.
- Declare required services with `inject` and `readiness` (`defineReadinessContract`) so Po manages startup order instead of writing local retry or polling loops.
- Keep runtime code host-neutral by using injected service contracts rather than ambient `process.env` or `node:fs`.

If the plugin needs development packages, install them in the plugin folder with install scripts disabled. Leave the build to `po sync` in step 4.

In the session, ask the assistant: “Run Po's code checks on the files in `plugins/po-standup` and show me any errors.” Fix the errors and repeat the check before continuing.

### 3. Declare a workspace layer in `.po/presets.yaml`

Register the plugin as a named layer in your workspace's `.po/presets.yaml`, using a path relative to the workspace root:

```yaml
layers:
  my-standup:
    packages:
      - ./plugins/po-standup
```

Keep the new layer out of your presets and `default.packages` while testing so you can approve and test it in a single session first. Do not register a Po package in `domains.yaml`.

### 4. Trust the workspace and run `po sync`

From the workspace root, run:

```bash
po sync
```

`po sync` checks workspace trust, builds the local plugin package, and prepares its runtime entries. Running `po sync` explicitly from the workspace establishes trust for local builds (background sync never grants trust).

Ask the assistant: “Is the `my-standup` layer ready for approval? If not, what is blocking it?” Resolve any reported problems, such as a failed code check or a missing build, then ask again.

### 5. Enable the layer with approval

Ask the assistant: “Enable `my-standup` for this session only.” Before approving, check that the request names the right layer and shows the build you just tested and its code check results.

- Approve the request to mount the plugin in the current session. Silence or disconnecting grants nothing.
- If you rebuild the plugin later, the prior approval becomes stale and Po asks for fresh approval for the new build.
- Once enabled, check that your starter slash command appears in the session's command picker.

### 6. Keep it enabled for future sessions

Once you are happy with the plugin, add its layer name to a preset in `.po/presets.yaml` so future sessions load it automatically.

## Growing beyond a private plugin

- **Database tables:** If your extension needs its own SQLite or Postgres tables, use the publishable `scaffold-po-extension` template with the `scaffold-po-database` feature instead of `scaffold-po-user-plugin`.
- **Measuring metrics for objectives:** A plugin can register a host-level measurement source from `src/extensions/(backend)/root.server.ts` so the host runs one shared copy across workspaces. Return an unavailable state whenever a value is missing or unauthorized rather than returning `0`.
- **Deep dive:** Read [Extension architecture](../development/extension-architecture.md) and [Runtime, scopes, and configuration](../development/runtime-and-scopes.md) for the full runtime contract.
