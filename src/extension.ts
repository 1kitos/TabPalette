// Automatically group newly opened tabs by Workspace Manager folder rules.
type FolderRule = {
  folder: string;
  group: string;
  color?: string;
};

const readRules = (): FolderRule[] =>
  vscode.workspace
    .getConfiguration('tabPalette')
    .get<FolderRule[]>('folderRules', []);

let previousRules = readRules();

async function applyFolderRules(tabs: readonly vscode.Tab[]): Promise<void> {
  const rules = readRules();

  for (const tab of tabs) {
    if (!(tab.input instanceof vscode.TabInputText)) {
      continue;
    }

    const uri = tab.input.uri;
    const uriString = uri.toString();

    // Never override a tab that already belongs to a group.
    if (store.groupOf(uriString)) {
      continue;
    }

    // Workspace Manager stores the workspace root name in rule.folder.
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);

    if (!workspaceFolder) {
      continue;
    }

    const rule = rules.find(
      (r) => r.folder === workspaceFolder.name,
    );

    if (!rule || !rule.group.trim()) {
      continue;
    }

    let group = store.all().find(
      (g) => g.name === rule.group && !g.closed,
    );

    if (!group) {
      // Reopen an existing closed group instead of creating a duplicate.
      group = store.all().find((g) => g.name === rule.group);

      if (group) {
        store.setClosed(group.id, false);
      } else {
        const color = isGroupColor(rule.color)
          ? rule.color
          : store.nextColor();

        group = store.create(rule.group, color);
      }
    }

    if (isGroupColor(rule.color)) {
      store.setColor(group.id, rule.color);
    }

    store.addUris(group.id, [uriString]);

    await layout.unpin([uriString]);
    await layout.placeInGroup([uriString]);
  }
}

context.subscriptions.push(
  // Update existing groups when Workspace Manager changes its rules.
  vscode.workspace.onDidChangeConfiguration((event) => {
    if (!event.affectsConfiguration('tabPalette.folderRules')) {
      return;
    }

    const rules = readRules();

    for (const rule of rules) {
      const previousRule =
        previousRules.find((r) => r.folder === rule.folder) ??
        previousRules.find((r) => r.group === rule.group);

      const previousGroupName = previousRule?.group ?? rule.group;

      const group = store.all().find(
        (g) => g.name === previousGroupName,
      );

      if (!group) {
        continue;
      }

      if (group.name !== rule.group) {
        store.rename(group.id, rule.group);
      }

      if (isGroupColor(rule.color)) {
        store.setColor(group.id, rule.color);
      }
    }

    previousRules = rules;
  }),

  // Automatically group newly opened tabs.
  vscode.window.tabGroups.onDidChangeTabs(async (event) => {
    await applyFolderRules(event.opened);
  }),
);

// Also process tabs that were already open when the extension activated.
void applyFolderRules(
  vscode.window.tabGroups.all.flatMap((group) => group.tabs),
);