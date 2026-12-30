/**
 * ElementLocatorService Tests
 */

import type { Locator, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_TOOL_TIMEOUT_MS } from '../../src/constants/timeouts.js';
import { ElementLocatorService } from '../../src/services/ElementLocatorService';

function createMockLocator(count = 1): Locator {
  const locator = {
    count: vi.fn().mockResolvedValue(count),
    first: vi.fn().mockReturnThis(),
    filter: vi.fn().mockReturnThis(),
    waitFor:
      count > 0 ? vi.fn().mockResolvedValue(undefined) : vi.fn().mockRejectedValue(new Error('Timeout exceeded')),
  } as unknown as Locator;
  return locator;
}

function createMockPage(locator: Locator): Page {
  return {
    locator: vi.fn().mockReturnValue(locator),
    getByRole: vi.fn().mockReturnValue(locator),
    getByLabel: vi.fn().mockReturnValue(locator),
    getByPlaceholder: vi.fn().mockReturnValue(locator),
    getByText: vi.fn().mockReturnValue(locator),
    getByTestId: vi.fn().mockReturnValue(locator),
    frameLocator: vi.fn().mockReturnValue({
      locator: vi.fn().mockReturnValue(locator),
      getByRole: vi.fn().mockReturnValue(locator),
      getByLabel: vi.fn().mockReturnValue(locator),
      getByPlaceholder: vi.fn().mockReturnValue(locator),
      getByText: vi.fn().mockReturnValue(locator),
      getByTestId: vi.fn().mockReturnValue(locator),
    }),
  } as unknown as Page;
}

describe('ElementLocatorService', () => {
  let service: ElementLocatorService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ElementLocatorService();
  });

  describe('locate', () => {
    it('should locate element by css selector', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.locate(mockPage, { selector: '#my-element' });

      expect(result).toBeDefined();
      expect(mockPage.locator).toHaveBeenCalledWith('#my-element');
    });

    it('should locate element by xpath', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.locate(mockPage, { xpath: '//button' });

      expect(result).toBeDefined();
      expect(mockPage.locator).toHaveBeenCalledWith('xpath=//button');
    });

    it('should locate element by text', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.locate(mockPage, { text: 'Click me' });

      expect(result).toBeDefined();
      expect(mockPage.getByText).toHaveBeenCalledWith('Click me', { exact: false });
    });

    it('should treat text selector shorthand as a semantic text lookup', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.locate(mockPage, { selector: 'text="Save your product"' });

      expect(result).toBeDefined();
      expect(mockPage.getByText).toHaveBeenCalledWith('Save your product', { exact: true });
      expect(mockPage.locator).not.toHaveBeenCalled();
    });

    it('should treat has-text selector shorthand as a filtered locator', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.locate(mockPage, { selector: 'button:has-text("Send request")' });

      expect(result).toBeDefined();
      expect(mockPage.locator).toHaveBeenCalledWith('button');
      expect(mockLocator.filter).toHaveBeenCalledWith({ hasText: 'Send request' });
    });

    it('should locate element by uid', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.locate(mockPage, { uid: '123' });

      expect(result).toBeDefined();
      expect(mockPage.locator).toHaveBeenCalledWith(
        '[data-pw-proxy="123"], [data-browse-tool-uid="123"], [data-uid="123"]',
      );
    });

    it('should explain how to pass snapshot UIDs', async () => {
      const mockPage = createMockPage(createMockLocator());

      await expect(service.locate(mockPage, { selector: 'uid=e24' })).rejects.toThrow(
        'UID selectors must use the uid field',
      );
      expect(mockPage.locator).not.toHaveBeenCalled();
    });

    it('should locate element by role and accessible name', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.locate(mockPage, { role: 'button', name: 'Save' });

      expect(result).toBeDefined();
      expect(mockPage.getByRole).toHaveBeenCalledWith('button', { name: 'Save', exact: false });
    });

    it('should locate element by label', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.locate(mockPage, { label: 'Email' });

      expect(result).toBeDefined();
      expect(mockPage.getByLabel).toHaveBeenCalledWith('Email', { exact: false });
    });

    it('should locate element by placeholder', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.locate(mockPage, { placeholder: 'Enter your name' });

      expect(result).toBeDefined();
      expect(mockPage.getByPlaceholder).toHaveBeenCalledWith('Enter your name', { exact: false });
    });

    it('should locate element by test id', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.locate(mockPage, { testId: 'submit-button' });

      expect(result).toBeDefined();
      expect(mockPage.getByTestId).toHaveBeenCalledWith('submit-button');
    });

    it('should prefer uid over other selector strategies', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.locate(mockPage, {
        uid: '123',
        role: 'button',
        name: 'Save',
        selector: '#fallback',
      });

      expect(result).toBeDefined();
      expect(mockPage.locator).toHaveBeenCalledWith(
        '[data-pw-proxy="123"], [data-browse-tool-uid="123"], [data-uid="123"]',
      );
      expect(mockPage.getByRole).not.toHaveBeenCalled();
    });

    it('should pass exact matching through to semantic locators', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      await service.locate(mockPage, { label: 'Email', exact: true });

      expect(mockPage.getByLabel).toHaveBeenCalledWith('Email', { exact: true });
    });

    it('should support locating by role without an accessible name', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      await service.locate(mockPage, { role: 'button' });

      expect(mockPage.getByRole).toHaveBeenCalledWith('button');
    });

    it('should throw if element not found', async () => {
      const mockLocator = createMockLocator(0);
      const mockPage = createMockPage(mockLocator);

      await expect(service.locate(mockPage, { selector: '#missing' })).rejects.toThrow('Element not found');
    });

    it('waits for an element that attaches late instead of failing on an empty count', async () => {
      const mockLocator = createMockLocator(0);
      vi.mocked(mockLocator.waitFor).mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 50)));
      const mockPage = createMockPage(mockLocator);

      await expect(service.locate(mockPage, { selector: '#late' })).resolves.toBe(mockLocator);
      expect(mockLocator.waitFor).toHaveBeenCalledWith({ state: 'attached', timeout: 5000 });
    });

    it('should throw if no selector provided', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      await expect(service.locate(mockPage, {})).rejects.toThrow('No selector provided');
    });

    it('should locate element in frame', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.locate(mockPage, { label: 'Email', frame: '#my-iframe' });

      expect(result).toBeDefined();
      expect(mockPage.frameLocator).toHaveBeenCalledWith('#my-iframe');
    });
  });

  describe('locateAll', () => {
    it('should return locator for all elements', async () => {
      const mockLocator = createMockLocator(5);
      const mockPage = createMockPage(mockLocator);

      const result = await service.locateAll(mockPage, { selector: '.items' });

      expect(result).toBeDefined();
      expect(mockPage.locator).toHaveBeenCalledWith('.items');
    });
  });

  describe('waitForElement', () => {
    it('should wait for element with default options', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.waitForElement(mockPage, { selector: '#loading' });

      expect(result).toBeDefined();
      expect(mockLocator.waitFor).toHaveBeenCalledWith({
        timeout: DEFAULT_TOOL_TIMEOUT_MS,
        state: 'visible',
      });
    });

    it('should wait for element with custom options', async () => {
      const mockLocator = createMockLocator();
      const mockPage = createMockPage(mockLocator);

      const result = await service.waitForElement(
        mockPage,
        { selector: '#element' },
        { timeout: 5000, state: 'hidden' },
      );

      expect(result).toBeDefined();
      expect(mockLocator.waitFor).toHaveBeenCalledWith({
        timeout: 5000,
        state: 'hidden',
      });
    });
  });
});
