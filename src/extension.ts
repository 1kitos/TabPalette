import * as vscode from 'vscode';
import { Bridge } from './bridge';
import { registerCommands } from './commands';
import { registerContextKeys } from './contextKeys';
import { Layout } from './layout';
import { MembershipTracker } from './membership';
import { isGroupColor } from './model';
import { registerPatchCommands } from './patchCommands';
import { SettingsWatcher } from './settings';
import { ShortcutWatcher } from './shortcuts';
import { GroupStore } from './store';
import { registerFileSync } from './fileSync';
import { SIDEBAR_VIEW_ID, SidebarProvider } from './sidebar';
import { registerSidebarTabCommands } from './sidebarTabCommands';
import { CloseGuard } from './tabs';

/** Returned from activate() so the integration tests can reach the extension's state. */
export interface TabGroupsApi {
  store: GroupStore;
  layout: Layout;
  /** The Tab Groups view in the side bar. */
  sidebar: SidebarProvider;
  /** The user's settings. */
  settings: SettingsWatcher;
  /** Starts the bridge to the tab bar UI (normally started when the patch is enabled). */
  startBridge: () => Promise<Bridge>;
}

export function activate(context: vscode.ExtensionContext): TabGroupsApi {
  const store = new GroupStore(context.workspaceState);
  const settings = new SettingsWatcher();
  const current = () => settings.current;
  const shortcuts = new ShortcutWatcher(context);
  const guard = new CloseGuard();
  const tracker = new MembershipTracker(store, guard);
  const layout = new Layout(store, tracker, guard);

  let bridge: Bridge | undefined;
  const handleUiAction = registerCommands(context, {
    store,
    guard,
    layout,
    bridge: () => bridge,
    editInSidebar: (id) => sidebar.editGroup(id),
    settings: current,
  });
  const sidebar = new SidebarProvider(context.extensionUri, store, layout, handleUiAction, () => bridge, current);
  // A changed setting redraws the tab bar and the side bar.
  settings.onDidChange(() => {
    bridge?.schedule();
    sidebar.refresh();
  });
  // The chips show the keys of "Go to Group N" (from the user's keybindings.json).
  shortcuts.onDidChange(() => bridge?.schedule());
  const startBridge = async () => {
    if (!bridge) {
      bridge = new Bridge(store, handleUiAction, undefined, (row, uri) => tracker.groupIn(row, uri), current, () => shortcuts.current);
      // The side bar shows the tab bar's selection.
      bridge.onDidChangeReport(() => sidebar.refresh());
      await bridge.start();
    }
    return bridge;
  };
  const stopBridge = () => {
    bridge?.dispose();
    bridge = undefined;
    sidebar.refresh();
  };

  context.subscriptions.push(store, settings, shortcuts, tracker, registerFileSync(store), registerContextKeys(store), { dispose: stopBridge });
  context.subscriptions.push(
    sidebar,
    vscode.window.registerWebviewViewProvider(SIDEBAR_VIEW_ID, sidebar),
    vscode.commands.registerCommand('tabPalette.searchTabs', () => sidebar.search()),
    vscode.commands.registerCommand('tabPalette.closeSearch', () => sidebar.closeSearch()),
  );
  registerSidebarTabCommands(context, layout);

  registerPatchCommands(context, {
    onEnabled: async () => {
      await startBridge();
    },
    onDisabled: stopBridge,
  });

  // Automatically group newly opened tabs by folder rules.
  type FolderRule = { folder: string; group: string; color?: string };
  const readRules = () => vscode.workspace.getConfiguration('tabPalette').get<FolderRule[]>('folderRules', []);
  let previousRules = readRules();

  context.subscriptions.push(
    // Changing a rule updates the group that already exists.
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('tabPalette.folderRules')) {
        return;
      }
      const rules = readRules();
      for (const rule of rules) {
        const old =
          previousRules.find((r : FolderRule) => r.folder === rule.folder) ?? previousRules.find((r : FolderRule) => r.group === rule.group);
        const group = store.all().find((g) => g.name === (old?.group ?? rule.group));
        if (!group) {
          continue;
        }
        store.rename(group.id, rule.group);
        if (isGroupColor(rule.color)) {
          store.setColor(group.id, rule.color);
        }
      }
      previousRules = rules;
    }),

    vscode.window.tabGroups.onDidChangeTabs(async (event) => {
      const rules = readRules();

      for (const tab of event.opened) {
        if (!(tab.input instanceof vscode.TabInputText)) {
          continue;
        }

        const uri = tab.input.uri;
        const filePath = vscode.workspace.asRelativePath(uri);
        const rule = rules.find(
          (r) => filePath === r.folder || filePath.startsWith(r.folder.replace(/\/$/, '') + '/'),
        );
        const uriString = uri.toString();

        // Do not interfere with existing manual groups.
        if (!rule || store.groupOf(uriString)) {
          continue;
        }

        const group = store.all().find((g) => g.name === rule.group && !g.closed);
        if (group) {
          store.addUris(group.id, [uriString]);
        } else {
          const color = isGroupColor(rule.color) ? rule.color : store.nextColor();
          store.create(rule.group, color, [uriString]);
        }

        await layout.unpin([uriString]);
        await layout.placeInGroup([uriString]);
      }
    }),
  );

  return { store, settings, layout, sidebar, startBridge };
}
