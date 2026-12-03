/** One action of the "Set up devices" right-click menu (`SetupContextMenu.vue`). */
export interface MenuItem {
  label: string;
  action: () => void;
}
