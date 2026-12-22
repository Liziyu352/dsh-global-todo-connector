/**
 * Config schema builder — NOT a module-level schema.
 *
 * The settings service reads `entry.fiber.runtime.Config` from the entry's
 * module namespace (`packages/settings/settings/src/index.ts`), and cordis
 * validates the plugin config through that same schema
 * (`vendor/cordis/src/fiber.ts` `resolveConfig`). Both read it *after* `apply`
 * has run, which is why the entry point declares `export let Config` and fills
 * it from inside `apply` — a module-level import would be frozen before the
 * profile is known.
 *
 * A bare `import '@deepseek-ai/schemastery'` cannot be used: a link-installed
 * plugin is normalized to its real checkout path, and Node then walks up from
 * there, where no `node_modules` exists. Resolution must be anchored at the
 * profile instead — see `loadSchemastery` in `index.js`.
 *
 * Only `.volatile()` fields reach the settings form
 * (`packages/settings/settings/src/schema.ts` `volatileForm`). An ordinary
 * field is invisible there by design: editing it would restart the plugin.
 *
 * @param {Function} z the schemastery module (`z.object`, `z.string`, …)
 * @param {object} defaults the plugin defaults, so schema and merge agree
 * @returns {object} the Config schema
 */
export function buildConfigSchema(z, defaults) {
  return z.object({
    storePath: z.string().default(defaults.storePath).volatile(),
    dataDir: z.string().default(defaults.dataDir).volatile(),
    // `hub` itself stays a plain object: a volatile field's parent must not be
    // volatile (`volatileForm` stops at the nearest volatile ancestor, so a
    // volatile `hub` would collapse the hub fields into one opaque node).
    hub: z.object({
      url: z.string().default(defaults.hub.url).volatile(),
      token: z.string().role('secret').default(defaults.hub.token).volatile(),
      instance: z.string().default(defaults.hub.instance).volatile(),
      timeoutMs: z.number().default(defaults.hub.timeoutMs).volatile(),
      mirror: z.boolean().default(defaults.hub.mirror).volatile(),
      mirrorIntervalMs: z.number().default(defaults.hub.mirrorIntervalMs).volatile(),
    }).default(defaults.hub),
    fileProxy: z.string().default(defaults.fileProxy).volatile(),
    tools: z.boolean().default(defaults.tools).volatile(),
    routes: z.boolean().default(defaults.routes).volatile(),
    schedule: z.boolean().default(defaults.schedule).volatile(),
    // Second role, first-class: these three select where the configuration page
    // itself lives, so they must be editable from the page they control. They
    // are volatile for the same reason as everything else (no plugin restart),
    // and the client seats follow them through the synced config.
    settingsPage: z.boolean().default(defaults.settingsPage).volatile(),
    detailPage: z.boolean().default(defaults.detailPage).volatile(),
    sidebarTab: z.boolean().default(defaults.sidebarTab).volatile(),
  })
}
