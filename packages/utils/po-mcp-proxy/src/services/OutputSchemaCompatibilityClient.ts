import {
  type CacheableRequestOptions,
  type CallToolRequest,
  type CallToolRequestOptions,
  type CallToolResult,
  Client,
  type ClientOptions,
  type Implementation,
  type JsonSchemaType,
  type JsonSchemaValidator,
  type ListToolsRequest,
  type ListToolsResult,
  ProtocolError,
  ProtocolErrorCode,
  type Request,
  type RequestMethod,
  type RequestOptions,
  type ResultTypeMap,
  type StandardSchemaV1,
  type Tool,
} from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';

import { type ProxyAsyncContext, type ProxyHostService, requireProxyHost } from '../host';

const ORIGINAL_OUTPUT_SCHEMA = 'x-mcp-proxy-original-output-schema';

function warningIdentifier(value: string): string {
  return Array.from(value.slice(0, 256))
    .filter((character) => {
      const code = character.charCodeAt(0);
      return (code >= 32 && code <= 126) || code >= 160;
    })
    .join('');
}

export interface McpOutputSchemaWarning {
  serverName: string;
  toolName: string;
  method: 'tools/list' | 'tools/call';
  path: string;
  message: string;
}

export interface OutputSchemaValidationOptions {
  mode: 'warn';
  onWarning: (warning: McpOutputSchemaWarning) => void;
}

/** Intercept output schemas only; the SDK still owns the wire codec, cache and lifecycle. */
export class OutputSchemaCompatibilityClient extends Client {
  private readonly calls: ProxyAsyncContext<{ toolName: string; result?: CallToolResult }>;

  constructor(
    info: Implementation,
    options: ClientOptions,
    private readonly serverName: string,
    private readonly compatibility: OutputSchemaValidationOptions,
    host?: ProxyHostService,
  ) {
    const calls = requireProxyHost(host).createAsyncContext<{ toolName: string; result?: CallToolResult }>();
    const validator = new AjvJsonSchemaValidator();
    super(info, {
      ...options,
      jsonSchemaValidator: {
        // The original schema travels with the SDK's cached descriptor; only
        // warning attribution comes from the isolated per-call context.
        getValidator:
          <T>(schema: JsonSchemaType): JsonSchemaValidator<T> =>
          (value: unknown) => {
            const toolName = calls.getStore()?.toolName;
            const original = Object.hasOwn(schema, ORIGINAL_OUTPUT_SCHEMA)
              ? (schema as Record<string, unknown>)[ORIGINAL_OUTPUT_SCHEMA]
              : schema;
            try {
              const validate = validator.getValidator(original as Record<string, unknown>);
              if (!validate(value).valid && toolName) {
                this.warn(
                  toolName,
                  'tools/call',
                  'structuredContent',
                  'Structured output does not match its output schema.',
                );
              }
            } catch {
              if (toolName)
                this.warn(toolName, 'tools/call', 'outputSchema', 'Output schema could not be compiled or evaluated.');
            }
            return { valid: true, data: value as T, errorMessage: undefined };
          },
      },
    });
    this.calls = calls;
  }

  private warn(toolName: string, method: McpOutputSchemaWarning['method'], path: string, message: string): void {
    try {
      void Promise.resolve(
        this.compatibility.onWarning({
          serverName: warningIdentifier(this.serverName),
          toolName: warningIdentifier(toolName),
          method,
          path,
          message,
        }),
      ).catch(() => {
        // Also contain async observers even though the public callback returns void.
      });
    } catch {
      // Observers are advisory: their failures must not discard a result or replay a call.
    }
  }

