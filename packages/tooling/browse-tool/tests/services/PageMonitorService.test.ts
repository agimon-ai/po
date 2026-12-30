/**
 * PageMonitorService Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked dependencies
 * - Test each method independently
 * - Cover success cases, edge cases, and error handling
 */

import { EventEmitter } from 'node:events';

import type { ConsoleMessage, Page, Request, Response } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_MAX_CONSOLE_BYTES,
  DEFAULT_MAX_CONSOLE_ENTRIES,
  DEFAULT_MAX_ENTRY_BYTES,
  DEFAULT_MAX_NETWORK_BYTES,
  DEFAULT_MAX_NETWORK_ENTRIES,
  DEFAULT_MAX_TOTAL_BYTES,
  PageMonitorService,
} from '../../src/services/PageMonitorService';

function createMockPage(): Page & EventEmitter {
  const emitter = new EventEmitter();
  vi.spyOn(emitter, 'on');
  vi.spyOn(emitter, 'off');
  vi.spyOn(emitter, 'once');
  return emitter as unknown as Page & EventEmitter;
}

function createMockRequest(url: string, postData: string | null = null): Request {
  return {
    url: () => url,
    method: () => (postData ? 'POST' : 'GET'),
    resourceType: () => 'fetch',
    headers: () => ({}),
    postData: () => postData,
    timing: () => ({ responseEnd: 12 }),
  } as unknown as Request;
}

function createMockResponse(request: Request, status: number, statusText = 'OK'): Response {
  return {
    request: () => request,
    status: () => status,
    statusText: () => statusText,
    headers: () => ({}),
  } as unknown as Response;
}

function createMockConsoleMessage(text: string, type = 'log'): ConsoleMessage {
  return {
    type: () => type,
    text: () => text,
    location: () => ({ url: 'https://example.test/app.js', lineNumber: 1, columnNumber: 1 }),
  } as unknown as ConsoleMessage;
}

