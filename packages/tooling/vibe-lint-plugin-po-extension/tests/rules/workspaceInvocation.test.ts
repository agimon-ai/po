import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  workspaceInvocation as error,
  workspaceInvocationReview as review,
} from '../../src/rules/workspaceInvocation.js';

describe('workspace invocation boundaries', () => {
  let root: string;
  const workspace = 'src/extensions/workspaces/(backend)/';
  const session = 'src/extensions/workspaces/sessions/(backend)/';
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-invocation-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  function write(text: string, name = workspace + 'root.server.ts') {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }
  it('checks published IDs in either direction, including aliases and curried tags', () => {
    write(
      "export const ENGINE = defineServiceContract<Engine>()('shared', {}); export const VIEW = defineServiceContract<View>('shared', {});",
      'src/schemas/tags.ts',
    );
    const a = write(
      "import { ENGINE as Tag } from '../../../../schemas/tags'; export default defineServiceContract(Tag);",
      workspace + 'contract/engine.server.ts',
    );
    const b = write(
      "import { VIEW } from '../../../../../schemas/tags'; export default defineServiceContract(VIEW);",
      session + 'contract/view.server.ts',
    );
    for (const file of [a, b]) expect(error.check?.(file, root)).toContain('shadow: shared');
    write("export default defineServiceContract('other');", session + 'contract/view.server.ts');
    expect(error.check?.(a, root)).toBeNull();
  });
  it.each([
    'let currentSession: Session;',
    'createEngine({read:()=>sessionContext.read()});',
    'createEngine({context:sessionContext});',
    'function* createEngine(){const ctx=yield* PO_SESSION_CONTEXT_CONTRACT;}',
    'const makeEngine=(ctx: SessionContext)=>()=>ctx;',
  ])('rejects workspace capture: %s', (text) => {
    expect(error.check?.(write(text), root)).toMatch(/session/);
    expect(error.check?.(write(text, session + 'root.server.ts'), root)).toBeNull();
  });
  it('checks the service imported by a workspace root', () => {
    write('export function createEngine(ctx: PoSessionContext){return ()=>ctx}', 'src/services/engine/index.ts');
    expect(error.check?.(write("import {createEngine} from '../../../services/engine';"), root)).toContain(
      'src/services/engine',
    );
  });
  it.each(['entries.set(input.sessionId, value);', 'function run(bag: SessionServices){}', 'engine.attach(handle);'])(
    'warns without blocking: %s',
    (text) => {
      const file = write(text);
      expect(review.check?.(file, root)).toBeTruthy();
      expect(error.check?.(file, root)).toBeNull();
    },
  );
  it('accepts narrow invocation input, generation keys and owned attachments', () => {
    const file = write(
      'function run(input: ReadCapability){entries.set(input.generation, input.read()); scope.own(engine.attach(input.handle));}',
    );
    for (const rule of [review, error]) expect(rule.check?.(file, root)).toBeNull();
  });
});
