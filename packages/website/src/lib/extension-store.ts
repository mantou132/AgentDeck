export const CHROME_EXTENSION_URL =
  'https://chromewebstore.google.com/detail/agentdeck/fonofgghekigmicgdlbhhgalghomichg';
export const EDGE_EXTENSION_URL = 'https://microsoftedge.microsoft.com/addons/detail/eaonfpdkpalclnakohekkdcjifedibho';
export const FIREFOX_EXTENSION_URL = 'https://addons.mozilla.org/firefox/addon/agentdeck/';

/** Store for the browser in `userAgent`; mobile browsers have no extension stores. */
export function extensionStoreUrl(userAgent: string) {
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(userAgent)) return;
  if (/Firefox\/|FxiOS/i.test(userAgent)) return FIREFOX_EXTENSION_URL;
  if (/Edg\//i.test(userAgent)) return EDGE_EXTENSION_URL;
  if (/Chrome\/|Chromium\//i.test(userAgent)) return CHROME_EXTENSION_URL;
}
