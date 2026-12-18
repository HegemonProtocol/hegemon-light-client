// The worker just opens or focuses the extension's own tab. Synchronization
// lives in the page, so suspending this MV3 worker cannot interrupt it.
async function openDashboard() {
  const url = chrome.runtime.getURL("index.html");
  const [existing] = await chrome.runtime.getContexts({ contextTypes: ["TAB"], documentUrls: [url] });
  if (existing) {
    await chrome.tabs.update(existing.tabId, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}
chrome.action.onClicked.addListener(openDashboard);
