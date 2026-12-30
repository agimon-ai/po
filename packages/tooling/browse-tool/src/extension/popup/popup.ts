/**
 * Popup UI Script
 *
 * DESIGN PATTERNS:
 * - Message passing to background script
 * - DOM manipulation for UI updates
 * - Polling for status updates
 *
 * CODING STANDARDS:
 * - Use typed message interfaces
 * - Handle all user interactions
 * - Update UI based on connection state
 *
 * AVOID:
 * - Direct service calls (use message passing)
 * - Missing error handling
 */

interface ConnectionStatus {
  connected: boolean;
  status: string;
  serverUrl: string;
  taskCount: number;
  lastError?: string;
}

class PopupController {
  private serverUrlInput: HTMLInputElement;
  private connectBtn: HTMLButtonElement;
  private disconnectBtn: HTMLButtonElement;
  private startRecordingBtn: HTMLButtonElement;
  private statusDot: HTMLElement;
  private statusText: HTMLElement;
  private taskCountEl: HTMLElement;
  private errorContainer: HTMLElement;

  constructor() {
    this.serverUrlInput = document.getElementById('serverUrl') as HTMLInputElement;
    this.connectBtn = document.getElementById('connectBtn') as HTMLButtonElement;
    this.disconnectBtn = document.getElementById('disconnectBtn') as HTMLButtonElement;
    this.startRecordingBtn = document.getElementById('startRecordingBtn') as HTMLButtonElement;
    this.statusDot = document.getElementById('statusDot') as HTMLElement;
    this.statusText = document.getElementById('statusText') as HTMLElement;
    this.taskCountEl = document.getElementById('taskCount') as HTMLElement;
    this.errorContainer = document.getElementById('errorContainer') as HTMLElement;

    this.setupEventListeners();
    void this.loadSavedUrl();
    void this.updateStatus();
    this.startStatusPolling();
  }

  private setupEventListeners(): void {
    this.connectBtn.addEventListener('click', () => this.connect());
    this.disconnectBtn.addEventListener('click', () => this.disconnect());
    this.startRecordingBtn.addEventListener('click', () => this.startRecordingForCurrentTab());
    this.serverUrlInput.addEventListener('change', () => this.saveUrl());
  }

  private async loadSavedUrl(): Promise<void> {
    try {
      const result = await chrome.storage.local.get('serverUrl');
      if (typeof result.serverUrl === 'string') {
        this.serverUrlInput.value = result.serverUrl;
      }
    } catch {
      // Use default URL
    }
  }

  private async saveUrl(): Promise<void> {
    try {
      await chrome.storage.local.set({ serverUrl: this.serverUrlInput.value });
    } catch {
      // Ignore save errors
    }
  }

  private async connect(): Promise<void> {
    const serverUrl = this.serverUrlInput.value.trim();
    if (!serverUrl) {
      this.showError('Please enter a server URL');
      return;
    }

    this.connectBtn.disabled = true;
    this.hideError();

    try {
      await chrome.runtime.sendMessage({
        type: 'CONNECT_TO_SERVER',
        serverUrl,
      });
      await this.saveUrl();
      await this.updateStatus();
    } catch (error) {
      this.showError(error instanceof Error ? error.message : 'Connection failed');
    } finally {
      this.connectBtn.disabled = false;
    }
  }

  private async disconnect(): Promise<void> {
    this.disconnectBtn.disabled = true;

    try {
      await chrome.runtime.sendMessage({ type: 'DISCONNECT_FROM_SERVER' });
      await this.updateStatus();
    } catch (error) {
      this.showError(error instanceof Error ? error.message : 'Disconnect failed');
    } finally {
      this.disconnectBtn.disabled = false;
    }
  }

  private async startRecordingForCurrentTab(): Promise<void> {
    this.startRecordingBtn.disabled = true;
    this.hideError();

    try {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!activeTab?.id) {
        throw new Error('No active tab available for recording');
      }

      const response = await chrome.runtime.sendMessage({
        type: 'REQUEST_START_RECORDING',
        tabId: activeTab.id,
      });

      if (!response?.success) {
        throw new Error(response?.error ?? 'Failed to start recording');
      }

      await chrome.storage.local.set({ activeRecordingTabId: activeTab.id });
      window.close();
    } catch (error) {
      this.showError(error instanceof Error ? error.message : 'Failed to start recording');
    } finally {
      this.startRecordingBtn.disabled = false;
    }
  }

  private async updateStatus(): Promise<void> {
    try {
      const status = (await chrome.runtime.sendMessage({
        type: 'GET_CONNECTION_STATUS',
      })) as ConnectionStatus;

      this.updateUI(status);
    } catch {
      this.updateUI({
        connected: false,
        status: 'stopped',
        serverUrl: this.serverUrlInput.value,
        taskCount: 0,
      });
    }
  }

  private updateUI(status: ConnectionStatus): void {
    // Update status dot
    this.statusDot.className = 'status-dot';
    if (status.connected) {
      this.statusDot.classList.add('connected');
    } else if (status.status === 'polling') {
      this.statusDot.classList.add('polling');
    } else if (status.status === 'error') {
      this.statusDot.classList.add('error');
    }

    // Update status text
    const statusMap: Record<string, string> = {
      stopped: 'Disconnected',
      polling: status.connected ? 'Connected' : 'Connecting...',
      executing: 'Executing task...',
      error: 'Connection error',
    };
    this.statusText.textContent = statusMap[status.status] || status.status;

    // Update buttons
    const isPolling = status.status !== 'stopped';
    this.connectBtn.disabled = isPolling;
    this.disconnectBtn.disabled = !isPolling;
    this.serverUrlInput.disabled = isPolling;

    // Update task count
    this.taskCountEl.textContent = String(status.taskCount);

    // Show error if any
    if (status.lastError && status.status === 'error') {
      this.showError(status.lastError);
    } else {
      this.hideError();
    }
  }

  private showError(message: string): void {
    this.errorContainer.textContent = message;
    this.errorContainer.style.display = 'block';
  }

  private hideError(): void {
    this.errorContainer.style.display = 'none';
  }

  private startStatusPolling(): void {
    setInterval(() => {
      void this.updateStatus();
    }, 1000);
  }
}

// Initialize when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
  new PopupController();
});
