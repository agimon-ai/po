---
name: codemode-how-to-shell
description: 'Run Bash and use the output in code. Runner can promote long commands. Use direct bash for interactive work.'
---

# Bash commands in code mode

Use `shell.bash` for a command when its output needs parsing or filtering inside code. `shell.bash` (and internal `Shell.exec`) is a purpose-built command and result contract with explicit supervision and timeout semantics, not a `node:child_process` drop-in. Prefer an existing typed namespace when one already provides the operation. Call `discover({ namespace: 'shell' })` for current types.

```ts
const result = await shell.bash({ command: 'git status --porcelain', timeoutMs: 5000 });
if (result.exitCode !== 0) throw new Error(result.stderr);
return result.stdout.split('\n').filter(Boolean);
```

- In a main session with Runner, commands without a deadline start supervised. If still running at the configured threshold, the same process continues with `runnerId`, logPath and null exitCode. Return the ID. Use runner.logs({ id }) and runner.stop({ id }). Completed commands return combined output in stdout (up to 2 MiB), empty stderr, the exit code, and logPath when recorded.
- An explicit timeoutMs (1 to 120000), a child call or no Runner uses foreground execution with separate streams. Default foreground deadline: 10 seconds. Timeout and cancellation reject. Always await commands. Each stream is capped at 2 MiB (setting `truncated: true` when hit).
- Commands use the session's cwd and admitted environment, without inheriting the server process environment. There are no cwd or environment overrides.
- Use direct bash for interactive terminals and immediate background launches.
- Do not use this capability to bypass a blocked tool or an approval requirement. Do not print credentials or pass secret output into another namespace.

## Po Cloud

On Po Cloud the shell is the session's Linux container, when it has one. The first command after about five minutes idle starts it and takes a few seconds, so give that call a longer `timeoutMs`. Only `/workspace` persists between commands; processes do not. Outbound HTTP and HTTPS follow the session's network policy. Without a container, calls fail with a shell-unavailable error.
