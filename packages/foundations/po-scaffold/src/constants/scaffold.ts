export const SCAFFOLD_SOURCE = '@agimon-ai/po-scaffold';

/** The bundled Po plugin template, relative to the package root. */
export const SCAFFOLD_TEMPLATE_ROOT = 'templates/po-extension';
export const SCAFFOLD_BUILTIN_SET_ID = 'po-extension';
/** The bundled report and decision-record templates, written with destination: 'artifact'. */
export const SCAFFOLD_DOCUMENTS_ROOT = 'templates/documents';
export const SCAFFOLD_DOCUMENTS_SET_ID = 'documents';

/** The host-scope registry other packages register template sets into. */
export const PO_SCAFFOLD_SERVICE = 'po/scaffold';
/** Bound by hosts where sets belong to orgs and people; see `ScaffoldTenancy`. */
export const PO_SCAFFOLD_TENANCY_SERVICE = 'po/scaffold-tenancy';
/** Bound by hosts for trusted admission, settings, atomic pointers, and cross-scope leases. */
export const PO_SCAFFOLD_AUTHORITY_SERVICE = 'po/scaffold-authority';

/** Closed 21-code error vocabulary for scaffold and scaffoldAuthor namespaces. */
export const SCAFFOLD_ERROR_CODES = [
  'scaffold_set_unknown',
  'scaffold_set_off',
  'scaffold_set_unreadable',
  'scaffold_template_unknown',
  'scaffold_template_conflict',
  'scaffold_ambiguous_template',
  'scaffold_binary_unsupported',
  'scaffold_variables_invalid',
  'scaffold_target_exists',
  'scaffold_project_missing',
  'scaffold_render_failed',
  'scaffold_card_too_large',
  'scaffold_changed_since_approval',
  'scaffold_locked',
  'scaffold_pending_exists',
  'scaffold_input_invalid',
  'scaffold_path_invalid',
  'scaffold_destination_unavailable',
  'scaffold_scope_unavailable',
  'scaffold_cancelled',
  'scaffold_failed',
] as const;

/** Shared conditional recovery guidance for D5 fail-closed checkout writes. */
export const SCAFFOLD_DESTINATION_UNAVAILABLE_RECOVERY =
  'If the template supports `artifact`, render there and place the files with session file tools (or the shell where available). For workspace-only templates, run the scaffold in a checkout with confined writes.';

/** User sets live in `<po home>/scaffolds/<id>` and `<workspace>/.po/scaffolds/<id>`. */
export const SCAFFOLD_USER_DIRECTORY = 'scaffolds';
export const SCAFFOLD_WORKSPACE_DIRECTORY = '.po/scaffolds';
/** `{ "disabled": [id], "enabled": [id] }` beside the sets: what the person turned off, or back on in one repository. */
export const SCAFFOLD_SETTINGS_FILE = 'settings.json';

export const SCAFFOLD_SKILL_NAME = 'codemode-how-to-scaffold';
export const SCAFFOLD_SKILL_FILE = `src/prompts/${SCAFFOLD_SKILL_NAME}/SKILL.md`;
export const SCAFFOLD_SKILL_DESCRIPTION =
  'Create projects, documents and other files from template sets through the scaffold namespace, including Po plugin packages and their features. Use before hand-writing anything a template set covers.';

export const SCAFFOLD_AUTHOR_SKILL_NAME = 'codemode-how-to-scaffold-author';
export const SCAFFOLD_AUTHOR_SKILL_FILE = `src/prompts/${SCAFFOLD_AUTHOR_SKILL_NAME}/SKILL.md`;
export const SCAFFOLD_AUTHOR_SKILL_DESCRIPTION =
  'Save or remove host, personal and workspace template sets through the scaffoldAuthor namespace, in Help mode and with the person approving each change. Use when the person asks Po to define a reusable template.';
