// Finds the meeting tab (Google Meet or Microsoft Teams) for this window and
// keeps a port open to its content script. It injects the script into tabs
// that were open before the extension was installed, and reconnects when the
// tab reloads or another meeting tab becomes active.

const PORT_NAME = 'meeting-answer';
export const MEETING_URLS = [
  'https://meet.google.com/*',
  'https://teams.microsoft.com/*',
  'https://teams.cloud.microsoft/*',
  'https://teams.live.com/*',
  'https://teams.microsoft.com.mcas.ms/*',
  'https://teams.cloud.microsoft.mcas.ms/*',
];
export const CONTENT_FILES = [
  'content/common.js',
  'content/adapter-meet.js',
  'content/adapter-teams.js',
  'content/reader.js',
];

export class MeetingConnection {
  // onState(state, detail) gets 'connecting' | 'no-tab' | 'error'.
  // A working connection shows up as the first message from the reader.
  constructor({ windowId, onMessage, onState }) {
    this.windowId = windowId;
    this.onMessage = onMessage;
    this.onState = onState;
    this.tabId = null;
    this.port = null;
    this.queue = Promise.resolve();
    this.pickTimer = 0;
  }

  start() {
    chrome.tabs.onActivated.addListener(({ windowId }) => {
      if (windowId === this.windowId) this.requestPick();
    });
    chrome.tabs.onUpdated.addListener((tabId, info) => {
      if (tabId === this.tabId || info.status === 'complete' || info.url) this.requestPick();
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
      if (tabId === this.tabId) {
        this.disconnect();
        this.tabId = null;
      }
      this.requestPick();
    });
    return this.enqueue();
  }

  requestPick() {
    clearTimeout(this.pickTimer);
    this.pickTimer = setTimeout(() => this.enqueue(), 150);
  }

  enqueue() {
    this.queue = this.queue.then(() => this.pick()).catch((err) => console.warn('[Meeting AI Answer]', err));
    return this.queue;
  }

  async pick() {
    const tabs = await chrome.tabs.query({ url: MEETING_URLS });
    const here = tabs.filter((tab) => tab.windowId === this.windowId);
    const pool = here.length ? here : tabs;
    const best =
      pool.find((tab) => tab.active && tab.windowId === this.windowId) ||
      [...pool].sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
    if (!best) {
      this.disconnect();
      this.tabId = null;
      this.onState('no-tab');
      return;
    }
    if (best.id === this.tabId && this.port) return;
    this.connect(best.id, false);
  }

  connect(tabId, injected) {
    this.disconnect();
    this.tabId = tabId;
    this.onState('connecting');
    let port;
    try {
      port = chrome.tabs.connect(tabId, { name: PORT_NAME });
    } catch (err) {
      this.onState('error', err.message);
      return;
    }
    this.port = port;
    let heard = false;
    port.onMessage.addListener((message) => {
      if (this.port !== port) return;
      heard = true;
      this.onMessage(message);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError; // reading it marks the error as handled
      if (this.port !== port) return;
      this.port = null;
      if (!heard) {
        // Nobody answered: the tab has no content script yet.
        if (!injected) this.inject(tabId);
        else this.onState('error', 'The meeting page did not answer. Reload it and try again.');
        return;
      }
      // A live connection dropped, usually because the tab reloaded.
      this.onState('connecting');
      this.requestPick();
    });
  }

  async inject(tabId) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
      if (this.tabId === tabId && !this.port) this.connect(tabId, true);
    } catch (err) {
      if (this.tabId !== tabId) return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      // Still loading: the manifest script runs when it finishes, and onUpdated retries.
      if (tab?.status === 'loading') {
        this.onState('connecting');
        return;
      }
      this.onState('error', `Can't read this tab (${err.message}). Reload the meeting page and try again.`);
    }
  }

  disconnect() {
    const port = this.port;
    this.port = null;
    try {
      port?.disconnect();
    } catch {
      // Already closed.
    }
  }

  // Brings the meeting tab to the front of its window.
  async focusTab() {
    if (!this.tabId) return;
    const tab = await chrome.tabs.update(this.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  }

  send(message) {
    if (!this.port) return false;
    try {
      this.port.postMessage(message);
      return true;
    } catch {
      return false;
    }
  }
}
