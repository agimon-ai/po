import { getOrThrow } from '@agimon-ai/po-core/platform';

import { PO_RUN_CONFIG_KEYS, RENAMED_RUN_CONFIG_KEYS } from '../../schemas/runConfig';
import type { WorkflowCatalogReaderDeps } from '../webWorkflowCatalog';
import { readWorkflowCatalog, summarizeWorkflow } from '../WorkflowCatalogService';
import { diagnoseWorkflow } from '../WorkflowDoctorService';
import { WorkflowParserService } from '../WorkflowParserService';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { summarizeSelectionWarnings } from '../workflowSelection';

/**
 * Connect the pure catalog projection service to the workflow engine and filesystem.
 *
 * A workflow that parses can still be one Po would fail mid-run, such as
 * a step whose runConfig misspells `preset`. The engine's doctor, told the
 * keys Po reads, finds those; its errors mark the workflow as one that
 * cannot launch, in the catalog and at every launch, rather than at the step.
 */
export function defaultCatalogDeps(runtime: WorkflowRuntimeContext): WorkflowCatalogReaderDeps {
  const parser = new WorkflowParserService(runtime);
  return {
    list: (directory) => readWorkflowCatalog(directory, runtime),
    summarize: async (workflowPath, definition, selection) => {
      const detail = await summarizeWorkflow(
        workflowPath,
        async (target) => (definition ? structuredClone(definition) : parser.parseWorkflowFile(target)),
        selection,
      );
      if (detail.error !== undefined) return detail;
      const diagnostics = (
        await diagnoseWorkflow(
          workflowPath,
          { runtime, selection, runConfigKeys: PO_RUN_CONFIG_KEYS, renamedRunConfigKeys: RENAMED_RUN_CONFIG_KEYS },
          definition,
        )
      ).diagnostics;
      const warnings = summarizeSelectionWarnings(
        diagnostics.flatMap(({ code }) =>
          code === 'WORKFLOW_INACTIVE_CONFIG'
            ? [{ code, resolution: 'ignored-inactive' }]
            : code === 'WORKFLOW_CHOICE_FALLBACK'
              ? [{ code, resolution: detail.choices?.includes('default') ? 'default' : 'inherited' }]
              : [],
        ),
      );
      const errors = diagnostics.filter((diagnostic) => diagnostic.level === 'error');
      if (errors.length === 0) return warnings.length ? { ...detail, warnings } : detail;
      return {
        ...detail,
        error: errors
          .map((diagnostic) =>
            diagnostic.location === undefined ? diagnostic.message : `${diagnostic.location}: ${diagnostic.message}`,
          )
          .join('\n'),
      };
    },
    stamp: async (workflowPath) => {
      try {
        const stats = getOrThrow(await runtime.fs.fileInfo(workflowPath, runtime.ioContext));
        return { size: stats.size, modifiedAt: stats.mtimeMs };
      } catch {
        return undefined;
      }
    },
  };
}
