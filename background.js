// Clicking the toolbar icon opens the downloader tab, or focuses it if it is already open.
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('downloader.html');
  const [existing] = await chrome.runtime.getContexts({ contextTypes: ['TAB'], documentUrls: [url] });
  if (existing && existing.tabId >= 0) {
    await chrome.tabs.update(existing.tabId, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
});
