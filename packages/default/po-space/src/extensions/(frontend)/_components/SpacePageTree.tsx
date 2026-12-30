import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
  Input,
  PlusIcon,
  SearchIcon,
} from '@agimon-ai/po-web-components';
import { type KeyboardEvent, useMemo, useState } from 'react';

import { filterPageTree, flattenVisiblePageNodes, type SpacePageNode } from '../_lib/spacePages';

export interface SpacePageTreeProps {
  readonly nodes: readonly SpacePageNode[];
  readonly selectedPath?: string;
  readonly dirtyPaths?: ReadonlySet<string>;
  readonly canWrite: boolean;
  readonly creating?: boolean;
  readonly filter: string;
  readonly onFilterChange: (next: string) => void;
  readonly onSelectPage: (path: string) => void;
  readonly onCreatePage: (parentFolder?: string) => void;
  readonly onFromTemplate?: () => void;
  readonly error?: string;
  readonly onRetry?: () => void;
}

export function SpacePageTree({
  nodes,
  selectedPath,
  dirtyPaths,
  canWrite,
  creating,
  filter,
  onFilterChange,
  onSelectPage,
  onCreatePage,
  onFromTemplate,
  error,
  onRetry,
}: SpacePageTreeProps) {
  const t = useT();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const filtering = filter.trim().length > 0;
  const hasNodes = nodes.length > 0;

  const filteredNodes = useMemo(() => filterPageTree(nodes, filter), [nodes, filter]);
  const visible = useMemo(
    () => flattenVisiblePageNodes(filteredNodes, expanded, filtering),
    [filteredNodes, expanded, filtering],
  );

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>, index: number, node: SpacePageNode) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const nextRow =
        event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[data-space-tree-row="true"]')[index + 1];
      nextRow?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prevRow =
        event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[data-space-tree-row="true"]')[index - 1];
      prevRow?.focus();
    } else if (event.key === 'ArrowRight' && node.children.length > 0 && !expanded.has(node.id)) {
      event.preventDefault();
      toggleExpand(node.id);
    } else if (event.key === 'ArrowLeft' && node.children.length > 0 && expanded.has(node.id)) {
      event.preventDefault();
      toggleExpand(node.id);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (node.kind === 'folder') toggleExpand(node.id);
      else onSelectPage(node.path);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-po-panel/50" data-testid="space-page-tree">
      {hasNodes ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-po-border-soft p-2.5">
          <div className="relative min-w-0 flex-1">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-po-dim"
            />
            <Input
              value={filter}
              onChange={(event) => onFilterChange(event.target.value)}
              placeholder={t('space.ui.filterPages', 'Filter pages...')}
              aria-label={t('space.ui.filterPages', 'Filter pages...')}
              data-testid="space-page-filter"
              className="h-8 pl-8 text-xs"
            />
          </div>
          {canWrite ? (
            <Button
              variant="outline"
              size="sm"
              className="size-8 shrink-0 px-0"
              disabled={creating}
              aria-label={creating ? t('space.pages.creating', 'Creating page...') : t('space.ui.newPage', 'New page')}
              title={creating ? t('space.pages.creating', 'Creating page...') : t('space.ui.newPage', 'New page')}
              data-testid="space-new-page-btn"
              onClick={() => onCreatePage(undefined)}
            >
              <PlusIcon aria-hidden className="size-3.5" />
            </Button>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          data-testid="space-page-tree-error"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-po-edge-red bg-po-tint-red px-3 py-2 text-xs text-po-red"
        >
          <span className="min-w-0 truncate">{error}</span>
          {onRetry ? (
            <Button variant="ghost" size="sm" onClick={onRetry}>
              {t('space.ui.tryAgain', 'Try again')}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div
        role="tree"
        aria-label={t('space.pages.treeLabel', 'Pages')}
        className="min-h-0 flex-1 overflow-y-auto px-2 py-2"
      >
        {visible.length === 0 && !error ? (
          <p className="px-2 py-6 text-center text-xs text-po-dim" data-testid="space-page-tree-empty">
            {filtering ? t('space.pages.noMatches', 'No matching pages.') : t('space.pages.emptyTree', 'No pages yet.')}
          </p>
        ) : (
          <div className="space-y-0.5">
            {visible.map(({ node, depth }, index) => {
              const isSelected = node.kind !== 'folder' && node.path === selectedPath;
              const isExpanded = filtering || expanded.has(node.id);
              const isDirty = node.kind !== 'folder' && dirtyPaths?.has(node.path);
              const subpageFolder = node.kind === 'folder' ? node.path : node.folderPath;

              return (
                <div
                  key={node.id}
                  role="treeitem"
                  aria-selected={isSelected}
                  aria-expanded={node.children.length > 0 ? isExpanded : undefined}
                  tabIndex={0}
                  data-space-tree-row="true"
                  data-file-path={node.path}
                  data-testid={`space-tree-node-${node.path}`}
                  onKeyDown={(event) => handleKeyDown(event, index, node)}
                  onClick={() => {
                    if (node.kind === 'folder') toggleExpand(node.id);
                    else onSelectPage(node.path);
                  }}
                  style={{ paddingLeft: `${depth * 14 + 6}px` }}
                  className={`group flex cursor-pointer items-center gap-1 rounded-md py-1.5 pr-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-po-edge-green ${
                    isSelected
                      ? 'bg-po-selected/10 font-medium text-po-hi'
                      : 'text-po-text hover:bg-po-panel/60 hover:text-po-hi'
                  }`}
                >
                  {node.children.length > 0 ? (
                    <button
                      type="button"
                      aria-label={
                        isExpanded
                          ? t('space.pages.collapse', 'Collapse {title}', { title: node.title })
                          : t('space.pages.expand', 'Expand {title}', { title: node.title })
                      }
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleExpand(node.id);
                      }}
                      className="flex size-5 shrink-0 items-center justify-center rounded text-po-dim hover:bg-po-bg hover:text-po-hi"
                    >
                      {isExpanded ? (
                        <ChevronDownIcon aria-hidden className="size-3.5" />
                      ) : (
                        <ChevronRightIcon aria-hidden className="size-3.5" />
                      )}
                    </button>
                  ) : (
                    <span className="size-5 shrink-0" />
                  )}

                  {node.kind === 'folder' ? (
                    <FolderIcon aria-hidden className="size-3.5 shrink-0 text-po-dim" />
                  ) : (
                    <FileIcon
                      aria-hidden
                      className={`size-3.5 shrink-0 ${node.kind === 'page' ? 'text-po-green' : 'text-po-dim'}`}
                    />
                  )}

                  <span className="min-w-0 flex-1 truncate">{node.title}</span>

                  {isDirty ? (
                    <span
                      className="size-1.5 shrink-0 rounded-full bg-po-yellow"
                      title={t('space.pages.unsaved', 'Unsaved changes')}
                    />
                  ) : null}

                  {canWrite && node.canAddSubpage ? (
                    <button
                      type="button"
                      aria-label={t('space.pages.addSubpage', 'Add subpage under {title}', { title: node.title })}
                      title={t('space.pages.addSubpage', 'Add subpage under {title}', { title: node.title })}
                      data-testid={`space-add-subpage-${node.path}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (node.children.length > 0 && !expanded.has(node.id)) toggleExpand(node.id);
                        onCreatePage(subpageFolder ?? node.path.replace(/\.md$/iu, ''));
                      }}
                      className="flex size-5 shrink-0 items-center justify-center rounded text-po-dim opacity-0 transition-opacity hover:bg-po-bg hover:text-po-hi focus-visible:opacity-100 group-hover:opacity-100"
                    >
                      <PlusIcon aria-hidden className="size-3.5" />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {canWrite && onFromTemplate ? (
        <div className="shrink-0 border-t border-po-border-soft p-2">
          <Button
            variant="ghost"
            size="sm"
            className="w-full justify-start text-xs text-po-dim hover:text-po-hi"
            data-testid="space-from-template-btn"
            onClick={onFromTemplate}
          >
            {t('space.ui.fromTemplateEllipsis', 'From template...')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
