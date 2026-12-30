---
name: help-how-to-prompt
description: 'Use @agimon-ai/po-prompt: browse, send, save, edit, and remove reusable saved prompt templates in Po.'
---

# Use Po Prompts

Use `@agimon-ai/po-prompt` to keep reusable message templates separate from conversation history and send them into any session.

## Run a saved prompt

- Run `/prompts` to list all saved prompts with their descriptions.
- Run `/prompts <name>` to send the saved prompt directly to the current session.
- In Po Home, open the composer `+` menu and choose **Prompt template** to search, insert, create, edit, or delete templates.
- On the phone app, open the composer insert sheet and choose **Prompts** to browse and insert saved templates.

## Save and manage templates

- Use a user message's **Save as prompt** action to start a new template from that message's text.
- Open **Prompt template** (web) or **Prompts** (native) to create, edit, or remove templates. Replacing an existing name or deleting a template asks for confirmation first.
- Template names use lowercase letters, digits, and hyphens, start with a letter or digit, and are at most 64 characters long.

## Storage format

- Saved prompts are stored as Markdown files in `<agentDir>/prompts/<name>.md` (by default `~/.po/agent/prompts/<name>.md`, or under `PI_CODING_AGENT_DIR` when admitted by the host).
- Each file can start with YAML frontmatter containing a one-line `description` followed by the prompt body. Files without frontmatter still load; their first non-empty line becomes the description.
- The session also exposes the saved library as the `po/prompts` resource and through the host `/api/prompts` API.

Read the package [README](../../../README.md) for API and host storage details.
