# dsh-ui-optimize

English | [中文](README.zh.md)

A collection of switches that tune how DeepSeek Harness looks and behaves — the whole interface, not a few named screens. Each switch works on its own, and more arrive as the shell grows.

Today: a **theme gallery** of eight minimalist themes (each defining one palette for light and one for dark), **sidebar panel folding** — the panel rows collapse into a single **Panels** entry that opens a two-column launcher — the **desktop Reload/Restart buttons** at the sidebar foot, and an **Updates tab** in the plugin page that upgrades installed plugins one at a time.

Colours travel only through `ctx.theme.overrideTokens`, as a single layer of theme variables. No structural CSS is injected and no other plugin's DOM is read, so an upstream redesign can at worst make the colours inert — it cannot break the layout.

## Install

Install `@moonsand/dsh-ui-optimize` from the GUI plugin manager. Requires `engines.dsh >= 0.2.1-rc.3`.

## Use

Open **Settings → UI Optimize**.

### Themes

Celadon, Linen, Cream, Graphite, Indigo, Slate, Sage, Rose. Picking a card recolours the whole interface; **Default** restores the stock look. Every theme defines one palette for light and one for dark — switching Appearance between them carries the theme along, so there is no separate version to pick.

### Desktop actions

Two switches control the sidebar-foot buttons:

- **Reload UI** — reloads the page and client plugins only; the Host and running tasks keep going. **Desktop app only**: browser shells such as fnOS already ship their own refresh entry, so this switch stays off there and cannot be turned on
- **Restart app** — restarts the whole app including its Host; interrupts the current conversation. **Desktop app only**: a browser session does not own the process that would have to be restarted

### Sidebar

A switch folds the panel rows in the left rail into a single **Panels** entry. Clicking it opens a two-column launcher with the panel icons, a title and count, a search box once there are more than seven panels, and keyboard control (↑ ↓ to move, Enter to open, Esc to close). Panels that register later — including ones added by other plugins — are picked up on the next open, so nothing silently disappears from the list.

The entry calls the shell's own panel-selection API instead of synthesising clicks. A watchdog measures the folded row after mount and on every resize: if it cannot be measured, the switch turns itself off and the native sidebar comes back rather than leaving an empty rail.

The **More** row keeps its own line. Folding it in was tried and dropped: the shell's overflow menu only opens from a trusted click, which a plugin cannot produce, and the synthetic pointer events that came close also closed the launcher through the shell's click-outside handler.

The launcher follows the pattern of the community plugin [dsh-sidebar-shelf](https://github.com/wumouren114/dsh-sidebar-shelf): register a real rail row, hide the rest with one scoped CSS rule, enumerate entries through the slot API, and select a panel through the shell's own API rather than by faking clicks.

### Updates

The plugin page gets an **Updates** tab. It reads what is installed from the host's own plugin manager and each package's newest release and publish time from the npm registry — no marketplace plugin involved. Only plugins whose **newest release was published at least 24 hours ago** are picked by *Update all*: anything younger is listed with the time left and skipped (a release from hours ago can still be withdrawn or patched), and a release whose publish time cannot be read is skipped too — the rule cannot be confirmed, so it is not claimed. Releases the host marks **incompatible with the running DSH version** (its `engines.dsh` or a DSH peer package is not satisfied) get their own section, state the version they need, and are never picked by *Update all*. Plugins installed from a local `link:` or a git source stay out of the list — updating them would overwrite the checkout.

Clicking *Update all* hands the batch to this plugin's Host half, which works in the background and installs **one plugin at a time** with the pnpm bundled in the DSH runtime (backing up the profile `package.json` before each one). A plugin that fails has only its own `package.json` restored; the rest carry on. Only one restart batch runs at a time — a second request is refused while a batch is in progress — and rows that need a restart (queued, updating or updated) stay in the *Needs a restart* section until the app restarts. When the batch finishes with at least one package installed, the Host restarts the app itself, so the new versions load. Per-row progress and verdicts come from the install log written by the background script (`%TEMP%\.ui-optimize\apply.log`; the equivalent path under `$TMPDIR` on Linux). The panel does not show the raw log pane; read that file when troubleshooting.

If the host's plugin manager is unavailable, the tab says so along with the reason instead of pretending to check.

## Known limitations

- The theme choice lives in browser `localStorage`; it is lost with the browser profile or site data
- Plugins installed from a local `link:` or a git source are not offered in Updates; *Update all* only upgrades releases on the npm registry that are at least 24 hours old, and the app needs a restart before the new versions load
- Reload and Restart are **desktop-app only**: in a browser both switches are disabled and the sidebar-foot buttons are not rendered at all — the fnOS shell already provides its own refresh and restart entries
- The restart action is a process-level operation that cannot be verified automatically
- The **More** row is not folded; it stays in the native rail
- The launcher keeps the shell's own panel order — it does not sort, pin or reorder
- Sidebar folding and `dsh-sidebar-shelf` rewrite the same rail; enable one of them, not both

## Development

```
node scripts/smoke.mjs
```

The smoke test covers the assembly contract only: the three runtime files parse, the theme table is complete (8 themes × 10 tokens × 2 schemes), and the published identity plus `engines.dsh` are intact. It does **not** check whether the palettes look right or whether the sidebar launcher opens.

## License

MIT
