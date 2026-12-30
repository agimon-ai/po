import type { ReviewMatchResult } from '@agimon-ai/po-core/review';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { StoryReviewContext } from '../storyReviewContext/type';
import type { StoryCriterion, StoryRubricProvider } from './type';

export function createStoryReviewRubric() {
  const providers = new Map<string, StoryRubricProvider & { refs: number }>();
  return {
    register(provider: StoryRubricProvider) {
      if (!provider.id || !provider.version || !Number.isSafeInteger(provider.priority))
        throw new Error('Invalid Story rubric provider.');
      const { id, version, priority, mode, rules } = provider;
      const copy = providers.get(id) ?? { id, version, priority, mode, rules: structuredClone(rules), refs: 0 };
      if (
        copy.version !== version ||
        copy.priority !== priority ||
        copy.mode !== mode ||
        JSON.stringify(copy.rules) !== JSON.stringify(rules)
      )
        throw new Error('Invalid Story rubric provider.');
      providers.set(id, copy);
      copy.refs++;
      let active = true;
      return {
        dispose() {
          if (!active) return;
          active = false;
          if (--copy.refs === 0) providers.delete(id);
        },
      };
    },
    resolve(context: Pick<StoryReviewContext, 'rubric' | 'rubricMode'>, matched: ReviewMatchResult) {
      if (!matched.policyReadable) throw new Error('Story lint policy unavailable.');
      const rules = new Map<string, StoryCriterion>();
      const versions = ['story-lint@1'];
      const apply = (mode: string, items: readonly StoryCriterion[]) => {
        if (mode === 'replace') rules.clear();
        for (const item of items) if (!matched.disabledRuleIds?.includes(item.id)) rules.set(item.id, item);
      };
      // Only matched lint rules seed the legacy extend/replace adapter. Story review stays advisory.
      for (const { id, severity, prose } of matched.rules) {
        rules.set(id, { id, title: '', severity: severity === 'human' ? 'warn' : severity, rule: prose });
      }
      apply(context.rubricMode, context.rubric);
      for (const provider of [...providers.values()].sort(
        (a, b) => a.priority - b.priority || a.id.localeCompare(b.id),
      )) {
        versions.push(provider.id + '@' + provider.version);
        apply(provider.mode, provider.rules);
      }
      if (rules.size > 16) throw new Error('Story review takes at most 16 rules.');
      const rubricVersion = versions.join('+');
      const effective = [...rules.values()].map(({ id, rule, title = id, description = '', severity = 'warn' }) => {
        const prose = [title, description, rule].filter(Boolean).join(': ');
        if (
          !/^[\w.-]{1,128}$/u.test(id) ||
          !rule.trim() ||
          prose.length > 4000 ||
          !['warn', 'error'].includes(severity)
        )
          throw new Error('Invalid Story review rule.');
        const effectiveRuleDigest = sha256(
          JSON.stringify({ ruleId: id, rubricVersion, title, description, severity, criteria: rule }),
        );
        return { id, severity, prose, effectiveRuleDigest };
      });
      return { rubricVersion, rules: effective };
    },
  };
}
export const STORY_REVIEW_RUBRIC_CONTRACT = defineServiceContract<ReturnType<typeof createStoryReviewRubric>>()(
  'po/story-review-rubric',
  { scope: 'workspace', description: 'Register versioned advisory story review criteria.' },
);
