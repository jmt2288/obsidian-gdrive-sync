import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type SimpleGDriveSyncPlugin from "./main";

export class SimpleGDriveSyncSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: SimpleGDriveSyncPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Simple Google Drive Sync" });

    containerEl.createEl("h3", { text: "Google Account & OAuth" });

    new Setting(containerEl)
      .setName("Google OAuth Client ID")
      .setDesc(
        "From your personal Google Cloud Console project (Application type: TVs and Limited Input devices)."
      )
      .addText((text) =>
        text
          .setPlaceholder("1234567890-abc...apps.googleusercontent.com")
          .setValue(this.plugin.settings.clientId)
          .onChange(async (value) => {
            this.plugin.settings.clientId = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Google OAuth Client Secret")
      .setDesc(
        "Stored only locally in this vault's plugin data (never synced). Leave empty only if your client has no secret."
      )
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("GOCSPX-...")
          .setValue(this.plugin.settings.clientSecret)
          .onChange(async (value) => {
            this.plugin.settings.clientSecret = value.trim();
            await this.plugin.saveSettings();
          });
      });

    const isSignedIn = Boolean(this.plugin.settings.refreshToken);
    const statusSetting = new Setting(containerEl)
      .setName("Connection status")
      .setDesc(
        isSignedIn
          ? "Signed in with drive.file scope (this plugin can only access files it creates)."
          : "Not signed in yet."
      );

    const badge = statusSetting.nameEl.createSpan({
      text: isSignedIn ? " Connected" : " Disconnected",
      cls: `sgds-status-badge ${
        isSignedIn ? "sgds-status-connected" : "sgds-status-disconnected"
      }`,
    });
    badge.style.marginLeft = "8px";

    if (isSignedIn) {
      statusSetting.addButton((btn) =>
        btn.setButtonText("Sign out").onClick(async () => {
          await this.plugin.signOut();
          new Notice("Signed out of Google Drive.");
          this.display();
        })
      );
    } else {
      statusSetting.addButton((btn) =>
        btn
          .setButtonText("Sign in with Google")
          .setCta()
          .onClick(() => {
            this.plugin.openAuthModal(() => this.display());
          })
      );
    }

    containerEl.createEl("h3", { text: "Sync Settings" });

    new Setting(containerEl)
      .setName("Remote Google Drive folder")
      .setDesc(
        "Folder name in the root of your Google Drive. Use the exact same name on Desktop and iPhone."
      )
      .addText((text) =>
        text
          .setPlaceholder("ObsidianVault")
          .setValue(this.plugin.settings.remoteFolderName)
          .onChange(async (value) => {
            const trimmed = value.trim() || "ObsidianVault";
            if (trimmed !== this.plugin.settings.remoteFolderName) {
              this.plugin.settings.remoteFolderName = trimmed;
              this.plugin.settings.remoteFolderId = "";
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Auto-sync on startup")
      .setDesc("Automatically sync shortly after Obsidian finishes loading.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoSyncOnStartup)
          .onChange(async (value) => {
            this.plugin.settings.autoSyncOnStartup = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Auto-sync interval (minutes)")
      .setDesc("How often to sync in the background while Obsidian is open. Set to 0 to disable.")
      .addText((text) =>
        text
          .setPlaceholder("10")
          .setValue(String(this.plugin.settings.autoSyncIntervalMinutes))
          .onChange(async (value) => {
            const parsed = Number(value.trim());
            if (!Number.isNaN(parsed) && parsed >= 0) {
              this.plugin.settings.autoSyncIntervalMinutes = Math.floor(parsed);
              await this.plugin.saveSettings();
              this.plugin.configureAutoSyncInterval();
            }
          })
      );

    new Setting(containerEl)
      .setName("Ignore patterns")
      .setDesc(
        "One pattern per line (e.g. .obsidian/, .trash/, *.tmp). This plugin's own folder is always excluded for security."
      )
      .addTextArea((area) => {
        area.inputEl.rows = 6;
        area.inputEl.cols = 32;
        area
          .setValue(this.plugin.settings.ignorePatterns.join("\n"))
          .onChange(async (value) => {
            this.plugin.settings.ignorePatterns = value
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          });
      });

    containerEl.createEl("h3", { text: "Actions & Status" });

    const lastSyncLabel = this.plugin.settings.lastSyncTime
      ? new Date(this.plugin.settings.lastSyncTime).toLocaleString()
      : "Never";

    new Setting(containerEl)
      .setName("Sync now")
      .setDesc(`Last sync: ${lastSyncLabel}`)
      .addButton((btn) =>
        btn
          .setButtonText("Sync now")
          .setCta()
          .onClick(async () => {
            await this.plugin.runSync(true);
            this.display();
          })
      );

    new Setting(containerEl)
      .setName("Reset local sync state")
      .setDesc(
        "Clears the local sync history cache without deleting any local or Google Drive files. Useful if switching remote folders."
      )
      .addButton((btn) =>
        btn
          .setButtonText("Reset sync state")
          .setWarning()
          .onClick(async () => {
            await this.plugin.resetSyncState();
            new Notice("Local sync state cleared.");
            this.display();
          })
      );
  }
}
