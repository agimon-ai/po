export interface StageConfig {
  name: string;
  durable_objects: { bindings: Array<{ name: string; class_name: string; script_name?: string }> };
  containers?: Array<{ images?: Record<string, { dockerfile: string }> }>;
  [key: string]: unknown;
}
export interface BuildOptions {
  root: string;
  stage: string;
  config: StageConfig;
  entries: { gateway: string; objects: string; spreadsheets: string; worker?: string };
  browserEntries?: Record<string, string>;
  publicAssets?: Record<string, string>;
  plugins?: readonly string[];
}
export declare function buildCloudflare(options: BuildOptions): Promise<void>;
