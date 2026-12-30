/**
 * Recognizing an installed Po package on disk.
 *
 * Pi resolves settings entries to paths rather than through Node, so the same
 * package is spelled differently in every scope: a bare name beside the user
 * config, a relative directory beside the project config, a file inside either.
 * Both the extension alias and the project settings reconciler have to decide
 * whether one of those spellings names this package, and they have to agree.
 */

/** The manifest file a package root holds. */
export const PACKAGE_MANIFEST = 'package.json';

/** The package name Pi loads Po under, in every settings scope. Written into settings, so it never changes. */
export const PO_PACKAGE_NAME = '@agimon-ai/po';

/** The package that ships the CLI and server. `@agimon-ai/po` installs it together with the web console. */
export const PO_CLI_PACKAGE_NAME = '@agimon-ai/po-cli';
