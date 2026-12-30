import type { PatternDefinition } from '../../types/vibeLint';

export interface PatternMatch extends PatternDefinition {
  name: string;
  plugin: string;
}
