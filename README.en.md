# ArkFlow for Magpie 2.0.26

Use ArkFlow group models, bundled skills and company skills in stock Magpie. Magpie 0.1.5235 or newer is recommended.

## Installation and sign-in

1. Search for `arkflow` in Magpie Discover and install `arkflow-magpie-plugins`. If the community plugin list is unavailable, clear the search, paste `npm:arkflow-magpie-plugins` into the install field at the bottom of Discover and select **Install**. The CLI equivalent is `magpie plugin add npm:arkflow-magpie-plugins`. Alternatively, extract `arkflow-magpie-plugins-2.0.26-production.zip` into a permanent folder. Add the folder containing `package.json` on Magpie’s Plugins page. When upgrading a directory installation, disable and remove the old plugin entry before adding the new folder.
2. Open ArkFlow in the sidebar and choose **Sign in to ArkFlow**. Sign in and confirm in your system browser. If the browser does not open, choose **Copy sign-in link** and paste it into a browser on the same computer. Older versions select the link for manual copying. Users upgrading from 1.7.1 authorize once again.
3. Return to Magpie to see progress. The plugin syncs models and skills, then sets up image generation. Select **Done** to enter the plugin. Each authorized model key gets a native provider. The plugin configures conversation protocols by group. Model selection, image/video configuration and inference use Magpie’s native settings. If no groups are available, check your platform account permissions.

The plugin connects to [ArkFlow](https://www.ycnovaflow.vip) and stores the account grant in its private directory. Signing out revokes this login and clears owned connections. Manually customized connections can produce a conflict. Installed skills remain in the Library.

To upgrade from `novaflow-magpie-plugins`, remove the old plugin in Magpie (there is no need to sign out of ArkFlow), then search for and install `arkflow-magpie-plugins`, or add the extracted new ZIP folder. Keep your Magpie data directory. Your sign-in, skills, and model references are preserved. Future updates use the new package name. Restore a custom plugin service port in its options if you used one. Previous versions remain available in the release history.

Background sync runs every 24 hours. Sign-in, plugin startup and **Sync now** trigger an immediate sync and restart the timer on completion. Each sync asks Magpie to refetch the models of each enabled ArkFlow group even when grants are unchanged. Disabled providers and manually modified connections are skipped.

Sync failures list the affected group, provider, and reason. Select **Reset** and confirm to restore that managed provider’s connection and fetch its models. Custom connection settings are removed. The provider’s ID, name, and enabled state are preserved.

After the ArkFlow server enables account group sync, the plugin syncs the model groups available to the account under the same permissions as the desktop app. ArkFlow supplies a plugin credential when a group has no suitable key. Domestic model groups use only the OpenAI-compatible Chat Completions URL. GPT groups use Responses, Claude groups use Anthropic Messages, and Gemini groups retain the native Gemini API and OpenAI-compatible endpoints.

Sign-in setup is limited to five built-in agents. Existing settings and assignments for other agents are preserved.

- **Codex, DeepSeek Harness, Claude Code** get an available ArkFlow GPT Sol model when they have no model selected, preferring stable groups. New sessions default to High effort where supported.
- For Codex connected through Magpie, setup enables background compaction. Memory extraction and consolidation use `gpt-6.1-terra` from the current synced provider or another synced provider, preferring stable groups. If unavailable, the previous memory settings remain in place.
- **Claude Desktop and WorkBuddy** keep their provider and model selections. Setup can link the image tool when already connected to Magpie, without switching the sign-in mode.

**Sync now** uses GPT Sol to repair stale ArkFlow model references and keeps the same Sol model when it is still available. Working choices, custom models, and explicitly disconnected agents are preserved.

## Skills

- **Plugin recommendations** ship in the package and are available offline while signed in. The first bundled skill extracts action items from meeting minutes. Install it into the Library, then choose which agents use it.
- **Company skills** come from the shared ArkFlow directory. After web, desktop or Magpie publication, company members see the same skill and version on their next sync. Automatic policies install or update the skill. On-demand policies wait for the user. Local edits and naming conflicts are preserved.
- **Share a local skill** by adding it to Magpie Library, selecting it in the plugin, reviewing its files and confirming. Use **Publish revision** from the existing company skill to update it. Sharing a bundled skill creates an independent company record. Administrators manage categories, availability, policies and terminal reports on the ArkFlow website.

### Resolving company skill conflicts

Select **Pending** in the store or **Resolve conflict** on a card. **Keep local** is the default. **Keep both** installs the company skill under a separate name and keeps using that name for updates. **Use company version** is available only for locally edited company skills managed by this plugin. It backs up the original files in `skill-backups` in the plugin’s private directory before replacement. Personal, bundled and other companies’ skills with the same name are preserved.

Remembering a choice applies only to this device, account, company and skill. Choose **Ask again** in the skill details to clear the rule. On-demand skills still require manual installation. If you keep the local copy, the management page receives a local change or name conflict report for any unapplied automatic update.

## Magpie settings

Setup runs after sign-in. Select **配置初始化** next to **Sync now** to run the same setup again. Setup sets Magpie’s longest context to 300K and selects **Default window** for long conversations in Codex and Claude Code. The plugin links the `magpie-image` MCP only to the connected agents listed above and selects `gpt-image-2.6` when available. Setup turns off automatic routing groups, opens Magpie at system login, selects the Daily channel, and enables automatic update checks, downloads and restarts. If the sidebar entry is missing, check that the plugin folder is enabled. Reopen the page or use Reconnect if its local service becomes unavailable.

Community plugin. Attribution and licenses: [LICENSE](LICENSE), [NOTICE](NOTICE), [Magpie styles](docs/MAGPIE-LICENSE). [简体中文](README.md)
