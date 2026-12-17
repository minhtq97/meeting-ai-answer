// Service worker. It only wires Chrome UI: the toolbar button opens the side
// panel, a right-click menu sends text selected in a meeting to the panel, and
// a keyboard shortcut starts voice mode. All reading and AI calls happen in
// the panel and the content script.
//
// Voice mode captures the tab's audio, and Chrome allows that only for a tab
// where the user invoked the extension (activeTab). So the icon click is
// handled here instead of by openPanelOnActionClick: a real action click
// always gives that grant. Chrome takes the grant away when the tab goes to
// another page, so the user may need to click again after joining a call.

const MENU_ID = 'meeting-answer-selection';
const MEETING_URLS = [
  'https://meet.google.com/*',
  'https://teams.microsoft.com/*',
  'https://teams.cloud.microsoft/*',
  'https://teams.live.com/*',
  'https://teams.microsoft.com.mcas.ms/*',
  'https://teams.cloud.microsoft.mcas.ms/*',
];

// The API key, notes and records are in storage.local. By default the content
// scripts in the meeting pages can read it too; they do not need it, so close it.
chrome.storage.local
  .setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  .catch((err) => console.warn('setAccessLevel failed', err));

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: false })
  .catch((err) => console.warn('setPanelBehavior failed', err));

chrome.action.onClicked.addListener((tab) => {
  // open() must run before any await, or Chrome drops the user gesture.
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
});

// Alt+Shift+L: open the panel and start listening to this tab at once.
chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'start-listening' || !tab) return;
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  chrome.storage.session.set({ pendingListen: { tabId: tab.id, windowId: tab.windowId, at: Date.now() } });
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: 'Answer with AI',
      contexts: ['selection'],
      documentUrlPatterns: MEETING_URLS,
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID || !tab || !info.selectionText) return;
  // open() must run before any await, or Chrome drops the user gesture.
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  chrome.storage.session.set({
    pendingAsk: {
      text: info.selectionText,
      tabId: tab.id,
      windowId: tab.windowId,
      at: Date.now(),
    },
  });
});
