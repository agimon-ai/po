/** Split shell words without mistaking quoted examples for executed commands. */
function commandInvocations(command: string): string[][] {
  const invocations: string[][] = [];
  let words: string[] = [];
  let word = '';
  let quote = '';
  let escaped = false;
  const flushWord = (): void => {
    if (word) words.push(word);
    word = '';
  };
  for (const character of command) {
    if (escaped) {
      word += character;
      escaped = false;
    } else if (character === '\\' && quote !== "'") {
      escaped = true;
    } else if (quote) {
      if (character === quote) quote = '';
      else word += character;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (';&|\n'.includes(character)) {
      flushWord();
      if (words.length) invocations.push(words);
      words = [];
    } else if (/\s/.test(character)) {
      flushWord();
    } else {
      word += character;
    }
  }
  flushWord();
  if (words.length) invocations.push(words);
  return invocations;
}

function executableName(word: string): string {
  return word.replace(/\\/g, '/').split('/').pop() ?? word;
}

function invocationTarget(words: string[]) {
  while (words.length) {
    const first = words[0]!;
    if (!/^[A-Za-z_][A-Za-z_0-9]*=/.test(first) && !/^(?:env|command|exec|time)$/.test(executableName(first))) break;
    words.shift();
  }
  const executable = executableName(words.shift() ?? '');
  const informational = words.includes('--help') || words.includes('--version');
  let target: string | undefined;
  if (/^(?:pnpm|npm|npx|yarn|bun)$/.test(executable)) {
    while (words[0]?.startsWith('-')) {
      const option = words.shift()!;
      if (/^(?:--filter|--dir|-C|--cwd|--prefix)$/.test(option)) words.shift();
    }
    if (words[0] === 'exec' || words[0] === 'run') words.shift();
    target = executableName(words.shift() ?? '');
  }
  return { executable, target, informational, words };
}

function isHeavyInvocation({ executable, target, informational, words }: ReturnType<typeof invocationTarget>): boolean {
  const heavyTarget =
    /(?:^|[\s:,=])(?:build(?:-[\w-]+)?|test(?:-[\w-]+)?|lint|fixcode|typecheck|check|bundle)(?:[\s:,=]|$)/;
  const expensiveBinary =
    /^(?:vitest|jest|tsc|tsgo|tsdown|webpack|rollup|esbuild|oxlint|oxfmt|pytest|maestro|xcodebuild|gradle|gradlew)$/;
  if (informational) return false;
  if (target !== undefined) {
    if (/^(?:build|test|lint|fixcode|typecheck|check)(?::[\w-]+)?$/.test(target)) return true;
    executable = target;
  }
  if (expensiveBinary.test(executable)) return true;
  if (executable === 'nx') {
    if (/^(?:show|graph|daemon|reset|report|list)$/.test(words[0] ?? '')) return false;
    return heavyTarget.test(words.join(' '));
  }
  if (/^(?:playwright|vite|cargo|go)$/.test(executable)) return heavyTarget.test(words.join(' '));
  if (/^(?:python|python3)$/.test(executable)) return words[0] === '-m' && words[1] === 'pytest';
  if (/^(?:node|bun|tsx)$/.test(executable)) {
    executable = executableName(words.find((word) => !word.startsWith('-')) ?? '');
  }
  const script = executable.replace(/\.(?:[cm]?[jt]s)$/, '');
  return (
    script !== executable &&
    (expensiveBinary.test(script) || /^(?:build|test|lint|fixcode|typecheck|dev)(?:[-:]|$)/.test(script))
  );
}

/** Admission policy, not a shell security boundary. Opaque scripts still need explicit ownership. */
export function isHeavyCommand(command: string): boolean {
  return commandInvocations(command).some((words) => isHeavyInvocation(invocationTarget(words)));
}

export function matchCommandBuckets(
  command: string,
  rules: readonly { readonly id: string; readonly commands: readonly string[] }[],
): string[] {
  const buckets = new Set<string>();
  const targets = new Set<string>();
  for (const words of commandInvocations(command)) {
    const invocation = invocationTarget(words);
    if (isHeavyInvocation(invocation)) buckets.add('heavy');
    targets.add(invocation.executable);
    if (invocation.target) targets.add(invocation.target);
  }
  for (const rule of rules) {
    if (rule.commands.some((name) => targets.has(name))) buckets.add(rule.id);
  }
  return [...buckets].sort();
}
