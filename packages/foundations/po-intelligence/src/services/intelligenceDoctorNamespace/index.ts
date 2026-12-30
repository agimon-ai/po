import type { PoCodemodeNamespace, PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';

import { bindDoctor, type DoctorOptions, type Scope } from '../intelligenceDoctor';

function identifier(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw new Error('Expected an ID.');
  return value;
}
export function createIntelligenceDoctorNamespace(
  options: DoctorOptions & { registry?: Pick<PoCodemodeService, 'generationOf' | 'isActive'> },
): PoCodemodeNamespace {
  const namespace: PoCodemodeNamespace = {
    name: 'intelligenceDoctor',
    guide: 'codemode-how-to-intelligence-doctor',
    when: PO_HELP_WHEN,
    access: { caller: 'main', effect: 'read' },
    summary:
      'Inspect projected operational issues and recommended checks for this position and authorized reports. Help only.',
    declarations: `interface Finding {id:string;severity:'warning'|'error';category:string;entities:string[];positionId:string|null;tenure:number|null;firstObservedAt:number;lastObservedAt:number;evidence:string[];confidence:'derived'|'confirmed';sourceId:string;action:string;requiredAuthority:string;verification:string}
declare const intelligenceDoctor:{
 scan(input:{scope:'self'|'position'|'managed'|'workspace'|'host';depth?:1|2}):Promise<{issues:Finding[];aggregates:{category:string;count:number}[]}>;
 issues():Promise<Finding[]>;
 explain(input:{issueId:string}):Promise<Finding|null>;
 trace(input:{id:string}):Promise<Finding[]>;
 compare(input:{from:number;to:number}):Promise<{firstObserved:string[];lastObserved:string[]}>;
 recommend(input:{issueId:string}):Promise<{action:string;requiredAuthority:string;verification:string}|null>;
};`,
    bind(run) {
      const generation = options.registry?.generationOf?.(namespace);
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const read = bindDoctor(options, () => {
        run.signal.throwIfAborted();
        if (
          disposed ||
          run.sessionId !== options.sessionId ||
          run.caller !== 'main' ||
          run.child ||
          generation === undefined ||
          !options.registry?.isActive?.(namespace, undefined, generation)
        )
          throw new Error('Doctor requires a live main agent in Help mode.');
      });
      const issues = async () => (await read()).issues;
      const explain = async ({ issueId }: { issueId: string }) => {
        const id = identifier(issueId);
        return (await issues()).find((row) => row.id === id) ?? null;
      };
      return {
        async scan({ scope, depth = 2 }: { scope: Scope; depth?: number }) {
          if (!['self', 'position', 'managed', 'workspace', 'host'].includes(scope) || ![1, 2].includes(depth))
            throw new Error('Invalid Doctor scope or depth.');
          return read(scope, depth);
        },
        issues,
        explain,
        async trace({ id }: { id: string }) {
          const ref = identifier(id);
          return (await issues()).filter(
            (row) => row.id === ref || row.entities.includes(ref) || row.evidence.includes(ref),
          );
        },
        async compare({ from, to }: { from: number; to: number }) {
          if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from > to)
            throw new Error('Expected an ordered time range.');
          const rows = await issues();
          const within = (time: number) => from <= time && time <= to;
          return {
            firstObserved: rows.filter((row) => within(row.firstObservedAt)).map((row) => row.id),
            lastObserved: rows.filter((row) => within(row.lastObservedAt)).map((row) => row.id),
          };
        },
        async recommend(input: { issueId: string }) {
          const row = await explain(input);
          if (!row) return null;
          const { action, requiredAuthority, verification } = row;
          return { action, requiredAuthority, verification };
        },
      };
    },
  };
  return namespace;
}
