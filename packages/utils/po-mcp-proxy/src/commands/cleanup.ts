/**
 * Cleanup Command
 *
 * Reaps orphaned and stale mcp-proxy HTTP runtimes: stdio-http-managed runtimes that
 * are still alive but no longer referenced by any live bridge, plus runtime state files
 * left behind by runtimes that have exited. Runtimes still tracked by a live
 * process-registry entry are never touched, and manual runtimes are reported but never
 * auto-stopped.
 */

import { Command } from 'commander';

import { type ProxyHostService, requireProxyHost } from '../host';
import { RuntimeStateService, StopServerService } from '../services';
import { hasBridges, resource } from '../services/registry';
import { probeRuntimeHealth } from './http-runtime';

const STDIO_HTTP_MANAGED_LIFECYCLE = 'stdio-http-managed';

interface CleanupCommandOptions {
  dryRun: boolean;
  json: boolean;
}

export interface RuntimeCleanupAction {
  serverId: string;
  host: string;
  port: number;
  reason: string;
}

export interface RuntimeCleanupReport {
  stopped: RuntimeCleanupAction[];
  removedFiles: RuntimeCleanupAction[];
  kept: RuntimeCleanupAction[];
}

export interface RuntimeReaperDeps {
  runtimeStateService: RuntimeStateService;
  host: ProxyHostService;
  stopServerService: Pick<StopServerService, 'stop'>;
  probe?: (host: string, port: number) => Promise<boolean>;
  dryRun?: boolean;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Reap orphaned/stale runtimes. Runtimes still tracked by a live process-registry entry
 * are never considered. Among the rest: unreachable ones have their state file removed;
 * alive stdio-http-managed runtimes with zero live bridges are stopped; manual runtimes
 * are reported only.
 */
export async function reapRuntimes(deps: RuntimeReaperDeps): Promise<RuntimeCleanupReport> {
  const probe =
    deps.probe ?? (async (host: string, port: number): Promise<boolean> => (await probeRuntimeHealth(host, port)).ok);
  const report: RuntimeCleanupReport = { stopped: [], removedFiles: [], kept: [] };

  const candidates = await deps.runtimeStateService.listOrphans(new Set());
  for (const record of candidates) {
    if (
      record.resourceKey &&
      record.processLeaseId &&
      (
        await deps.host.registry.request('process/status', {
          ...resource(record.resourceKey),
          leaseId: record.processLeaseId,
        })
      ).alive
    )
      continue;
    const action: RuntimeCleanupAction = {
      serverId: record.serverId,
      host: record.host,
      port: record.port,
      reason: '',
    };

    if (!(await probe(record.host, record.port))) {
      action.reason = 'unreachable runtime; removed stale state file';
      if (!deps.dryRun) {
        await deps.runtimeStateService.remove(record.serverId);
      }
      report.removedFiles.push(action);
      continue;
    }

    if (record.runtimeLifecycle !== STDIO_HTTP_MANAGED_LIFECYCLE) {
      action.reason = 'manual runtime; left untouched';
      report.kept.push(action);
      continue;
    }

    const bridges = await hasBridges(deps.host, record.serverId);
    if (bridges) {
      action.reason = `managed runtime with live bridges; kept`;
      report.kept.push(action);
      continue;
    }

    action.reason = 'orphaned stdio-http-managed runtime (no live bridges); stopped';
    if (!deps.dryRun) {
      try {
        await deps.stopServerService.stop({ serverId: record.serverId, force: true });
      } catch (error) {
        action.reason = `failed to stop orphaned runtime: ${toErrorMessage(error)}`;
        report.kept.push(action);
        continue;
      }
      try {
        await deps.runtimeStateService.remove(record.serverId);
      } catch (error) {
        action.reason += '; failed to remove runtime state: ' + toErrorMessage(error);
      }
    }
    report.stopped.push(action);
  }

  return report;
}

function printReport(report: RuntimeCleanupReport, dryRun: boolean): void {
  const stopVerb = dryRun ? 'Would stop' : 'Stopped';
  for (const item of report.stopped) {
    console.log(`${stopVerb} orphaned runtime '${item.serverId}' (http://${item.host}:${item.port}) — ${item.reason}`);
  }

  const removeVerb = dryRun ? 'Would remove' : 'Removed';
  for (const item of report.removedFiles) {
    console.log(`${removeVerb} stale state for '${item.serverId}' (http://${item.host}:${item.port})`);
  }

  for (const item of report.kept) {
    console.log(`Kept '${item.serverId}' (http://${item.host}:${item.port}) — ${item.reason}`);
  }

  console.log(
    `Summary: ${report.stopped.length} stopped, ${report.removedFiles.length} stale file(s), ${report.kept.length} kept.`,
  );
}

/**
 * Reap orphaned/stale mcp-proxy HTTP runtimes and their leftover state files.
 */
export function createCleanupCommand(host?: ProxyHostService): Command {
  return new Command('cleanup')
    .description('Reap orphaned/stale mcp-proxy HTTP runtimes and their leftover state files')
    .option('-n, --dry-run', 'Report what would be done without stopping or removing anything', false)
    .option('-j, --json', 'Output as JSON', false)
    .action(async (options: CleanupCommandOptions): Promise<void> => {
      try {
        const runtimeStateService = new RuntimeStateService(undefined, undefined, host);
        const report = await reapRuntimes({
          runtimeStateService,
          host: requireProxyHost(host),
          stopServerService: new StopServerService(runtimeStateService),
          dryRun: options.dryRun,
        });

        if (options.json) {
          console.log(JSON.stringify({ dryRun: options.dryRun, ...report }, null, 2));
          return;
        }

        printReport(report, options.dryRun);
      } catch (error) {
        const message = `Error executing cleanup: ${toErrorMessage(error)}`;
        if (options.json) {
          console.log(JSON.stringify({ ok: false, error: message }, null, 2));
        } else {
          console.error(message);
        }
        requireProxyHost(host).process.exit(1);
      }
    });
}

export const cleanupCommand = createCleanupCommand();
