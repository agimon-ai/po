/**
 * The `/workflow-launch` line, parsed.
 *
 * WHY A VERB AT ALL:
 * A browser can only send a session a prompt frame, so every cockpit action
 * that has to run inside the session travels as a slash line, the way the
 * agent catalog sends `/run`. The workflow tools answer to the agent, not to a
 * page, and the leader board answers to a keyboard, so neither of them can be
 * what the launch dialog sends.
 *
 * THE SHAPE:
 *   /workflow-launch <workflow> [key=value ...] [prompt words]
 *
 * Key-value pairs come first and stop at the first token that is not one, so
 * everything after them is the prompt exactly as it was typed, including any
 * `=` inside it. `runner`, `command`, `choice` and `profile` are reserved keys, and so is
 * every `assign.<role>=<stable profile ref>` pair; the rest are the workflow's own
 * `workflow_dispatch` inputs. Values may be double quoted to hold spaces.
 */

import { applyWorkflowInputDefaults, resolveWorkflowChoice, type WorkflowSelectionWarning } from '../workflowSelection';

/** Reserved key: which runner map entry the run executes with. */
const RUNNER_KEY = 'runner';
/** Reserved key: which command templated steps run through. */
const COMMAND_KEY = 'command';
/** Reserved key: which model choice steps without their own run with. */
const CHOICE_KEY = 'choice';
/** Reserved key: which Po profile run step `secrets` resolve from. */
const PROFILE_KEY = 'profile';
/** Reserved key prefix: `assign.<role>` names the stable profile reference that role runs as. */
const ASSIGN_PREFIX = 'assign.';
const KEY_VALUE = /^([A-Za-z_][\w.-]*)=(.*)$/s;

export interface ParsedWorkflowLaunch {
  /** The workflow's name or its path, as typed; resolution belongs to the caller. */
  workflow: string;
  runner?: string;
  command?: string;
  choice?: string;
  profile?: string;
  /** Exact role to stable profile reference pairs, never inferred or completed from a team. */
  assignments?: Record<string, string>;
  inputs: Record<string, string>;
  prompt?: string;
}

export interface WorkflowLaunchParseFailure {
  error: string;
}

export function isLaunchParseFailure(
  value: ParsedWorkflowLaunch | WorkflowLaunchParseFailure,
): value is WorkflowLaunchParseFailure {
  return 'error' in value;
}

