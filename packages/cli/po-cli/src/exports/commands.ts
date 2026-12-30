/**
 * Commands Exports
 */

export { BaseCommand } from '../cli/commands/baseCommand';
export { DoctorCommand, type DoctorOutput } from '../cli/commands/doctor';
export { EmitMcpCommand } from '../cli/commands/emit-mcp';
export { ExplainCommand, explainMatrix, type MatrixExplanation } from '../cli/commands/explain';
export { InitCommand } from '../cli/commands/init';
export { SyncCommand, type SyncCommandOptions } from '../cli/commands/sync';
export { formatSyncResult, type SyncReport, type SyncResult } from '../composition/syncService';
