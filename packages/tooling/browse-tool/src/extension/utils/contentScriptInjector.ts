import { Effect } from 'effect';
/**
 * Content Script Injector
 *
 * Ensures the content script is injected before sending messages.
 * This is needed because manifest.json content_scripts only inject on
 * new page loads after the extension is active. When Chrome is launched
 * with --load-extension, the initial page may not have the content script.
 */

import type { ContentMessage, ContentResponse } from '../protocol/messages.js';

const POST_INJECTION_RETRY_COUNT = 5;
const POST_INJECTION_RETRY_DELAY_MS = 100;

function isContentResponse(value: unknown): value is ContentResponse {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return typeof candidate.success === 'boolean';
}

async function delay(ms: number): Promise<void> {
  await Effect.runPromise(Effect.sleep(ms));
}

async function sendValidatedMessage(tabId: number, message: ContentMessage): Promise<ContentResponse> {
  const response = await globalThis.chrome.tabs.sendMessage(tabId, message);
  if (!isContentResponse(response)) {
    throw new Error(`Content script returned an invalid response (tabId=${tabId})`);
  }
  return response;
}

/**
 * Ensure content script is injected and send a message to it.
 * If the content script isn't present, inject it first.
 */
export async function sendMessageToContentScript(tabId: number, message: ContentMessage): Promise<ContentResponse> {
  try {
    return await sendValidatedMessage(tabId, message);
  } catch (error) {
    // Check if the error is because content script isn't injected
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (
      errorMessage.includes('Could not establish connection') ||
      errorMessage.includes('Receiving end does not exist') ||
      errorMessage.includes('invalid response')
    ) {
      // Inject the content script
      await injectContentScript(tabId);

      let lastError: Error | undefined;
      for (let attempt = 1; attempt <= POST_INJECTION_RETRY_COUNT; attempt += 1) {
        try {
          return await sendValidatedMessage(tabId, message);
        } catch (retryError) {
          lastError = retryError instanceof Error ? retryError : new Error(String(retryError));
          if (attempt < POST_INJECTION_RETRY_COUNT) {
            await delay(POST_INJECTION_RETRY_DELAY_MS);
          }
        }
      }

      throw new Error(
        `Content script returned an invalid response after injection (tabId=${tabId}): ${lastError?.message ?? 'unknown error'}`,
        {
          cause: error,
        },
      );
    }
    throw error;
  }
}

/**
 * Inject the content script into a tab
 */
async function injectContentScript(tabId: number): Promise<void> {
  try {
    await globalThis.chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    // Provide specific error for restricted pages
    if (errorMessage.includes('Cannot access')) {
      throw new Error(`Cannot inject content script into restricted page (tabId=${tabId}): ${errorMessage}`, {
        cause: error,
      });
    }
    throw new Error(`Content script injection failed (tabId=${tabId}): ${errorMessage}`, { cause: error });
  }
}
