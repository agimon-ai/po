import { z } from 'zod';

export const bundlerKeySchema = z.enum(['vite-react', 'vite-react-native']);
export type ChildBundlerKey = z.infer<typeof bundlerKeySchema>;

const renderOptions = z.object({
  componentPath: z.string().min(1),
  storyName: z.string().min(1),
  appPath: z.string().min(1),
  args: z.record(z.string(), z.unknown()).optional(),
  themePath: z.string().optional(),
  darkMode: z.boolean().optional(),
  cssFiles: z.array(z.string()).optional(),
  rootComponent: z.string().optional(),
  unistylesConfig: z.string().optional(),
});
const id = z.number().int().positive();
export const childRequestSchema = z.discriminatedUnion('method', [
  z.object({
    id,
    method: z.literal('initialize'),
    params: z.object({ bundler: bundlerKeySchema, workspaceRoot: z.string().optional() }),
  }),
  z.object({ id, method: z.literal('startDevServer'), params: z.string().min(1) }),
  z.object({ id, method: z.literal('serveComponent'), params: renderOptions }),
  z.object({ id, method: z.literal('prerenderComponent'), params: renderOptions }),
  z.object({ id, method: z.literal('cleanup'), params: z.null() }),
]);
export type ChildRequest = z.infer<typeof childRequestSchema>;
export type ChildMethod = ChildRequest['method'];

export const childStateSchema = z.object({
  url: z.string().nullable(),
  port: z.number().int().min(0).max(65535).nullable(),
  appPath: z.string().nullable(),
});
export type ChildState = z.infer<typeof childStateSchema>;
export const childReplySchema = z.discriminatedUnion('ok', [
  z.object({ id, ok: z.literal(true), result: z.unknown(), state: childStateSchema }),
  z.object({
    id,
    ok: z.literal(false),
    error: z.object({ name: z.string(), message: z.string(), stack: z.string().optional() }),
    state: childStateSchema,
  }),
]);
export const childResultSchemas = {
  initialize: z.null(),
  startDevServer: z.object({ url: z.string(), port: z.number().int().min(0).max(65535) }),
  serveComponent: z.object({
    url: z.string(),
    htmlFilePath: z.string().optional(),
    htmlContent: z.string().optional(),
  }),
  prerenderComponent: z.object({ htmlFilePath: z.string().min(1) }),
  cleanup: z.null(),
} as const;
