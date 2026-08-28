/**
 * background.js — opens / focuses the standalone monitor window.
 * The window id is kept in chrome.storage.session because the MV3 service
 * worker is torn down between events (a plain module variable would be lost).
 */

const WIN_KEY = "monitorWindowId";

async function getWindowId() {
  const { [WIN_KEY]: id } = await chrome.storage.session.get(WIN_KEY);
  return typeof id === "number" ? id : null;
}

async function setWindowId(id) {
  await chrome.storage.session.set({ [WIN_KEY]: id });
}

async function createMonitorWindow() {
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL("panel.html"),
    type: "popup",
    width: 300,
    height: 560,
    focused: true,
  });
  await setWindowId(win.id);
}

chrome.action.onClicked.addListener(async () => {
  // Always open/focus the monitor window. If no Meet tab is present, the panel
  // itself reports "Meet タブが見つかりません" — no need to inject an alert
  // (which would require the "scripting" permission).
  const id = await getWindowId();
  if (id !== null) {
    try {
      await chrome.windows.update(id, { focused: true });
      return;
    } catch (_) {
      // window was closed — fall through and recreate
    }
  }
  await createMonitorWindow();
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  const id = await getWindowId();
  if (windowId === id) await setWindowId(null);
});
