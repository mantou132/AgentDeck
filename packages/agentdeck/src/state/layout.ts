import { addListener } from '@mantou/gem/lib/utils';
import { agentdeckStore } from 'src/state/store';

// iPad (except mini in portrait), unfolded foldables and dual-screen devices spanning the hinge; phones in landscape are too short.
const wideQuery = matchMedia('(min-width: 800px) and (min-height: 500px), (horizontal-viewport-segments: 2)');

/** `tauri-plugin-edge-to-edge` updates `--keyboard-height` inline on `:root` as the soft keyboard opens and closes. */
const isKeyboardOpen = () =>
  typeof document !== 'undefined' &&
  Number.parseFloat(document.documentElement.style.getPropertyValue('--keyboard-height')) > 0;

export const layoutStore = createStore({ wide: wideQuery.matches, keyboardOpen: isKeyboardOpen() });

addListener(wideQuery, 'change', () => layoutStore({ wide: wideQuery.matches }));

if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
  new MutationObserver(() => {
    const keyboardOpen = isKeyboardOpen();
    if (keyboardOpen !== layoutStore.keyboardOpen) layoutStore({ keyboardOpen });
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
}

/** The session list sits in a sidebar beside the global Stack, see `agentdeck-sidebar`. */
export const isSplitView = () => layoutStore.wide && Boolean(agentdeckStore.settings.relayId);
