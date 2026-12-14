import {
  type SetMenuItemsOptions,
  clearMenuItems as tauriClearMenuItems,
  setMenuItems as tauriSetMenuItems,
} from 'tauri-plugin-selection-menu-api';

export const setSelectionMenuItems = async (options: SetMenuItemsOptions) => {
  try {
    await tauriSetMenuItems(options);
  } catch {
    // Ignore unsupported environments (e.g. desktop/browser)
  }
};

export const clearSelectionMenuItems = async () => {
  try {
    await tauriClearMenuItems();
  } catch {
    // Ignore unsupported environments (e.g. desktop/browser)
  }
};
