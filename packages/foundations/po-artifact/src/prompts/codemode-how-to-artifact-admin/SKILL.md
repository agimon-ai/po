---
name: codemode-how-to-artifact-admin
description: 'Choose where new sessions in this workspace keep their artifact folders, in Help mode, through the artifactAdmin namespace. Use when the person asks to keep artifacts inside the repository or move the artifact location.'
---

# Choose the artifact folder for new sessions

Help mode adds the `artifactAdmin` code-mode namespace. Call `discover({ namespace: 'artifactAdmin' })` for its types.

- `artifactAdmin.settings()` shows the workspace's `artifacts.parent`, if any.
- `artifactAdmin.setParent({ parent })` and `artifactAdmin.clearParent()` edit `artifacts.parent` in the workspace `.po/config.yaml`. The person approves each one, and only the main agent may call them.
- `parent` is relative to the workspace, such as `.po/tmp/artifacts`. Each new session then keeps its files in `<parent>/<session id>`. Absolute paths, `.`, `..` and symlinked folders are refused.
- The setting is workspace-only. Host and global config never supply it.

Say plainly what changes: only sessions created after the change use the new folder. Existing and resumed sessions keep the folder they have, and no files are moved or migrated. Do not offer to migrate files. Tell the person to add the parent to `.gitignore` if the files should stay out of version control.
