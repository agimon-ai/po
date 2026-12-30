import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { BACKGROUND_CONTEXT, writeFileAtomic, type FileSystem } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { StyleSystemConfigLoader } from '@agimon-ai/po-style-system-tooling';
import { Value } from 'typebox/value';

import { StyleRuleProposalStaleError } from '../../dataTypes/StyleRuleProposalStaleError';
import { createDesignCheckFiles } from '../designOperations/shared';
import type { StyleSystemPath } from '../stylePath';
import { createReadOnlyStyleSystemHost, StyleSystemCatalogService } from '../styleSystemCatalog';
import { RuleRequest, StyleRule, StyleRuleProposal } from './type';

const config = 'style-system.config.yaml';
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid style rule proposal or unsupported YAML layout.');
}

// Insert one quoted JSON (YAML flow) rule in a block mapping. Keep comments, byte order
// and surrounding YAML untouched. Never interpret a caller's diff as a write program.
function insertion(before: string, target: string, rule: StyleRule, preset?: string) {
  const lines = before.split('\n');
  let at = 0,
    end = lines.length,
    indent = '';
  const added: string[] = [];
  for (const key of [...(preset ? ['presets', preset] : []), 'subsystem', 'review', 'rubric']) {
    const index = lines.findIndex((line, i) => i >= at && i < end && line.startsWith(indent + key + ':'));
    if (index < 0) {
      check(!preset || indent.length >= 4);
      added.push(indent + key + ':');
    } else {
      check(!added.length && /^(?:\s*#.*)?$/.test(lines[index].slice(indent.length + key.length + 1).trim()));
      at = index + 1;
      for (let i = at; i < end; i++)
        if (lines[i].trim() && !lines[i].trimStart().startsWith('#') && !lines[i].startsWith(indent + ' ')) {
          end = i;
          break;
        }
    }
    indent += '  ';
  }
  added.push(indent + '- ' + JSON.stringify(rule));
  check(at < lines.length);
  const after = [...lines.slice(0, at), ...added, ...lines.slice(at)].join('\n');
  const head = '--- a/' + target + '\n+++ b/' + target + '\n@@ -';
  const label = ' @@ subsystem.review.rubric' + (preset ? ' preset:' + preset : '') + '\n';
  const point = at + ',0',
    span = at + 1 + ',' + added.length;
  const diff = (sign: string) =>
    head +
    (sign === '+' ? point + ' +' + span : span + ' +' + point) +
    label +
    added.map((line) => sign + line + '\n').join('');
  return { after, patch: diff('+'), reversalPatch: diff('-') };
}

export function createStoryRuleProposal({
  fs,
  path,
  checkoutRoot,
  lookup,
}: {
  fs: FileSystem;
  path: StyleSystemPath;
  checkoutRoot: string;
  lookup?: (proposalId: string) => Promise<unknown>;
}) {
  const files = createDesignCheckFiles(fs, new AbortController().signal);
  async function read(target: string, expected?: string) {
    check(
      /^(?:[^/\\:]+\/)*style-system\.config\.yaml$/.test(target) &&
        !target.split('/').some((s) => s === '.' || s === '..'),
    );
    const root = await files.realpath(checkoutRoot),
      file = path.join(root, target);
    check((await files.realpath(file)) === file);
    const bytes = await files.readFile(file);
    const hash = sha256(bytes);
    if (expected && expected !== hash) throw new StyleRuleProposalStaleError();
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    check(!text.includes('\r'));
    return { file, root, hash, text };
  }
  async function impact(root: string, file: string, before: string, after: string, rule: StyleRule, preset?: string) {
    const host = createReadOnlyStyleSystemHost(files, path);
    const loader = (text: string) =>
      new StyleSystemConfigLoader(
        root,
        {
          realpath: (p) => files.realpath(p),
          readFile: async (p) => (p === file ? text : files.readFile(p, 'utf8')),
          readdir: async (p) => (await files.readdir(p, { withFileTypes: true })).map((e) => e.name),
        },
        host,
      );
    const old = loader(before),
      next = loader(after);
    check(Boolean(preset) === (file === path.join(root, config)));
    let directories = [path.dirname(file)];
    if (preset) {
      const view = await new StyleSystemCatalogService(root, files, undefined, { path, host }).read();
      check(!view.truncated && !view.diagnostics.length);
      directories = view.projects
        .filter((p) => p.provenance.presets.includes(preset))
        .map((p) => path.join(root, p.appPath));
    }
    const affected = new Set<string>();
    for (const dir of directories) {
      const a = (await old.resolveProject(dir)).config.subsystem;
      const b = (await next.resolveProject(dir)).config.subsystem;
      if (preset && Value.Equal(a, b)) continue;
      const existing = a?.review?.rubric ?? [];
      check(!existing.some((item) => item.id === rule.id));
      check(Value.Equal(b, { ...a, review: { ...a?.review, rubric: [rule, ...existing] } }));
      affected.add(b?.id ?? path.relative(root, dir));
    }
    check(affected.size);
    return [...affected].sort();
  }
  // Called by the person-request handler with the owning path and evidence from the review ledger.
  async function build(request: unknown) {
    check(Value.Check(RuleRequest, request));
    const { projectPath, preset, rule, findingIds, reviewIds, frameIds } = structuredClone(request);
    const targetPath = preset ? config : projectPath + '/' + config;
    const { file, root, text, hash } = await read(targetPath);
    const { patch, reversalPatch, after } = insertion(text, targetPath, rule, preset);
    const affectedSubsystems = await impact(root, file, text, after, rule, preset);
    const proposalId = sha256(JSON.stringify([root, targetPath, hash, patch, findingIds, reviewIds, frameIds]));
    const input = {
      proposalId,
      mode: 'apply',
      targetPath,
      beforeSha256: hash,
      patch,
      reversalPatch,
      affectedSubsystems,
      supportingFindingIds: findingIds,
    };
    check(Value.Check(StyleRuleProposal, input));
    return { findingIds, reviewIds, frameIds, input };
  }
  async function prepare(value: unknown) {
    check(Value.Check(StyleRuleProposal, value));
    const input = structuredClone(value);
    const { targetPath, patch, reversalPatch, mode } = input;
    // The saved person request is authoritative, not the assistant's copy of the diff or evidence.
    const saved = await lookup?.(input.proposalId);
    check(Value.Check(StyleRuleProposal, saved) && saved.mode === 'apply');
    check(Value.Equal(saved, { ...input, mode: 'apply', beforeSha256: saved.beforeSha256 }));
    const { root, file, text } = await read(targetPath, input.beforeSha256);
    const lines = patch.trimEnd().split('\n');
    const header = /^@@ -(\d+),0 \+\d+,\d+ @@ subsystem\.review\.rubric(?: preset:([a-zA-Z0-9_-]+))?$/.exec(lines[2]);
    check(header && lines.length >= 4 && lines.length <= 7);
    const preset = header[2];
    const rule: unknown = JSON.parse(lines.at(-1)!.replace(/^\+ +- /, ''));
    check(Value.Check(StyleRule, rule));
    const current = text.split('\n');
    if (mode === 'revert') current.splice(Number(header[1]), lines.length - 3);
    const before = current.join('\n');
    check(sha256(before) === saved.beforeSha256);
    const generated = insertion(before, targetPath, rule, preset);
    check(generated.patch === patch && generated.reversalPatch === reversalPatch);
    check(mode === 'apply' || generated.after === text);
    const affected = await impact(root, file, before, generated.after, rule, preset);
    check(Value.Equal(affected, input.affectedSubsystems));
    return { input, file, output: mode === 'apply' ? generated.after : before };
  }
  const policy: PoApprovalPolicy = {
    requirement: 'human',
    async resolve(args) {
      check(args.length === 1);
      return [(await prepare(args[0])).input];
    },
    conflictKey(value) {
      const { targetPath, proposalId } = value as StyleRuleProposal;
      return 'style-rule:' + targetPath + '#' + proposalId;
    },
    describe(value) {
      const p = value as StyleRuleProposal;
      return {
        source: 'Story review',
        title: p.mode === 'apply' ? 'Apply style rule' : 'Revert style rule',
        summary: 'Change review criteria in ' + p.targetPath + '. No visual target or implementation approval.',
        details: [
          { label: 'Affected subsystems', value: p.affectedSubsystems.join(', ') },
          { label: 'Supporting findings', value: p.supportingFindingIds.join(', ') },
          { label: 'Current SHA-256', value: p.beforeSha256 },
          { label: 'Change', value: p.mode === 'apply' ? p.patch : p.reversalPatch },
        ],
      };
    },
  };
  async function execute(value: unknown, approvedCall?: PoCodemodeRun['approvedCall']) {
    if (!approvedCall?.approvalId) throw new Error('Human approval required for a style rule change.');
    const { input, file, output } = await prepare(value);
    await read(input.targetPath, input.beforeSha256);
    await writeFileAtomic(fs, file, output, BACKGROUND_CONTEXT, path);
    const afterSha256 = sha256(output);
    return {
      proposalId: input.proposalId,
      afterSha256,
      rollback: { ...input, mode: input.mode === 'apply' ? 'revert' : 'apply', beforeSha256: afterSha256 },
    };
  }
  return { build, policy, execute };
}
