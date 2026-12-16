/* ============================================================
   Row 79 (O12): the application menu purr sets instead of Electron's
   default one.

   Electron 45 (docs/api/menu.md): "The default menu will be created
   automatically if the app does not set one. It contains standard items
   such as File, Edit, View, and Window." Its View menu carries Reload
   (Ctrl/Cmd+R), Force Reload and Toggle Developer Tools (Ctrl+Shift+I /
   Alt+Cmd+I), its File/Window menus Close (Ctrl/Cmd+W): in the shipped app
   a stray Ctrl+R reloaded the window mid-run, Ctrl+Shift+I opened the
   devtools and Ctrl+W closed purr. On Windows and Linux the frameless
   window shows no menu bar, but menu-item.md: "accelerators always work
   when items are hidden on Windows and Linux".

   The menu purr sets keeps what typing needs: an Edit menu of roles
   (undo, redo, cut, copy, paste, select all; menu-item.md roles) on every
   OS, and on macOS the app menu (role appMenu: About, Services, Hide,
   Quit). On macOS the edit shortcuts are menu commands sent to the first
   responder (menu.md: sendActionToFirstResponder "is used for emulating
   default macOS menu behaviors", "Usually you would use the role
   property"), so the Edit roles stay in the menu; the docs do not spell
   out that Cmd+C needs them, which is why they are kept on every OS
   rather than tested away. A dev build (not packaged) also gets a View
   menu with Reload and Toggle Developer Tools.

   Pure: builds the template; index.ts hands it to Menu.buildFromTemplate.
   ============================================================ */
import type { MenuItemConstructorOptions } from 'electron'

/** The roles the shipped app must never carry (the row's surprises). */
export const FORBIDDEN_PACKAGED_ROLES = ['reload', 'forceReload', 'toggleDevTools', 'close'] as const

const EDIT_ITEMS: MenuItemConstructorOptions[] = [
  { role: 'undo' },
  { role: 'redo' },
  { type: 'separator' },
  { role: 'cut' },
  { role: 'copy' },
  { role: 'paste' },
  { role: 'selectAll' },
]

/** The menu template for `platform`; `packaged` false (a dev build) adds
    the View menu with Reload and the devtools. */
export function appMenuTemplate(platform: NodeJS.Platform, packaged: boolean): MenuItemConstructorOptions[] {
  const menu: MenuItemConstructorOptions[] = []
  if (platform === 'darwin') menu.push({ role: 'appMenu' })
  menu.push({ label: 'Edit', submenu: EDIT_ITEMS.map((i) => ({ ...i })) })
  if (!packaged) {
    menu.push({ label: 'View', submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }] })
  }
  return menu
}

/** Every role in a template, submenus included (the tests read it). */
export function menuRoles(template: readonly MenuItemConstructorOptions[]): string[] {
  const out: string[] = []
  for (const item of template) {
    if (typeof item.role === 'string') out.push(item.role)
    if (Array.isArray(item.submenu)) out.push(...menuRoles(item.submenu))
  }
  return out
}
