import type { ReviewSeverity } from '@agimon-ai/po-core/review';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
import { parseDocument } from 'yaml';

import { REVIEW_TOOLS, type ConfiguredReviewRule } from '../reviewsConfig/type';

const CODE_LINT_KEYS = ['plugins', 'patterns', 'extends', 'rules'] as const;
const RULE_ID = /^[\w.-]{1,128}$/u;
const FACT_KEY = /^[\w.-]{1,64}$/u;
const MODEL_REF = /^[^/\s]+\/.+$/u;
const MAX_PROSE = 4000;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRule(id: string, value: unknown, filePath: string): ConfiguredReviewRule | 'off' {
  if (!RULE_ID.test(id)) throw new Error(`${filePath}: invalid review rule id '${id}'.`);
  if (value === 'off') return 'off';
  if (!isRecord(value)) throw new Error(`${filePath}: review rule '${id}' must be an object or 'off'.`);
  const match = value.match;
  if (!isRecord(match) || typeof match.subject !== 'string' || !RULE_ID.test(match.subject)) {
    throw new Error(`${filePath}: review rule '${id}' requires match.subject.`);
  }
  let facts: Record<string, string | readonly string[]> | undefined;
  if (match.facts !== undefined) {
    if (!isRecord(match.facts)) throw new Error(`${filePath}: review rule '${id}' match.facts must be a map.`);
    facts = {};
    for (const [key, rawGlob] of Object.entries(match.facts)) {
      if (!FACT_KEY.test(key)) throw new Error(`${filePath}: review rule '${id}' invalid fact key '${key}'.`);
      if (typeof rawGlob === 'string') {
        facts[key] = rawGlob;
      } else if (Array.isArray(rawGlob) && rawGlob.every((item) => typeof item === 'string')) {
        facts[key] = [...rawGlob];
      } else {
        throw new Error(`${filePath}: review rule '${id}' fact '${key}' must be a string or string array.`);
      }
    }
  }
  const severity = value.severity as ReviewSeverity;
  if (severity !== 'error' && severity !== 'warn' && severity !== 'human') {
    throw new Error(`${filePath}: review rule '${id}' severity must be error, warn, or human.`);
  }
  if (value.before !== undefined && typeof value.before !== 'string') {
    throw new Error(`${filePath}: review rule '${id}' before prose must be a string.`);
  }
  if (value.after !== undefined && typeof value.after !== 'string') {
    throw new Error(`${filePath}: review rule '${id}' after prose must be a string.`);
  }
  const before = value.before;
  const after = value.after;
  if (before === undefined && after === undefined) {
    throw new Error(`${filePath}: review rule '${id}' must define 'before' or 'after' prose.`);
  }
  if ((before !== undefined && before.length > MAX_PROSE) || (after !== undefined && after.length > MAX_PROSE)) {
    throw new Error(`${filePath}: review rule '${id}' prose exceeds ${MAX_PROSE} characters.`);
  }
  if (value.unavailable !== undefined && (value.unavailable !== 'block' || severity !== 'error')) {
    throw new Error(`${filePath}: review rule '${id}' unavailable must be 'block' on error rules only.`);
  }
  let escalateAfter: number | undefined;
  if (value.escalateAfter !== undefined) {
    if (
      severity !== 'error' ||
      typeof value.escalateAfter !== 'number' ||
      !Number.isInteger(value.escalateAfter) ||
      value.escalateAfter < 1 ||
      value.escalateAfter > 10
    ) {
      throw new Error(`${filePath}: review rule '${id}' escalateAfter must be an integer 1..10 on error rules only.`);
    }
    escalateAfter = value.escalateAfter;
  }
  const { tools, maxToolCalls, openLinkedSources } = value;
  if (tools !== undefined && (!Array.isArray(tools) || !tools.every((tool) => REVIEW_TOOLS.includes(tool)))) {
    throw new Error(`${filePath}: review rule '${id}' tools must be a list of known review tools.`);
  }
  if (
    maxToolCalls !== undefined &&
    (typeof maxToolCalls !== 'number' || !Number.isInteger(maxToolCalls) || maxToolCalls < 1 || maxToolCalls > 64)
  ) {
    throw new Error(`${filePath}: review rule '${id}' maxToolCalls must be an integer 1..64.`);
  }
  if (
    openLinkedSources !== undefined &&
    (!Array.isArray(openLinkedSources) ||
      !openLinkedSources.every(
        (prefix) =>
          typeof prefix === 'string' &&
          /^https:\/\/[a-z0-9.-]+\/(?:[a-zA-Z0-9_-]+\/)*$/u.test(prefix) &&
          URL.canParse(prefix),
      ))
  ) {
    throw new Error(`${filePath}: review rule '${id}' openLinkedSources must list public HTTPS prefixes ending in /.`);
  }
  let model: string | undefined;
  if (value.model !== undefined) {
    if (typeof value.model !== 'string' || !MODEL_REF.test(value.model)) {
      throw new Error(`${filePath}: review rule '${id}' model must be provider/id.`);
    }
    model = value.model;
  }
  return {
    match: {
      subject: match.subject,
      ...(facts === undefined ? {} : { facts }),
    },
    severity,
    ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }),
    ...(value.unavailable === 'block' ? { unavailable: 'block' as const } : {}),
    ...(escalateAfter === undefined ? {} : { escalateAfter }),
    ...(model === undefined ? {} : { model }),
    ...(tools === undefined ? {} : { tools }),
    ...(maxToolCalls === undefined ? {} : { maxToolCalls }),
    ...(openLinkedSources === undefined ? {} : { openLinkedSources }),
  };
}

/** Prepare one document only. Precedence and policy belong to the calling session. */
export function prepareDocument(filePath: string, text: string) {
  const document = parseDocument(text, { resolveKnownTags: false });
  const issue = document.errors[0] ?? document.warnings[0];
  if (issue) throw issue;
  const parsed: unknown = document.toJS() ?? {};
  if (!isRecord(parsed)) throw new Error(`${filePath}: YAML root must be a mapping.`);
  const hasCodeLintKeys = CODE_LINT_KEYS.some((key) => Object.hasOwn(parsed, key) && parsed[key] !== undefined);
  const reviews = parsed.reviews ?? {};
  if (!isRecord(reviews)) throw new Error(`${filePath}: 'reviews' must be a mapping.`);
  const rules = Object.entries(reviews).map(([id, value]) => [id, parseRule(id, value, filePath)] as const);
  return { hasCodeLintKeys, rules };
}

type Engine = { readonly prepareDocument: typeof prepareDocument };
export const WorkspaceEngine = defineServiceContract<Engine>()('po/review-preparation', {
  scope: 'workspace',
  description: 'Parse and validate a single review rule document.',
});
export const makeWorkspaceEngine = Effect.sync((): Engine => {
  const documents = new Map<string, ReturnType<typeof prepareDocument>>();
  return {
    prepareDocument(filePath, text) {
      const key = JSON.stringify([filePath, text]);
      const cached = documents.get(key);
      if (cached) return cached;
      const document = prepareDocument(filePath, text);
      for (const pair of document.rules) {
        const rule = pair[1];
        if (rule !== 'off') {
          for (const value of Object.values(rule.match.facts ?? {})) Object.freeze(value);
          Object.freeze(rule.match.facts);
          Object.freeze(rule.match);
          Object.freeze(rule);
        }
        Object.freeze(pair);
      }
      Object.freeze(document.rules);
      Object.freeze(document);
      if (documents.size >= 64) documents.delete(documents.keys().next().value!);
      documents.set(key, document);
      return document;
    },
  };
});
