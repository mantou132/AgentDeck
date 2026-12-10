chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true });

// Firefox: `sidebarAction` is not in the Chrome types.
const { sidebarAction } = chrome as typeof chrome & { sidebarAction?: { open: () => Promise<void> } };
chrome.action?.onClicked?.addListener(() => sidebarAction?.open());

// Reload the daemon's local setup page so the newly installed content script
// can complete pairing without a cross-origin request to localhost.
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason !== 'install') return;
  void refreshPairingPage().catch((error) => console.error('AgentDeck pairing page refresh failed', error));
});

async function refreshPairingPage() {
  const localTabs = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
  const reloads = localTabs.flatMap(({ id, url }) =>
    id !== undefined && url && isPairingPageUrl(url) ? [chrome.tabs.reload(id)] : [],
  );
  if (reloads.length) {
    await Promise.all(reloads);
  }
}

function isPairingPageUrl(value: string) {
  const url = new URL(value);
  return (
    url.hostname === '127.0.0.1' &&
    url.pathname === '/' &&
    url.searchParams.get('agentdeck_pair') === '1' &&
    /^[A-Za-z0-9_-]+$/.test(url.searchParams.get('token') ?? '')
  );
}
