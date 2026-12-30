# @agimon-ai/po-environment

Po uses environment profiles to select settings and credentials for a session. The host default and a session override are separate choices. Only a person can switch the active environment.

## Environment variables

Open **Settings > Vault & environments**, choose the profile you want to edit, then select **Variables**. Browsing a profile does not switch your session. Use variables for non-secret values such as `NODE_ENV=development`. Remove credentials from any `.env` file before importing it. Commands can read these values, so keep tokens and passwords in **Secrets** instead.

New shell commands use the session’s active profile. Changes do not update already running processes or the host environment. Protected names such as `PATH`, `NODE_OPTIONS` and `LD_PRELOAD` cannot be set here.

## Session contract

Import `PO_ENVIRONMENT_CONTRACT` from `@agimon-ai/po-environment/contract` to resolve the `po/environment` service. Use it to read the current selection, subscribe to changes and access declared settings. Credential use goes through the broker. Do not expose raw credentials to code mode.

- [Read the session environment](src/prompts/codemode-how-to-environment/SKILL.md) with the read-only `environment.status()` call.
- [Manage profiles and settings](src/prompts/codemode-how-to-environment-admin/SKILL.md) through Help with owner approval.
- [Maintain the environment service](src/prompts/help-how-to-environment/SKILL.md).
