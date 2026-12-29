chrome.action.onClicked.addListener(async tab => {
  if (!tab.url?.startsWith('https://discord.com/')) return chrome.tabs.create({ url: 'https://discord.com/channels/@me' });
  const inTab = async func => (await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func }))[0].result;
  // The files in the folder are newer than what Chrome loaded: load them, then refresh Discord. Never during a grab.
  const onDisk = await (await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' })).json();
  const busy = () => inTab(() => !window.dispatchEvent(new CustomEvent('discord-grabbifier-busy', { cancelable: true })));
  if (onDisk.version !== chrome.runtime.getManifest().version && !await busy()) {
    await inTab(() => { setTimeout(() => location.reload(), 1500); });
    return chrome.runtime.reload();
  }
  const ready = await inTab(() => !window.dispatchEvent(new CustomEvent('discord-grabbifier-toggle', { cancelable: true })));
  // The tab was open before the extension was installed or updated.
  if (!ready) chrome.tabs.reload(tab.id);
});
