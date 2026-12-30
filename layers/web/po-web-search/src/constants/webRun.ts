// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Modified for Po from codex-rs ext/web-search/web_run_description.md: `web.run` renamed to `web_run`, error guidance added, browse and citation rules moved to the codemode-how-to-web-search skill.

export const WEB_RUN_NAME = 'web_run';
export const WEB_RUN_DESCRIPTION = `Tool for accessing the internet.

Before the first call in a turn, load the \`codemode-how-to-web-search\` skill. It has the rules for when you must browse, how to cite sources, quote and word limits, and special cases. Cite sources as Markdown links and never show reference ids such as \`turn0search0\`.

Commands: search_query, image_query, open, click, find, screenshot, finance, weather, sports, time. Each takes a list. Batch them in one call, e.g. {"search_query": [{"q": "bitcoin news"}], "finance": [{"ticker": "BTC", "type": "crypto", "market": ""}]}.

* Omit unused fields and empty lists. \`search_query\` takes at most 4 entries; with more than 3, set response_length to medium or long.
* \`open\` and \`find\` take a ref_id (such as \`turn0search0\`) or a URL.
* A call made by mistake: send {"search_query": [{"q": ""}]}.
* If \`web_run\` reports a sign-in, permission, or quota error, tell the user and do not call it again this turn.
`;
/** Session environment variable selecting `cached`, `indexed` or `live` access. */
export const WEB_SEARCH_ACCESS_ENV = 'PO_WEB_SEARCH_ACCESS';
export const DEFAULT_WEB_SEARCH_ACCESS = 'cached';
export const WEB_SEARCH_LOGIN_MESSAGE =
  'Web search needs a ChatGPT sign-in. Sign in to OpenAI Codex under Settings > Providers.';
