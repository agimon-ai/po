import { useT, type WebTemplateRailActions, type WebTemplateRailDirectoryListing } from '@agimon-ai/po-core/web';
import { Button, ChevronUpIcon, OptionRow } from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

function folderName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1) || path;
}

/** Walks the server's folders inline: up, into a child, or pick the current folder. */
export function AdvancedFolderBrowser({
  start,
  listDirectory,
  onSelect,
}: {
  /** Folder to open first; home when absent. */
  start?: string;
  listDirectory: WebTemplateRailActions['listDirectory'];
  onSelect: (path: string) => void;
}) {
  const t = useT();
  const [target, setTarget] = useState(start);
  const [listing, setListing] = useState<WebTemplateRailDirectoryListing | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let stale = false;
    void listDirectory(target).then((result) => {
      if (stale) return;
      if ('error' in result) setError(result.error);
      else {
        setError('');
        setListing(result);
      }
    });
    return () => {
      stale = true;
    };
  }, [target, listDirectory]);

  return (
    <div data-testid="folder-browser" className="flex flex-col gap-1 rounded border border-po-border bg-po-deep p-1">
      <div className="flex items-center gap-1 px-1">
        <Button
          variant="ghost"
          size="icon"
          data-testid="folder-browser-up"
          title={t('templateAdvanced.folderBrowser.parent', 'parent folder')}
          aria-label={t('templateAdvanced.folderBrowser.parent', 'parent folder')}
          disabled={listing?.parent === undefined}
          onClick={() => listing?.parent !== undefined && setTarget(listing.parent)}
        >
          <ChevronUpIcon className="h-3 w-3" />
        </Button>
        <span className="min-w-0 flex-1 truncate text-sm text-po-dim" title={listing?.path}>
          {listing?.path ?? t('templateAdvanced.folderBrowser.loading', 'loading…')}
        </span>
        <Button
          variant="outline"
          size="xs"
          data-testid="folder-browser-select"
          disabled={listing === null}
          onClick={() => listing !== null && onSelect(listing.path)}
        >
          {t('templateAdvanced.folderBrowser.select', 'use this folder')}
        </Button>
      </div>
      {error ? <p className="px-2 py-1 text-sm text-po-red">{error}</p> : null}
      <div
        role="listbox"
        aria-label={t('templateAdvanced.folderBrowser.folders', 'folders')}
        className="max-h-40 overflow-y-auto"
      >
        {listing !== null && listing.directories.length === 0 ? (
          <p className="px-2 py-1 text-sm text-po-dim">
            {t('templateAdvanced.folderBrowser.empty', 'no folders here')}
          </p>
        ) : null}
        {listing?.directories.map((directory) => (
          <OptionRow
            key={directory}
            density="compact"
            data-testid="folder-browser-entry"
            onClick={() => setTarget(directory)}
            className="w-full px-2.5 py-1 "
          >
            {folderName(directory)}
          </OptionRow>
        ))}
      </div>
    </div>
  );
}
