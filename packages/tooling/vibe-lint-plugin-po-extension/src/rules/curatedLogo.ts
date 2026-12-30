import fs from 'node:fs';
import path from 'node:path';

import type { SyncRuleDefinition } from '@agimon-ai/po-lint';

type Member = { root: string; logo?: unknown; files?: unknown };

/** Shared by release generation and manifest preflight. Never follow package links into unpublished files. */
export function pluginLogo(packageRoot: string, logo: string): string {
  const root = fs.realpathSync(packageRoot);
  const file = path.resolve(root, logo);
  if (path.isAbsolute(logo) || !file.startsWith(root + path.sep) || fs.realpathSync(file) !== file)
    throw new Error('Plugin logo is outside its package or linked: ' + logo);
  const ext = path.extname(file).toLowerCase();
  if (ext !== '.svg' && ext !== '.png') throw new Error('Plugin logo must be an .svg or .png file: ' + logo);
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 32768) throw new Error('Plugin logo is not a file or is over 32 KB: ' + logo);
  const bytes = fs.readFileSync(file);
  const png = ext === '.png';
  if (
    png
      ? bytes.length < 33 || bytes.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452'
      : !/^\s*(?:<\?xml[^>]*>\s*)?<svg(?:\s|\/?>)/u.test(bytes.toString())
  )
    throw new Error('Invalid logo image: ' + logo);
  return 'data:image/' + (png ? 'png' : 'svg+xml') + ';base64,' + bytes.toString('base64');
}

export function curatedLogo(members: Member[]): string {
  const owners = members.filter((member) => member.logo !== undefined);
  const owner = owners[0];
  if (owners.length !== 1 || !owner || typeof owner.logo !== 'string' || !owner.logo)
    throw new Error('Declare exactly one poPlugin.logo per curated card');
  const logo = owner.logo.replace(/^\.\//u, '');
  const image = pluginLogo(owner.root, logo);
  if (
    !Array.isArray(owner.files) ||
    !owner.files.some(
      (item) =>
        typeof item === 'string' &&
        [logo, path.posix.dirname(logo)].includes(item.replace(/^\.\//u, '').replace(/\/$/u, '')),
    )
  )
    throw new Error('Include ' + logo + ' in package.json files');
  return image;
}

export const poCuratedLogo: SyncRuleDefinition = {
  preflight: true,
  rule: 'Curated cards ship exactly one package-owned PNG or SVG logo',
  rationale: 'Catalog clients need a small, package-contained image before installing the package.',
  check(file) {
    if (path.basename(file) !== 'package.json') return null;
    const root = path.resolve(path.dirname(file), '../../..');
    const catalog = path.join(root, 'scripts/po-plugin-catalog.json');
    if (!fs.existsSync(catalog)) return null;
    try {
      const read = (filePath: string) => JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const manifest = read(file);
      const card = read(catalog).layers.find((layer: { packages: { name: string }[] }) =>
        layer.packages.some((member) => member.name === manifest.name),
      );
      if (!card) return null;
      const names = new Set(card.packages.map((member: { name: string }) => member.name));
      const members: Member[] = [];
      for (const relative of fs.globSync(['layers/*/*/package.json', 'packages/*/*/package.json'], { cwd: root })) {
        const sibling = path.join(root, relative);
        const pkg = read(sibling);
        if (names.has(pkg.name))
          members.push({ root: path.dirname(sibling), logo: pkg.poPlugin?.logo, files: pkg.files });
      }
      curatedLogo(members);
      return null;
    } catch (error) {
      return String(error);
    }
  },
};
