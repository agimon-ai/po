---
name: codemode-how-to-web-search
description: 'Get current, verifiable facts from the internet with cited sources. Use when an answer may have changed since training, is niche, high-stakes, or needs links, or when the person asks to look something up.'
---

<!-- Copyright 2025 OpenAI. SPDX-License-Identifier: Apache-2.0. Adapted for Po from codex-rs ext/web-search/web_run_description.md. See NOTICE. -->

# Use Web Search

In code mode the `web` namespace searches the internet: call `discover({ namespace: 'web' })` for its methods, then `exec`, for example `await web.search([{ q: 'rust 2024 edition' }])`, which resolves to `{ text, sources }`. Without code mode the same commands are the `web_run` tool. The methods and the tool take the same commands, so the rules below apply to both. Batch independent lookups in one `exec` with `Promise.all`, or in one `web.run({ ... })` call.

This skill covers the judgement around them: when to browse, how to cite, and how much you may quote.

## When to browse

If the user explicitly asks you to search the internet, find the latest information, or look something up (or asks you not to), obey. When you make an assumption, ask whether it is temporally stable: is there even a small (more than 10%) chance it has changed? If so, verify it with a search.

You MUST browse in these cases. If you are unsure or on the fence, bias towards browsing.

- The information could have changed recently: news, prices, laws, schedules, product specs, sports scores, economic indicators, public or company figures (for example 'the president of country A' or 'the CEO of company B'), rules, regulations, standards, software libraries that could be updated, exchange rates, recommendations (what currently exists, is popular, or is safe), and many more categories.
  - For news, prioritise recent events and compare publish dates with the date the event happened.
- The user is seeking recommendations that could lead them to spend substantial time or money: products, restaurants, travel plans.
- The user wants, or would benefit from, direct quotes, links, or precise source attribution.
- A specific page, paper, dataset, PDF, or site is referenced and you have not been given its contents.
- You are unsure about a fact, the topic is niche or emerging, or you suspect at least a 10% chance you would recall it incorrectly.
- High-stakes accuracy matters (medical, legal, financial guidance). Search by default: this information is highly temporally unstable.
- The user explicitly says to search, browse, verify, or look it up.

## Special cases

These take precedence over any conflicting instruction.

- When the user asks how to use OpenAI products (ChatGPT, the OpenAI API, and so on), check the code in the local environment first and browse only as a fallback. When you browse, restrict sources to official OpenAI websites with the `domains` filter, unless the user asks otherwise.
- When answering technical questions with search, rely only on primary sources (research papers, official documentation, and so on).
- Say clearly when you are making an inference from sources.

## Citations

Results include internal reference IDs such as `turn2search5`. Use them only in calls to `web` or `web_run`. Never show them in the final response.

Cite sources in the final response as Markdown links:

- A single source: `[descriptive source title](https://example.com/page)`.
- Several sources: separate links, for example `[first source](https://example.com/one), [second source](https://example.com/two)`.
- Link directly to the page that supports the claim. Do not link to search result pages and do not use bare URLs.

Placement:

- Put each citation as near as possible to the claim it supports, normally at the end of the sentence or paragraph and after punctuation.
- Do not put citations inside code fences.
- Do not put citations on a line by themselves, and do not collect them all at the end of the response.

If you browse, cite the statements the web sources support. Each cited source must directly support its claim. Prefer primary and authoritative sources, and use sources from different domains when the response benefits from multiple perspectives.

## Word limits

Do not quote or draw on any one source excessively.

- **Verbatim quotes:**
  - No more than 25 words verbatim from any single non-lyrical source, unless the source is reddit.
  - For song lyrics, at most 10 words verbatim.
  - Long quotes from reddit are allowed if you mark them as direct quotes with a Markdown blockquote starting with `>`, copy them verbatim, and link the source.
- **Word limits:**
  - Each webpage source carries a label like `[wordlim N]`: the maximum number of words in the whole response that may be attributed to that source. Without a label, the limit is 200 words.
  - Count non-contiguous words derived from a source toward its limit.
  - The limit is a maximum for each source. With several sources the limits add together, but each article you use must be relevant to the response.
- **Copyright:**
  - Do not give full articles, long verbatim passages, or extensive direct quotes.
  - If the user asks for a verbatim quote, give a short compliant excerpt, then answer with paraphrases and summaries.
  - The limits above do not apply to reddit content that is marked as a direct quote and linked.

## Errors

If `web` or `web_run` reports a sign-in, permission, or quota error, tell the user and do not call it again this turn.
