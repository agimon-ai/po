export declare const PACKAGE_CATALOG_VERSION: 1;
export declare const PACKAGE_CATALOG_FILE: 'index.json';

export interface CatalogPackage {
  name: string;
  version: string;
  root: string;
  /** Listed in the catalogue's `install`: a default, minor or layer package. */
  feature: boolean;
  author?: unknown;
  files: string[];
  /** `poPlugin.logo` from the package's manifest: a path to an .svg or .png inside the package. */
  logo?: string;
  dependencies: string[];
}

export interface PackageCatalogEntry {
  archive?: string;
  version: string;
  dependencies: string[];
}

export interface PackageCatalog {
  version: typeof PACKAGE_CATALOG_VERSION;
  packages: Record<string, PackageCatalogEntry>;
  install: string[];
  pluginCatalog: import('@agimon-ai/po-core/apiContracts').PluginCatalog;
}

/** Reads a package's logo file as a `data:` URI; throws when it is outside the package, not .svg/.png, or over 32 KB. */
export declare function pluginLogo(packageRoot: string, logo: string): string;

export declare function archiveFilename(entry: Pick<CatalogPackage, 'name' | 'version'>): string;

export declare function catalogPackages(root: string, options?: { target?: string }): CatalogPackage[];

export declare function writePackageCatalog(options: {
  root: string;
  outDir: string;
  target?: string;
  archives?: boolean;
  /** Copy retained candidate tarballs and compute curated pins directly from this directory without repacking. */
  tarballDir?: string;
  /** Use npm integrity for published versions. With localIntegrity, only E404 falls back to packing. */
  registryIntegrity?: boolean;
  /** Hash local release tarballs before their versions exist on the registry. */
  localIntegrity?: boolean;
  /** Catalogue file name inside `outDir`. Defaults to `index.json`. */
  file?: string;
}): PackageCatalog;

export declare function catalogMetadata(
  entries: Pick<CatalogPackage, 'name' | 'root' | 'author'>[],
): Pick<PackageCatalog['pluginCatalog']['layers'][number], 'developer' | 'skills' | 'tools'>;
export declare function curatedLogo(entries: Pick<CatalogPackage, 'root' | 'logo' | 'files'>[]): string;
