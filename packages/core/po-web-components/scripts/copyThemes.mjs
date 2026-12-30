// Copies the shipped theme files from @agimon-ai/po-theme so the published
// `@agimon-ai/po-web-components/themes/*.json` subpath keeps resolving.
// tests/theme/themeCopies.test.ts fails if the copies drift.
import { cpSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const source = join(dirname(createRequire(import.meta.url).resolve('@agimon-ai/po-theme/package.json')), 'themes');
cpSync(source, new URL('../themes', import.meta.url), { recursive: true });
