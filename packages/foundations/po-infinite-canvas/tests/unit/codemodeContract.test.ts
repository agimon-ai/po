import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import { createCanvasNamespace } from '../../src/services/canvasNamespace';

const run = { sessionId: 's', caller: 'main', signal: new AbortController().signal, onDispose() {} } as const;

it('checks the Canvas discovery contract', () => {
  const namespace = createCanvasNamespace(run as never);
  assertCodemodeContract({
    namespace,
    exceptions: [
      {
        member: 'read',
        fieldPath: '$.document.nodes[].data',
        reason: 'Custom node types define their own data payloads.',
      },
      { member: 'preview', fieldPath: '$.*.data', reason: 'Custom node types define their own data payloads.' },
    ],
    run,
    examples: `
const path = 'board.canvas.json';
canvas.exportImage({path});
canvas.exportImage({path, nodeIds:['a']});
const area = {x:0,y:0,width:10,height:10};
canvas.exportImage({path, area});
// @ts-expect-error choose one region
canvas.exportImage({path, area, nodeIds:['a']});
canvas.updateNode({path, id:'a', patch:{size:null, label:null, text:'hi'}});
// @ts-expect-error malformed size
canvas.updateNode({path, id:'a', patch:{size:1}});
`,
  });
});
