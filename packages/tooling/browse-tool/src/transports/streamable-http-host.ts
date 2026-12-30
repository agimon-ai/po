import type {
  FetchLikeMcpHandler,
  NodeIncomingMessageLike,
  NodeMcpRequestHandler,
  NodeServerResponseLike,
} from '@modelcontextprotocol/node';
import { Context } from 'effect';

export type StreamableHttpRequest = NodeIncomingMessageLike;

export type StreamableHttpResponse = NodeServerResponseLike & {
  readonly headersSent?: boolean;
};

export type StreamableHttpMcpHandler = FetchLikeMcpHandler;

export type StreamableHttpNodeRequestHandler = NodeMcpRequestHandler;

export interface StreamableHttpServer {
  once(event: 'error', listener: (error: Error) => void): unknown;
  listen(port: number, host: string, listeningListener: () => void): unknown;
  close(callback: (error?: Error) => void): unknown;
}

export type StreamableHttpRequestListener = (req: StreamableHttpRequest, res: StreamableHttpResponse) => void;

export interface StreamableHttpHost {
  createServer(listener: StreamableHttpRequestListener): StreamableHttpServer;
  createNodeHandler(handler: StreamableHttpMcpHandler): StreamableHttpNodeRequestHandler;
  validateLocalhostHost(req: StreamableHttpRequest, res: StreamableHttpResponse): boolean;
  validateLocalhostOrigin(req: StreamableHttpRequest, res: StreamableHttpResponse): boolean;
  writeStderr?(message: string): void;
}

export class StreamableHttpHostTag extends Context.Service<StreamableHttpHostTag, StreamableHttpHost>()(
  'browse/StreamableHttpHost',
) {}
