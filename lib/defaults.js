/** Plugin defaults — the single source both the manual merge and the Config schema read. */

export const DEFAULTS = {
  storePath: '',
  dataDir: '',
  hub: {
    url: '',
    token: '',
    instance: '',
    timeoutMs: 8000,
    // V2: keep the hub's central todo-store and this instance's local
    // todos.json (the upstream dsh-global-todo plugin's file) in sync both
    // ways. Enabled whenever hub.url is configured; intervalMs is the
    // background reconcile period.
    mirror: true,
    mirrorIntervalMs: 15000,
  },
  fileProxy: '',
  tools: true,
  routes: true,
  schedule: true,
  // Where the configuration UI itself lives. Three seats exist: the General
  // row inside the bottom-left settings panel (settingsPage), the plugin
  // detail page (detailPage) and a dedicated sidebar tab (sidebarTab).
  // Per the user's standing requirement only the settings page is enabled
  // out of the box; the other two are opt-in. All three render the same
  // field set.
  settingsPage: true,
  detailPage: false,
  sidebarTab: false,
}