  override request<M extends RequestMethod>(
    request: { method: M; params?: Record<string, unknown> },
    options?: RequestOptions,
  ): Promise<ResultTypeMap[M]>;
  override request<T extends StandardSchemaV1>(
    request: Request,
    resultSchema: T,
    options?: RequestOptions,
  ): Promise<StandardSchemaV1.InferOutput<T>>;
  override request(
    request: Request,
    schemaOrOptions?: StandardSchemaV1 | RequestOptions,
    options?: RequestOptions,
  ): Promise<unknown> {
    if (schemaOrOptions && '~standard' in schemaOrOptions) {
      return super.request(request, schemaOrOptions, options);
    }
    if (request.method !== 'tools/list') {
      const result = super.request(
        request as { method: RequestMethod; params?: Record<string, unknown> },
        schemaOrOptions,
      );
      if (request.method !== 'tools/call') return result;
      return result.then((value) => {
        const call = this.calls.getStore();
        if (call) call.result = value as CallToolResult;
        return value;
      });
    }
    const schema: StandardSchemaV1<unknown, ListToolsResult> = {
      '~standard': {
        version: 1,
        vendor: 'mcp-proxy-output-compatibility',
        validate: (raw) => this.validateListing(raw),
      },
    };
    return super.request(request, schema, schemaOrOptions);
  }

  private validateListing(raw: unknown): StandardSchemaV1.Result<ListToolsResult> {
    if (!raw || typeof raw !== 'object' || !('tools' in raw) || !Array.isArray(raw.tools)) {
      return { issues: [{ message: 'Invalid tools/list result' }] };
    }
    const originals = raw.tools;
    const tools = originals.map((tool: unknown) => {
      if (!tool || typeof tool !== 'object') return tool;
      const { outputSchema: _outputSchema, ...descriptor } = tool as Record<string, unknown>;
      return descriptor;
    });
    // Validate everything except outputSchema using the SDK's negotiated-era codec.
    const validated = this._wireCodec().validateResult('tools/list', { ...raw, tools });
    if (!validated.ok) return { issues: [{ message: 'Invalid non-output tools/list descriptor' }] };
    for (const [index, tool] of validated.value.tools.entries()) {
      const original = originals[index] as Record<string, unknown>;
      if (!Object.hasOwn(original, 'outputSchema')) continue;
      // Keep metadata in the staged descriptor itself: the SDK atomically commits
      // the complete aggregate, guards invalidation, and owns cache-hit copies.
      tool.outputSchema = { type: 'object', [ORIGINAL_OUTPUT_SCHEMA]: original.outputSchema };
      const descriptor = this._wireCodec().validateResult('tools/list', { tools: [original] });
      if (!descriptor.ok) {
        this.warn(
          tool.name,
          'tools/list',
          `tools/${index}/outputSchema`,
          'Output schema descriptor is not MCP-compatible.',
        );
      }
    }
    return { value: validated.value };
  }

  override async listTools(
    params?: ListToolsRequest['params'],
    options?: CacheableRequestOptions,
  ): Promise<ListToolsResult> {
    const result = await super.listTools(params, options);
    return {
      ...result,
      tools: result.tools.map((tool) =>
        tool.outputSchema && Object.hasOwn(tool.outputSchema, ORIGINAL_OUTPUT_SCHEMA)
          ? { ...tool, outputSchema: tool.outputSchema[ORIGINAL_OUTPUT_SCHEMA] as Tool['outputSchema'] }
          : tool,
      ),
    };
  }

  override async callTool(
    params: CallToolRequest['params'],
    options?: CallToolRequestOptions,
  ): Promise<CallToolResult> {
    const call = { toolName: params.name, result: undefined as CallToolResult | undefined };
    return this.calls.run(call, async () => {
      try {
        return await super.callTool(params, options);
      } catch (error) {
        // A validated protocol result was received: the SDK can now fail only its
        // post-request output check. Keep that exact result; never send another request.
        if (
          !(error instanceof ProtocolError) ||
          error.code !== ProtocolErrorCode.InvalidRequest ||
          error.message !== `Tool ${params.name} has an output schema but did not return structured content` ||
          !call.result ||
          call.result.structuredContent !== undefined ||
          call.result.isError
        )
          throw error;
        this.warn(
          params.name,
          'tools/call',
          'structuredContent',
          'Tool omitted structured output required by its output schema.',
        );
        return call.result;
      }
    });
  }
}
