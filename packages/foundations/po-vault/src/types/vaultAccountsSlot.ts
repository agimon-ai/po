/** Vault supplies the browse selection. Only the host can bind an originating workspace and its MCP routes. */
export interface VaultAccountsSlotProps {
  readonly environmentId: string;
  readonly environmentLabel: string;
  readonly query: string;
  readonly workspace: { id: string; label: string };
  readCatalog(): Promise<Response>;
  authorize(serverName: string, expectedPluginOwner?: { pluginId: string; pluginName: string }): Promise<Response>;
  readAuthorization(flowId: string): Promise<Response>;
  cancelAuthorization(flowId: string): Promise<Response>;
}
