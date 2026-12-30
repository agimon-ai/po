import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { expect, it } from 'vitest';

import { dynamicWorkflowDeclarations } from '../../src/constants/dynamicWorkflowDeclarations';
import {
  WORKFLOW_CHILD_DECLARATIONS,
  WORKFLOW_DECLARATIONS,
  WORKFLOW_DELETE_DEFINITION_DECLARATION,
  WORKFLOW_STEP_DECLARATIONS,
} from '../../src/constants/workflowDeclarations';
import { createWorkflowAdminNamespace } from '../../src/services/workflowAdminNamespace';

it.each(['dynamicWorkflow', 'workflow'])('has self-contained %s discover declarations', (namespace) => {
  const source =
    namespace === 'workflow'
      ? `${WORKFLOW_DECLARATIONS}
async function use() {
 const target = {runKey:'run',workspace:'repo'};
 const state = (await workflow.inspectRun(target))[0]!;
 const repair = {...target,stage:state.stage,revision:state.revision,reason:'restore'};
 if (state.record) await workflow.repairRun({...repair,record:{...state.record,stage:'error'}});
 // @ts-expect-error replacement must be a full record
 await workflow.repairRun({...repair,record:{stage:'error'}});
 const usages: number | undefined = (await workflow.inspectStep(target)).ledger?.childUsage.tokens?.total;
 // @ts-expect-error template inspection does not resolve jobs
 await workflow.inspectDefinition({path:'file',template:true,job:'build'});
 const runs = await workflow.list({page: 1});
 const path: string = runs.workflows[0]!.path;
 const launch = await workflow.launch({ workflowPath: path, command: 'pi', sessionName: 'Release verification' });
 const id: string | undefined = launch.run?.runId;
 await workflow.pause({ runKey: 'run', expectedRunId: 'generation' });
 // @ts-expect-error control requires generation identity
 await workflow.pause({ runKey: 'run' });
 // @ts-expect-error env filters are exact key/value pairs
 await workflow.listFailed({env: 'bad'});
}
`
      : `${dynamicWorkflowDeclarations}
const {z,createStep,createWorkflow} = dynamicWorkflow;
const schema = z.object({name:z.string(), count:z.number().optional()});
const phase = createStep({id:'gather',inputSchema:schema,outputSchema:z.string(),execute:async ({inputData,abortSignal,getInitData}) => {
 abortSignal?.throwIfAborted();
 getInitData?.();
 // @ts-expect-error callback helpers depend on the execution host
 getInitData();
 const name: string = inputData.name;
 const count: number | undefined = inputData.count;
 // @ts-expect-error schema-inferred property is a string
 const wrong: number = inputData.name;
 return name + String(count);
}});
const item = createWorkflow({id:'item',inputSchema:schema,outputSchema:z.string()}).then(phase).commit();
const root = createWorkflow({id:'root',inputSchema:z.array(schema),outputSchema:z.array(z.string())}).foreach(item,{concurrency:3}).commit();
async function use() {
 const run = await root.createRun();
 await run.start({inputData:[{name:'first'}]});
 // @ts-expect-error inferred object schema requires name
 await run.start({inputData:[{count:3}]});
}
`;
  const temporary = mkdtempSync(join(tmpdir(), 'po-workflow-types-'));
  try {
    writeFileSync(join(temporary, 'example.ts'), source);
    writeFileSync(
      join(temporary, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module: 'ESNext',
          strict: true,
          noEmit: true,
          types: [],
          lib: ['ES2023', 'DOM'],
        },
        files: ['example.ts'],
      }),
    );
    const require = createRequire(import.meta.url);
    const cli = join(dirname(require.resolve('typescript/package.json')), 'bin/tsc');
    const result = spawnSync(process.execPath, [cli, '--project', join(temporary, 'tsconfig.json')], {
      encoding: 'utf8',
      timeout: 10000,
    });
    expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
      status: 0,
      stdout: '',
      stderr: '',
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  expect(dynamicWorkflowDeclarations).not.toContain('import(');
});

it('gives every workflow and workflowAdmin member a single-line Brain JSDoc summary', () => {
  const extractSummaries = (name: string, declarations: string) => {
    const block = new RegExp(`^declare const ${name}: \\{([\\s\\S]*?)^\\};`, 'mu').exec(declarations)?.[1] ?? '';
    const lines = block.split('\n');
    const indent = lines
      .filter((line) => line.trim())
      .reduce((min, line) => Math.min(min, line.search(/\S/u)), Infinity);
    return lines.flatMap((line, index) => {
      if (line.search(/\S/u) !== indent) return [];
      const member = /^(?:readonly +)?([A-Za-z_$][\w$]*) *[(<]/u.exec(line.trimStart())?.[1];
      if (member === undefined) return [];
      const doc = /^\s*\/\*\*\s*(.*?)\s*\*\/\s*$/u.exec(lines[index - 1] ?? '')?.[1] ?? '';
      return [{ member, doc }];
    });
  };

  const fullWorkflow = WORKFLOW_DECLARATIONS.replace(
    /\n\};$/u,
    `\n  ${[
      WORKFLOW_DELETE_DEFINITION_DECLARATION,
      ...Object.values(WORKFLOW_CHILD_DECLARATIONS),
      ...Object.values(WORKFLOW_STEP_DECLARATIONS),
    ].join('\n  ')}\n};`,
  );
  const workflowMembers = extractSummaries('workflow', fullWorkflow);
  expect(workflowMembers.length).toBeGreaterThanOrEqual(29);
  expect(workflowMembers.filter((entry) => entry.doc.trim() === '')).toEqual([]);

  const admin = createWorkflowAdminNamespace({
    sessionId: 's1',
    scaffold: async () => 'a.workflow.yml',
    assertAvailable: () => undefined,
  });
  assertCodemodeContract({
    namespace: admin,
    run: { sessionId: 's1', caller: 'main', signal: new AbortController().signal, onDispose: () => {} },
  });
  const adminMembers = extractSummaries('workflowAdmin', admin.declarations);
  expect(adminMembers.map((entry) => entry.member)).toEqual(['scaffold', 'read', 'set', 'reload']);
  expect(adminMembers.filter((entry) => entry.doc.trim() === '')).toEqual([]);
});
