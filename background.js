chrome.action.onClicked.addListener(async tab => {
  if (!tab.url?.startsWith('https://discord.com/')) return chrome.tabs.create({ url: 'https://discord.com/channels/@me' });
  const [{ result: ready }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    func: () => !window.dispatchEvent(new CustomEvent('discord-grabbifier-toggle', { cancelable: true })),
  });
  // The tab was open before the extension was installed or updated.
  if (!ready) chrome.tabs.reload(tab.id);
});