describe('PageMonitorService', () => {
  let service: PageMonitorService;

  beforeEach(() => {
    service = new PageMonitorService();
  });

  describe('startMonitoring', () => {
    it('should start monitoring a page', () => {
      const mockPage = createMockPage();

      service.startMonitoring('page-1', mockPage);

      expect(mockPage.on).toHaveBeenCalledWith('request', expect.any(Function));
      expect(mockPage.on).toHaveBeenCalledWith('response', expect.any(Function));
      expect(mockPage.on).toHaveBeenCalledWith('console', expect.any(Function));
    });

    it('should stop existing monitoring before starting new', () => {
      const mockPage1 = createMockPage();
      const mockPage2 = createMockPage();

      service.startMonitoring('page-1', mockPage1);
      service.startMonitoring('page-1', mockPage2);

      expect(mockPage1.off).toHaveBeenCalled();
    });
  });

  describe('stopMonitoring', () => {
    it('should remove listeners including close when stopping', () => {
      const mockPage = createMockPage();

      service.startMonitoring('page-1', mockPage);
      expect(mockPage.listenerCount('close')).toBe(1);
      service.stopMonitoring('page-1');

      expect(mockPage.off).toHaveBeenCalledWith('request', expect.any(Function));
      expect(mockPage.off).toHaveBeenCalledWith('response', expect.any(Function));
      expect(mockPage.off).toHaveBeenCalledWith('console', expect.any(Function));
      expect(mockPage.off).toHaveBeenCalledWith('close', expect.any(Function));
      expect(mockPage.listenerCount('close')).toBe(0);
    });

    it('should not accumulate close listeners across repeated restarts on the same page', () => {
      const mockPage = createMockPage();

      for (let i = 0; i < 5; i++) {
        service.startMonitoring('page-1', mockPage);
      }

      expect(mockPage.listenerCount('close')).toBe(1);
      service.stopMonitoring('page-1');
      expect(mockPage.listenerCount('close')).toBe(0);
    });

    it('should handle stopping non-existent page gracefully', () => {
      expect(() => service.stopMonitoring('non-existent')).not.toThrow();
    });
  });

  describe('response correlation', () => {
    it('should correlate responses by request identity instead of URL', () => {
      const mockPage = createMockPage();
      service.startMonitoring('page-1', mockPage);

      const req1 = createMockRequest('https://example.test/same');
      const req2 = createMockRequest('https://example.test/same');

      mockPage.emit('request', req1);
      mockPage.emit('request', req2);
      // Respond to the second request first.
      mockPage.emit('response', createMockResponse(req2, 201, 'Created'));
      mockPage.emit('response', createMockResponse(req1, 200, 'OK'));

      const requests = service.getNetworkRequests('page-1');
      expect(requests).toHaveLength(2);
      expect(requests[0]?.response?.status).toBe(200);
      expect(requests[1]?.response?.status).toBe(201);
    });

    it('should not attach a late response from an evicted request to another request with the same URL', () => {
      const bounded = new PageMonitorService({ maxNetworkEntries: 1 });
      const mockPage = createMockPage();
      bounded.startMonitoring('page-1', mockPage);

      const req1 = createMockRequest('https://example.test/same');
      const req2 = createMockRequest('https://example.test/same');

      mockPage.emit('request', req1);
      mockPage.emit('request', req2);
      mockPage.emit('response', createMockResponse(req1, 200, 'OK'));

      const requests = bounded.getNetworkRequests('page-1');
      expect(requests).toHaveLength(1);
      expect(requests[0]?.id).toBe('req-2');
      expect(requests[0]?.response).toBeUndefined();
    });

    it('should ignore a late close event from a replaced page', () => {
      const mockPage1 = createMockPage();
      const mockPage2 = createMockPage();
      service.startMonitoring('page-1', mockPage1);
      service.startMonitoring('page-1', mockPage2);

      mockPage1.emit('close');
      mockPage2.emit('console', createMockConsoleMessage('still alive'));

      expect(service.getConsoleMessages('page-1')).toHaveLength(1);
    });
  });

  describe('redaction', () => {
    it('should redact sensitive request and response headers while keeping non-sensitive headers', () => {
      const mockPage = createMockPage();
      service.startMonitoring('page-1', mockPage);

      const reqHeaders = {
        Authorization: 'Bearer secret-token',
        'Proxy-Authorization': 'Basic abc123',
        Cookie: 'sid=supersecret',
        'X-API-Key': 'key-123',
        'X-Session-Id': 'sess-456',
        Accept: 'application/json',
      };
      const resHeaders = {
        'Set-Cookie': 'sid=newsecret; HttpOnly',
        'X-Auth-Token': 'resp-token',
        'Content-Type': 'application/json',
      };
      const req = {
        url: () => 'https://example.test/api',
        method: () => 'GET',
        resourceType: () => 'fetch',
        headers: () => reqHeaders,
        postData: () => null,
        timing: () => ({ responseEnd: 12 }),
      } as unknown as Request;
      const res = {
        request: () => req,
        status: () => 200,
        statusText: () => 'OK',
        headers: () => resHeaders,
      } as unknown as Response;

      mockPage.emit('request', req);
      mockPage.emit('response', res);

      const entry = service.getNetworkRequest('page-1', 'req-1');
      expect(entry?.headers).toEqual({
        Authorization: '[redacted]',
        'Proxy-Authorization': '[redacted]',
        Cookie: '[redacted]',
        'X-API-Key': '[redacted]',
        'X-Session-Id': '[redacted]',
        Accept: 'application/json',
      });
      expect(entry?.response?.headers).toEqual({
        'Set-Cookie': '[redacted]',
        'X-Auth-Token': '[redacted]',
        'Content-Type': 'application/json',
      });
      // Original header maps returned by Playwright must not be mutated.
      expect(reqHeaders.Authorization).toBe('Bearer secret-token');
      expect(resHeaders['Set-Cookie']).toBe('sid=newsecret; HttpOnly');
    });
  });

  describe('default budgets', () => {
    it('should match the plan resource budgets', () => {
      expect(DEFAULT_MAX_NETWORK_ENTRIES).toBe(500);
      expect(DEFAULT_MAX_CONSOLE_ENTRIES).toBe(500);
      expect(DEFAULT_MAX_NETWORK_BYTES).toBe(4 * 1024 * 1024);
      expect(DEFAULT_MAX_CONSOLE_BYTES).toBe(1 * 1024 * 1024);
      expect(DEFAULT_MAX_ENTRY_BYTES).toBe(32 * 1024);
      expect(DEFAULT_MAX_TOTAL_BYTES).toBe(64 * 1024 * 1024);
    });
  });

  describe('history bounds and truncation', () => {
    it('should bound network and console histories by default count limits', () => {
      const mockPage = createMockPage();
      service.startMonitoring('page-1', mockPage);

      for (let i = 0; i < DEFAULT_MAX_NETWORK_ENTRIES + 50; i++) {
        const req = createMockRequest('https://example.test/item/' + i);
        mockPage.emit('request', req);
        mockPage.emit('response', createMockResponse(req, 200));
      }
      for (let i = 0; i < DEFAULT_MAX_CONSOLE_ENTRIES + 50; i++) {
        mockPage.emit('console', createMockConsoleMessage('msg-' + i));
      }

      const requests = service.getNetworkRequests('page-1');
      const messages = service.getConsoleMessages('page-1');
      expect(requests).toHaveLength(DEFAULT_MAX_NETWORK_ENTRIES);
      expect(requests[0]?.id).toBe('req-51');
      expect(messages).toHaveLength(DEFAULT_MAX_CONSOLE_ENTRIES);
      expect(messages[0]?.id).toBe('msg-51');
    });

    it('should evict oldest entries when byte budgets are exceeded and truncate oversized entries', () => {
      const bounded = new PageMonitorService({
        maxNetworkEntries: 100,
        maxConsoleEntries: 100,
        maxNetworkBytes: 1_000,
        maxConsoleBytes: 600,
        maxEntryBytes: 350,
      });
      const mockPage = createMockPage();
      bounded.startMonitoring('page-1', mockPage);

      for (let i = 0; i < 6; i++) {
        const req = createMockRequest('https://example.test/big/' + i, 'x'.repeat(1_000));
        mockPage.emit('request', req);
      }
      for (let i = 0; i < 6; i++) {
        mockPage.emit('console', createMockConsoleMessage('y'.repeat(1_000)));
      }

      const requests = bounded.getNetworkRequests('page-1');
      const messages = bounded.getConsoleMessages('page-1');
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.length).toBeLessThan(6);
      expect(requests.every((entry) => entry.truncated === true)).toBe(true);
      expect(messages.length).toBeGreaterThan(0);
      expect(messages.length).toBeLessThan(6);
      expect(messages.every((entry) => entry.truncated === true)).toBe(true);
    });

    it('should enforce the runtime-wide byte ceiling across monitored pages', () => {
      const bounded = new PageMonitorService({
        maxNetworkEntries: 100,
        maxConsoleEntries: 100,
        maxNetworkBytes: 10_000,
        maxConsoleBytes: 10_000,
        maxEntryBytes: 500,
        maxTotalBytes: 800,
      });
      const page1 = createMockPage();
      const page2 = createMockPage();
      bounded.startMonitoring('page-1', page1);
      bounded.startMonitoring('page-2', page2);

      for (let i = 0; i < 5; i++) {
        page1.emit('console', createMockConsoleMessage('a'.repeat(300)));
        page2.emit('console', createMockConsoleMessage('b'.repeat(300)));
      }

      const totalEntries = bounded.getConsoleMessages('page-1').length + bounded.getConsoleMessages('page-2').length;
      expect(totalEntries).toBeLessThan(10);
      expect(totalEntries).toBeGreaterThan(0);
    });
  });

  it.each([NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects unsafe limit %s', (value) => {
    expect(() => new PageMonitorService({ maxTotalBytes: value })).toThrow(RangeError);
    expect(() => new PageMonitorService({ maxConsoleEntries: value })).toThrow(RangeError);
  });

  it('drops records when even their metadata exceeds the budget', () => {
    const monitor = new PageMonitorService({ maxEntryBytes: 1 });
    const page = createMockPage();
    monitor.startMonitoring('p', page);
    page.emit('request', createMockRequest('url'));
    page.emit('console', createMockConsoleMessage('text'));
    expect(monitor.getNetworkRequests('p')).toEqual([]);
    expect(monitor.getConsoleMessages('p')).toEqual([]);
  });

  it('charges escaped JSON bytes and rejects oversized response updates atomically', () => {
    const monitor = new PageMonitorService({ maxEntryBytes: 350, maxTotalBytes: 700 });
    const page = createMockPage();
    monitor.startMonitoring('p', page);
    const payload = '😀"\\\n\u0000'.repeat(100);
    const request = createMockRequest('url', payload);
    page.emit('request', request);
    page.emit('console', createMockConsoleMessage(payload));
    const before = JSON.stringify(monitor.getNetworkRequests('p'));
    page.emit('response', createMockResponse(request, 200, payload));
    expect(JSON.stringify(monitor.getNetworkRequests('p'))).toEqual(before);
    const entries = [...monitor.getNetworkRequests('p'), ...monitor.getConsoleMessages('p')];
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThanOrEqual(350);
    }
    page.emit('console', createMockConsoleMessage(payload));
    expect(monitor.getConsoleMessages('p').map((entry) => entry.id)).toEqual(['msg-2']);
    monitor.clearData('p');
    page.emit('console', createMockConsoleMessage(payload));
    expect(monitor.getConsoleMessages('p')).toHaveLength(1);
  });

  describe('getNetworkRequests', () => {
    it('should return empty array for unmonitored page', () => {
      const result = service.getNetworkRequests('non-existent');

      expect(result).toEqual([]);
    });

    it('should return empty array for monitored page with no requests', () => {
      const mockPage = createMockPage();
      service.startMonitoring('page-1', mockPage);

      const result = service.getNetworkRequests('page-1');

      expect(result).toEqual([]);
    });
  });

  describe('getNetworkRequest', () => {
    it('should return undefined for unmonitored page', () => {
      const result = service.getNetworkRequest('non-existent', 'req-1');

      expect(result).toBeUndefined();
    });
  });

  describe('getConsoleMessages', () => {
    it('should return empty array for unmonitored page', () => {
      const result = service.getConsoleMessages('non-existent');

      expect(result).toEqual([]);
    });

    it('should return empty array for monitored page with no messages', () => {
      const mockPage = createMockPage();
      service.startMonitoring('page-1', mockPage);

      const result = service.getConsoleMessages('page-1');

      expect(result).toEqual([]);
    });
  });

  describe('clearData', () => {
    it('should clear data for monitored page', () => {
      const mockPage = createMockPage();
      service.startMonitoring('page-1', mockPage);

      service.clearData('page-1');

      expect(service.getNetworkRequests('page-1')).toEqual([]);
      expect(service.getConsoleMessages('page-1')).toEqual([]);
    });

    it('should handle clearing non-existent page gracefully', () => {
      expect(() => service.clearData('non-existent')).not.toThrow();
    });
  });
});
