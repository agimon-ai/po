export interface StoryCriterion {
  id: string;
  rule: string;
  severity?: 'warn' | 'error';
  title?: string;
  description?: string;
}
export interface StoryRubricProvider {
  id: string;
  version: string;
  priority: number;
  mode: 'extend' | 'replace';
  rules: readonly StoryCriterion[];
}
