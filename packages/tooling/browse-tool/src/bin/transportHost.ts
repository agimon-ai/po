/**
 * Node host adapters for WebServerManager and StreamableHttpTransportHandler.
 *
 * Kept strictly inside `src/bin/` so runtime services and transports stay free
 * of direct Node.js builtin imports and ambient `process` globals.
 */

import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node';
import type { Server } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { Layer } from 'effect';

import type { Logger } from '../server/index.js';
import { type WebServerProcessHost, WebServerProcessHostTag } from '../services/WebServerManager.js';
import { StdioTransportHandler, type StdioTransportHost } from '../transports/stdio.js';
import {
  type StreamableHttpHost,
  StreamableHttpHostTag,
  type StreamableHttpRequest,
  type StreamableHttpResponse,
} from '../transports/streamable-http-host.js';
import {
  type StreamableHttpSessionContext,
  type StreamableHttpSessionRequest,
  type StreamableHttpTransportConfig,
  StreamableHttpTransportHandler,
} from '../transports/streamable-http.js';

export function createNodeWebServerProcessHost(): WebServerProcessHost {
  return {
    get platform() {
      return process.platform;
    },
    get pid() {
      return process.pid;
    },
    spawn: (command, args, options) => spawn(command, [...args], options),
    kill: (pid, signal) => {
      process.kill(pid, signal);
    },
    onExitSignal: (event, listener) => {
      process.on(event, listener);
    },
  };
}

export const NodeWebServerProcessHostLayer: Layer.Layer<WebServerProcessHostTag> = Layer.sync(
  WebServerProcessHostTag,
  createNodeWebServerProcessHost,
);

export function createNodeStreamableHttpHost(): StreamableHttpHost {
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  const rawRequests = new WeakMap<StreamableHttpRequest, IncomingMessage>();
  const rawResponses = new WeakMap<StreamableHttpResponse, ServerResponse>();

  return {
    createServer: (listener) =>
      createServer((req, res) => {
        rawRequests.set(req, req);
        rawResponses.set(res, res);
        listener(req, res);
      }),
    createNodeHandler: (handler) => toNodeHandler(handler),
    validateLocalhostHost: (req, res) => {
      const rawReq = rawRequests.get(req);
      const rawRes = rawResponses.get(res);
      if (!rawReq || !rawRes) {
        return false;
      }
      return validateHost(rawReq, rawRes);
    },
    validateLocalhostOrigin: (req, res) => {
      const rawReq = rawRequests.get(req);
      const rawRes = rawResponses.get(res);
      if (!rawReq || !rawRes) {
        return false;
      }
      return validateOrigin(rawReq, rawRes);
    },
    writeStderr: (message) => {
      process.stderr.write(message);
    },
  };
}

export const NodeStreamableHttpHostLayer: Layer.Layer<StreamableHttpHostTag> = Layer.sync(
  StreamableHttpHostTag,
  createNodeStreamableHttpHost,
);

export class NodeStreamableHttpTransportHandler extends StreamableHttpTransportHandler {
  constructor(
    sessionFactory: (request: StreamableHttpSessionRequest) => StreamableHttpSessionContext,
    config: StreamableHttpTransportConfig,
  ) {
    super(sessionFactory, {
      ...config,
      httpHost: config.httpHost ?? createNodeStreamableHttpHost(),
    });
  }
}

export function createNodeStdioTransportHost(): StdioTransportHost {
  return {
    serveStdio,
  };
}

export class NodeStdioTransportHandler extends StdioTransportHandler {
  constructor(server: Server | (() => Server), logger?: Logger, host?: StdioTransportHost) {
    super(server, logger, host ?? createNodeStdioTransportHost());
  }
}