/** Strips one layer of surrounding double quotes, which is how a value holds spaces. */
function unquote(value: string): string {
  return value.length > 1 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

/**
 * Splits on whitespace, keeping double-quoted runs together.
 *
 * Returns each token with the offset it started at, so the caller can take the
 * rest of the line verbatim rather than rebuilding it from tokens and losing
 * the spacing a prompt was written with.
 */
function tokenize(line: string): { text: string; start: number }[] {
  const tokens: { text: string; start: number }[] = [];
  let index = 0;
  while (index < line.length) {
    while (index < line.length && /\s/.test(line[index] as string)) index += 1;
    if (index >= line.length) break;
    const start = index;
    let quoted = false;
    while (index < line.length && (quoted || !/\s/.test(line[index] as string))) {
      if (line[index] === '"') quoted = !quoted;
      index += 1;
    }
    tokens.push({ text: line.slice(start, index), start });
  }
  return tokens;
}

export function parseWorkflowLaunchCommand(args: string): ParsedWorkflowLaunch | WorkflowLaunchParseFailure {
  const tokens = tokenize(args.trim());
  const first = tokens[0];
  if (first === undefined) return { error: 'Usage: /workflow-launch <workflow> [key=value …] [prompt]' };

  const inputs: Record<string, string> = {};
  const reserved: { runner?: string; command?: string; choice?: string; profile?: string } = {};
  const assignments: Record<string, string> = {};
  let index = 1;
  for (; index < tokens.length; index += 1) {
    const token = tokens[index] as { text: string; start: number };
    if (token.text === '--') {
      index += 1;
      break;
    }
    const match = KEY_VALUE.exec(token.text);
    if (!match) break;
    const key = match[1] as string;
    const value = unquote(match[2] as string);
    if (key.startsWith(ASSIGN_PREFIX)) {
      // Refused rather than dropped: a silently missing or replaced reference would launch someone else.
      const role = key.slice(ASSIGN_PREFIX.length);
      if (role === '') return { error: 'Name a role after assign., as assign.<role>=<profile reference>.' };
      if (value === '') return { error: `Give assign.${role} a profile reference.` };
      if (Object.hasOwn(assignments, role)) return { error: `Role ${role} is assigned twice.` };
      assignments[role] = value;
    } else if (key === RUNNER_KEY || key === COMMAND_KEY || key === CHOICE_KEY || key === PROFILE_KEY)
      reserved[key] = value;
    else inputs[key] = value;
  }

  const rest = tokens[index];
  const prompt = rest === undefined ? undefined : args.trim().slice(rest.start).trim();
  return {
    workflow: unquote(first.text),
    ...reserved,
    ...(Object.keys(assignments).length === 0 ? {} : { assignments }),
    inputs,
    ...(prompt === undefined || prompt === '' ? {} : { prompt }),
  };
}

/** The line the cockpit sends, built from what its dialog collected. */
export function workflowLaunchCommand(request: ParsedWorkflowLaunch): string {
  const quote = (value: string): string => (/\s/.test(value) ? `"${value}"` : value);
  const pairs = [
    ...(request.runner === undefined ? [] : [`${RUNNER_KEY}=${quote(request.runner)}`]),
    ...(request.command === undefined ? [] : [`${COMMAND_KEY}=${quote(request.command)}`]),
    ...(request.choice === undefined ? [] : [`${CHOICE_KEY}=${quote(request.choice)}`]),
    ...(request.profile === undefined ? [] : [`${PROFILE_KEY}=${quote(request.profile)}`]),
    ...Object.entries(request.assignments ?? {}).map(([role, ref]) => `${ASSIGN_PREFIX}${role}=${quote(ref)}`),
    ...Object.entries(request.inputs).map(([key, value]) => `${key}=${quote(value)}`),
  ];
  const prompt = request.prompt?.trim();
  return ['/workflow-launch', quote(request.workflow), ...pairs, ...(prompt ? ['--', prompt] : [])].join(' ');
}

/** One catalog row, as much of it as resolution needs. */
export interface LaunchResolvableWorkflow {
  name: string;
  path: string;
  relativePath: string;
}

/**
 * The workflow a token names: its name, its path in the repository, or the
 * tail of that path. Case-insensitive on the name, because the catalog shows
 * names as their author capitalised them and nobody types that back exactly.
 */
export function resolveWorkflowEntry<T extends LaunchResolvableWorkflow>(
  entries: readonly T[],
  token: string,
): T | undefined {
  const needle = token.trim();
  const lower = needle.toLocaleLowerCase();
  return (
    entries.find((entry) => entry.name.toLocaleLowerCase() === lower) ??
    entries.find((entry) => entry.relativePath === needle || entry.path === needle) ??
    entries.find((entry) => entry.relativePath.endsWith(`/${needle}`) || entry.path.endsWith(`/${needle}`))
  );
}

/** What a workflow declares, as much of it as a launch has to satisfy. */
export interface LaunchRequirements {
  triggers: readonly string[];
  inputs: readonly { name: string; default?: string; required?: boolean; options?: readonly string[] }[];
  /** Absent means the workflow names no runner map, so any runner will do. */
  runners?: readonly string[];
  /** Commands every templated step offers; absent when no step is templated. */
  commands?: readonly string[];
  /** Declared model choices. */
  choices?: readonly string[];
}

/** The trigger that makes a prompt mandatory: the run waits for one otherwise. */
const USER_PROMPT_TRIGGER = 'user_prompt';

/**
 * Everything wrong with a launch, before it is started.
 *
 * Checked here rather than left to the engine because the failure would
 * otherwise be a run that starts and then waits forever for terminal input, or
 * one that dies on a runner its steps never declared. Both read as the launch
 * having worked.
 */
export function validateWorkflowLaunchWithWarnings(
  requirements: LaunchRequirements,
  parsed: Pick<ParsedWorkflowLaunch, 'inputs' | 'prompt' | 'runner' | 'command' | 'choice'>,
): { problems: string[]; warnings: WorkflowSelectionWarning[] } {
  const inputs = applyWorkflowInputDefaults(requirements.inputs, parsed.inputs);
  const problems: string[] = [];
  if (requirements.triggers.includes(USER_PROMPT_TRIGGER) && (parsed.prompt ?? '') === '') {
    problems.push('This workflow is triggered by a prompt, so it needs one.');
  }
  const missing = requirements.inputs
    .filter((input) => input.required === true && !Object.hasOwn(inputs, input.name))
    .map((input) => input.name);
  if (missing.length > 0)
    problems.push(`Missing required input${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}.`);
  for (const input of requirements.inputs) {
    const value = Object.hasOwn(inputs, input.name) ? inputs[input.name] : undefined;
    if (value === undefined || input.options === undefined || input.options.includes(value)) continue;
    problems.push(`Input ${input.name} must be one of: ${input.options.join(', ')}.`);
  }
  const declared = requirements.runners;
  if (parsed.runner !== undefined && declared !== undefined && !declared.includes(parsed.runner)) {
    problems.push(
      declared.length === 0
        ? 'This workflow declares no runner its steps agree on.'
        : `Runner ${parsed.runner} is not one this workflow declares: ${declared.join(', ')}.`,
    );
  }
  if (parsed.command !== undefined && !(requirements.commands ?? []).includes(parsed.command)) {
    problems.push(
      requirements.commands === undefined || requirements.commands.length === 0
        ? 'This workflow has no templated steps to run through a command.'
        : `Command ${parsed.command} is not one every step offers: ${requirements.commands.join(', ')}.`,
    );
  }
  const { warnings } = resolveWorkflowChoice({
    launchChoice: parsed.choice,
    choices: Object.fromEntries((requirements.choices ?? []).map((name) => [name, {}])),
    location: 'launch.choice',
  });
  return { problems, warnings };
}

export function validateWorkflowLaunch(
  requirements: LaunchRequirements,
  parsed: Pick<ParsedWorkflowLaunch, 'inputs' | 'prompt' | 'runner' | 'command' | 'choice'>,
): string[] {
  return validateWorkflowLaunchWithWarnings(requirements, parsed).problems;
}
