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

  // Automatically group tabs by folder rules (folder = workspace folder name).
  type FolderRule = { folder: string; group: string; color?: string };
  const readRules = () => vscode.workspace.getConfiguration('tabPalette').get<FolderRule[]>('folderRules', []);
  let previousRules = readRules();
  let ruleQueue: Promise<void> = Promise.resolve();

  const allTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs);

  // moveFrom: folder name -> the group its tabs have to leave.
  async function applyFolderRules(tabs: readonly vscode.Tab[], moveFrom: Map<string, string>): Promise<void> {
    const rules = readRules();

    for (const tab of tabs) {
      const input = tab.input;
      if (
        !(input instanceof vscode.TabInputText) &&
        !(input instanceof vscode.TabInputNotebook) &&
        !(input instanceof vscode.TabInputCustom)
      ) {
        continue;
      }

      const folder = vscode.workspace.getWorkspaceFolder(input.uri)?.name;
      const rule = rules.find((r) => r.folder === folder);
      if (!folder || !rule?.group.trim()) {
        continue;
      }

      // Keep manual groups, unless the tab has to follow a changed rule.
      const uri = input.uri.toString();
      const own = store.groupOf(uri);
      if (own && own.name !== moveFrom.get(folder)) {
        continue;
      }

      const name = rule.group.trim();
      const group =
        store.all().find((g) => g.name === name && !g.closed) ?? store.all().find((g) => g.name === name);
      if (group) {
        store.setClosed(group.id, false);
        store.addUris(group.id, [uri]);
      } else {
        store.create(name, isGroupColor(rule.color) ? rule.color : store.nextColor(), [uri]);
      }

      await layout.unpin([uri]);
      await layout.placeInGroup([uri]);
    }
  }

  // The color chosen in the rule wins over the group's current color.
  const syncRuleColors = () => {
    for (const rule of readRules()) {
      if (!isGroupColor(rule.color)) continue;
      for (const group of store.all()) {
        if (group.name === rule.group.trim()) store.setColor(group.id, rule.color);
      }
    }
  };


  const scheduleFolderRules = (tabs: readonly vscode.Tab[], moveFrom = new Map<string, string>()) => {
    ruleQueue = ruleQueue
      .then(() => applyFolderRules(tabs, moveFrom))
      .catch((err) => console.error('TabPalette folder rules:', err));
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('tabPalette.folderRules')) {
        return;
      }

      const rules = readRules();
      const before = previousRules;
      previousRules = rules;
      const moveFrom = new Map<string, string>();

      for (const rule of rules) {
        // Same folder, or a renamed one (the old name no longer has a rule).
        const old =
          before.find((r) => r.folder === rule.folder) ??
          before.find((r) => r.group === rule.group && !rules.some((n) => n.folder === r.folder));
        const name = rule.group.trim();

        if (old && old.group.trim() !== name) {
          const oldName = old.group.trim();
          const oldGroup = store.all().find((g) => g.name === oldName);
          const shared = rules.some((r) => r.group.trim() === oldName);
          const exists = store.all().some((g) => g.name === name);
          if (oldGroup && !shared && !exists) {
            store.rename(oldGroup.id, name);
          } else {
            moveFrom.set(rule.folder, oldName);
          }
        }

      }

      syncRuleColors();

      // Also group the tabs that are already open.
      scheduleFolderRules(allTabs(), moveFrom);
    }),

    // A folder added or renamed: a rule may only match now.
    vscode.workspace.onDidChangeWorkspaceFolders(() => scheduleFolderRules(allTabs())),

    vscode.window.tabGroups.onDidChangeTabs((e) => scheduleFolderRules(e.opened)),
  );

  // Fix groups saved with an automatic color, then group the open tabs.
  syncRuleColors();
  scheduleFolderRules(allTabs());

  return { store, settings, layout, sidebar, startBridge };
}
