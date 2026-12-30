import type {
  BoundaryContext,
  EvalResult,
  IBoundaryResolver,
  IConfigLoader,
  IPreflightChecker,
  IRuleResolver,
  ResolvedRule,
} from '../../types/vibeLint';
import type { EvaluationOptions } from '../evalEngine/type';

export interface CheckOptions extends EvaluationOptions {
  reviewers?: ReadonlyMap<string, EvaluationOptions>;
  skipLLM?: boolean;
  mode?: 'rules' | 'preflight' | 'full';
}

export interface CheckDependencies {
  configLoader: IConfigLoader;
  boundaryResolver: IBoundaryResolver;
  ruleResolver: IRuleResolver;
  preflightChecker: IPreflightChecker;
  evaluate(
    files: string[],
    rules: Map<string, Map<string, ResolvedRule>>,
    boundary: BoundaryContext,
    options: EvaluationOptions,
  ): Promise<EvalResult>;
}
