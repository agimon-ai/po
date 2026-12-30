#!/usr/bin/env node
import './web-package.mjs';

// The CLI's own po-runner starts itself only when it is the file Node was given, so call it.
const { main } = await import('@agimon-ai/po-cli/bin/poRunner');
try {
  process.exitCode = await main();
} catch (error) {
  process.stderr.write(`[po-runner] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
