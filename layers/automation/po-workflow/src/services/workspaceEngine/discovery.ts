import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { PoWorkflowDefinitionSource } from '@agimon-ai/po-core/workflow';

import { parseYaml } from '../parseYaml';
import { resolve } from '../workflowHost/path';
import type { DiscoveryCall } from './type';

const MAX_DIRECTORY_DEPTH = 4;
const WORKFLOW_FILE_PATTERN = /\.workflow\.ya?ml$/;

export interface WorkflowSummary {
  /** Relative to the listed directory, or absolute for a workflow in a library source. */
  path: string;
  name: string;
  description: string;
  tags: string[];
  /** The library source a workflow kept beside the repository comes from. */
  source?: string;
}

export interface WorkflowTagSummary {
  count: number;
  tag: string;
}

export interface WorkflowListPagination {
  currentPage: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  pageSize: number;
  totalPages: number;
  totalWorkflows: number;
}

export interface WorkflowListResult {
  directory: string;
  filter?: string;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  page: number;
  pageSize: number;
  pagination: WorkflowListPagination;
  tagFilter?: string[];
  tags: WorkflowTagSummary[];
  total: number;
  totalPages: number;
  workflows: WorkflowSummary[];
  /** The library folders listed with the directory, so a caller knows where to add one. */
  sources?: readonly PoWorkflowDefinitionSource[];
}

interface WorkflowMetadata {
  name?: unknown;
  description?: unknown;
  tags?: unknown;
}

export interface ListWorkflowsOptions {
  page: number;
  pageSize: number;
  filter?: string;
  format: 'json' | 'text';
  tags?: string[];
  /** Library sources listed after the directory, each workflow by its absolute path. */
  library?: readonly PoWorkflowDefinitionSource[];
}

/** Workflow files under `directory`, relative to it, skipping hidden entries and symlinks. */
export async function findWorkflowPaths(
  runtime: DiscoveryCall,
  directory: string,
  relativeDirectory = '',
  depth = 0,
): Promise<string[]> {
  runtime.signal.throwIfAborted();
  const entries = await runtime.listDir(resolve(runtime.cwd, directory, relativeDirectory));
  runtime.signal.throwIfAborted();
  const paths: string[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const descend = entry.kind === 'directory' && depth < MAX_DIRECTORY_DEPTH;
    if (!descend && !(entry.kind === 'file' && WORKFLOW_FILE_PATTERN.test(entry.name))) continue;
    const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
    if (!descend) paths.push(relativePath);
    else {
      paths.push(...(await findWorkflowPaths(runtime, directory, relativePath, depth + 1)));
    }
  }

  return paths;
}

type SummaryFields = Pick<WorkflowSummary, 'name' | 'description' | 'tags'>;

/** Cache only derived fields in this workspace. Each caller still authorizes and reads its own files. */
export function makeSummaryReader() {
  const summaries = new Map<string, SummaryFields>();
  return async (runtime: DiscoveryCall, directory: string, path: string): Promise<WorkflowSummary> => {
    runtime.signal.throwIfAborted();
    const text = await runtime.readText(resolve(directory, path));
    runtime.signal.throwIfAborted();
    const key = sha256(text);
    let fields = summaries.get(key);
    if (!fields) {
      fields = parseSummary(text);
      if (summaries.size >= 128) summaries.delete(summaries.keys().next().value!);
      summaries.set(key, fields);
    }
    return { path, ...fields, tags: [...fields.tags] };
  };
}

function parseSummary(text: string): SummaryFields {
  const parsed = parseYaml(text) as WorkflowMetadata | null;
  const tags = Array.isArray(parsed?.tags)
    ? [
        ...new Set(
          parsed.tags
            .filter((tag): tag is string => typeof tag === 'string')
            .map((tag) => tag.trim().toLocaleLowerCase())
            .filter(Boolean),
        ),
      ].sort()
    : [];
  return {
    name: typeof parsed?.name === 'string' ? parsed.name : '',
    description: typeof parsed?.description === 'string' ? parsed.description : '',
    tags,
  };
}

/** A library folder's workflows. One it cannot read, such as an org set its starter left, lists none. */
async function librarySummaries(
  runtime: DiscoveryCall,
  entry: PoWorkflowDefinitionSource,
  readWorkflowSummary: ReturnType<typeof makeSummaryReader>,
): Promise<WorkflowSummary[]> {
  try {
    const paths = (await findWorkflowPaths(runtime, entry.directory)).sort();
    return await Promise.all(
      paths.map(async (path) => ({
        ...(await readWorkflowSummary(runtime, entry.directory, path)),
        path: `${entry.directory}/${path}`,
        source: entry.source,
      })),
    );
  } catch (error) {
    runtime.signal.throwIfAborted();
    if (!runtime.warnLibraryFailure) throw error;
    await runtime.warnLibraryFailure(entry.source, error instanceof Error ? error.name : 'UnknownError');
    runtime.signal.throwIfAborted();
    return [];
  }
}

export async function listWorkflows(
  runtime: DiscoveryCall,
  directory: string,
  options: Pick<ListWorkflowsOptions, 'filter' | 'library' | 'page' | 'pageSize' | 'tags'>,
  readWorkflowSummary: ReturnType<typeof makeSummaryReader>,
): Promise<WorkflowListResult> {
  const resolvedDirectory = resolve(runtime.cwd, directory);
  const library = options.library ?? [];
  const summaries = [
    ...(await Promise.all(
      (await findWorkflowPaths(runtime, resolvedDirectory))
        .sort()
        .map((path) => readWorkflowSummary(runtime, resolvedDirectory, path)),
    )),
    ...(await Promise.all(library.map((entry) => librarySummaries(runtime, entry, readWorkflowSummary)))).flat(),
  ];
  const normalizedFilter = options.filter?.trim().toLocaleLowerCase();
  const textFiltered = normalizedFilter
    ? summaries.filter(({ path, name, description, tags }) =>
        `${path}\n${name}\n${description}\n${tags.join('\n')}`.toLocaleLowerCase().includes(normalizedFilter),
      )
    : summaries;
  const tagFilter = [
    ...new Set(options.tags?.map((tag) => tag.trim().toLocaleLowerCase()).filter(Boolean) ?? []),
  ].sort();
  const filtered =
    tagFilter.length > 0
      ? textFiltered.filter((workflow) => tagFilter.every((tag) => workflow.tags.includes(tag)))
      : textFiltered;
  const tagCounts = new Map<string, number>();
  for (const workflow of filtered) {
    for (const tag of workflow.tags) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }
  const tags = [...tagCounts.entries()]
    .map(([tag, count]) => ({ count, tag }))
    .sort((left, right) => left.tag.localeCompare(right.tag));
  const start = (options.page - 1) * options.pageSize;
  const total = filtered.length;
  const totalPages = Math.ceil(total / options.pageSize);
  const hasNextPage = options.page < totalPages;
  const hasPreviousPage = options.page > 1 && total > 0;

  return {
    directory: resolvedDirectory,
    ...(normalizedFilter ? { filter: options.filter?.trim() } : {}),
    hasNextPage,
    hasPreviousPage,
    page: options.page,
    pageSize: options.pageSize,
    pagination: {
      currentPage: options.page,
      hasNextPage,
      hasPreviousPage,
      pageSize: options.pageSize,
      totalPages,
      totalWorkflows: total,
    },
    ...(tagFilter.length > 0 ? { tagFilter } : {}),
    ...(library.length > 0 ? { sources: library } : {}),
    tags,
    total,
    totalPages,
    workflows: filtered.slice(start, start + options.pageSize),
  };
}
