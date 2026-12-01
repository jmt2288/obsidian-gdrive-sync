import { Notice, Platform, Plugin, setIcon } from "obsidian";
import { DeviceAuthModal } from "./auth-modal";
import { DriveClient } from "./drive-client";
import { OAuthInvalidGrantError, OAuthTokens, TokenManager, TokenStore } from "./oauth";
import { SimpleGDriveSyncSettingTab } from "./settings-tab";
import { executeSync, RemoteStore } from "./sync-engine";
import { deserializeSyncState, serializeSyncState } from "./sync-state";
import { DEFAULT_SETTINGS, HttpClient, PluginSettings, SyncedFileEntry } from "./types";
import { createObsidianHttpClient, ObsidianVaultStore } from "./vault-adapter";

export default class SimpleGDriveSyncPlugin extends Plugin {
  settings: PluginSettings = { ...DEFAULT_SETTINGS };
  private syncState: Record<string, SyncedFileEntry> = {};
  private http!: HttpClient;
  private tokenManager!: TokenManager;
  private driveClient!: DriveClient;
  private vaultStore!: ObsidianVaultStore;
  private statusBarEl: HTMLElement | null = null;
  private statusBarTextEl: HTMLElement | null = null;
  private statusBarSyncBtn: HTMLButtonElement | null = null;
  private intervalId: number | null = null;
  private isSyncing = false;

  async onload(): Promise<void> {
    await this.loadSettings();
    await this.loadSyncState();

    this.http = createObsidianHttpClient();
    const tokenStore: TokenStore = {
      getCredentials: () => ({
        clientId: this.settings.clientId,
        clientSecret: this.settings.clientSecret,
        accessToken: this.settings.accessToken,
        refreshToken: this.settings.refreshToken,
        tokenExpiresAt: this.settings.tokenExpiresAt,
      }),
      saveTokens: async (tokens) => {
        this.settings.accessToken = tokens.accessToken;
        if (tokens.refreshToken) {
          this.settings.refreshToken = tokens.refreshToken;
        }
        this.settings.tokenExpiresAt = tokens.tokenExpiresAt;
        await this.saveSettings();
      },
      clearTokens: async () => {
        this.settings.accessToken = "";
        this.settings.refreshToken = "";
        this.settings.tokenExpiresAt = 0;
        await this.saveSettings();
      },
    };

    this.tokenManager = new TokenManager(this.http, tokenStore);
    this.driveClient = new DriveClient(this.http, this.tokenManager);
    this.vaultStore = new ObsidianVaultStore(this.app.vault.adapter);

    this.addRibbonIcon("refresh-cw", "Sync with Google Drive", () => {
      void this.runSync(true);
    });

    this.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => {
        void this.runSync(true);
      },
    });

    this.addCommand({
      id: "sign-in",
      name: "Sign in to Google Drive",
      callback: () => {
        this.openAuthModal();
      },
    });

    if (!Platform.isMobile) {
      this.statusBarEl = this.addStatusBarItem();
      this.statusBarEl.addClass("sgds-status-bar");
      this.statusBarTextEl = this.statusBarEl.createSpan({
        cls: "sgds-status-bar-text",
      });
      this.statusBarSyncBtn = this.statusBarEl.createEl("button", {
        cls: "sgds-status-bar-btn",
        attr: {
          type: "button",
          "aria-label": "Sync with Google Drive",
          title: "Sync with Google Drive",
        },
      });
      setIcon(this.statusBarSyncBtn, "refresh-cw");
      this.registerDomEvent(this.statusBarSyncBtn, "click", () => {
        void this.runSync(true);
      });
      this.updateStatusBar();
    }

    this.addSettingTab(new SimpleGDriveSyncSettingTab(this.app, this));

    this.app.workspace.onLayoutReady(() => {
      if (this.settings.autoSyncOnStartup && this.settings.refreshToken) {
        const timer = window.setTimeout(() => {
          void this.runSync(false);
        }, 3000);
        this.register(() => window.clearTimeout(timer));
      }
      this.configureAutoSyncInterval();
    });
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Record<string, unknown> | null;
    this.settings = {
      clientId:
        typeof loaded?.clientId === "string"
          ? loaded.clientId
          : DEFAULT_SETTINGS.clientId,
      clientSecret:
        typeof loaded?.clientSecret === "string"
          ? loaded.clientSecret
          : DEFAULT_SETTINGS.clientSecret,
      accessToken:
        typeof loaded?.accessToken === "string"
          ? loaded.accessToken
          : DEFAULT_SETTINGS.accessToken,
      refreshToken:
        typeof loaded?.refreshToken === "string"
          ? loaded.refreshToken
          : DEFAULT_SETTINGS.refreshToken,
      tokenExpiresAt:
        typeof loaded?.tokenExpiresAt === "number"
          ? loaded.tokenExpiresAt
          : DEFAULT_SETTINGS.tokenExpiresAt,
      remoteFolderName:
        typeof loaded?.remoteFolderName === "string"
          ? loaded.remoteFolderName
          : DEFAULT_SETTINGS.remoteFolderName,
      remoteFolderId:
        typeof loaded?.remoteFolderId === "string"
          ? loaded.remoteFolderId
          : DEFAULT_SETTINGS.remoteFolderId,
      autoSyncOnStartup:
        typeof loaded?.autoSyncOnStartup === "boolean"
          ? loaded.autoSyncOnStartup
          : DEFAULT_SETTINGS.autoSyncOnStartup,
      autoSyncIntervalMinutes:
        typeof loaded?.autoSyncIntervalMinutes === "number"
          ? loaded.autoSyncIntervalMinutes
          : DEFAULT_SETTINGS.autoSyncIntervalMinutes,
      ignorePatterns: Array.isArray(loaded?.ignorePatterns)
        ? loaded.ignorePatterns.filter((p): p is string => typeof p === "string")
        : [...DEFAULT_SETTINGS.ignorePatterns],
      lastSyncTime:
        typeof loaded?.lastSyncTime === "number" || loaded?.lastSyncTime === null
          ? loaded.lastSyncTime
          : DEFAULT_SETTINGS.lastSyncTime,
    };

    if (loaded && "syncState" in loaded) {
      await this.saveSettings();
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.updateStatusBar();
  }

  private getPluginDir(): string {
    const rawDir =
      this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    return rawDir.replace(/\\/g, "/").replace(/\/+$/, "");
  }

  private getSyncStatePath(): string {
    return `${this.getPluginDir()}/sync-state.json`;
  }

  async loadSyncState(): Promise<void> {
    const statePath = this.getSyncStatePath();
    try {
      const adapter = this.app.vault.adapter;
      if (!(await adapter.exists(statePath))) {
        this.syncState = {};
        return;
      }
      const raw = await adapter.read(statePath);
      this.syncState = deserializeSyncState(raw);
    } catch (err) {
      console.warn("[Simple Google Drive Sync] Failed to load sync-state.json:", err);
      this.syncState = {};
    }
  }

  async saveSyncState(): Promise<void> {
    const pluginDir = this.getPluginDir();
    const statePath = this.getSyncStatePath();
    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(pluginDir))) {
      await adapter.mkdir(pluginDir);
    }
    await adapter.write(statePath, serializeSyncState(this.syncState));
  }

  async resetSyncState(): Promise<void> {
    this.syncState = {};
    const statePath = this.getSyncStatePath();
    const adapter = this.app.vault.adapter;
    if (await adapter.exists(statePath)) {
      await adapter.remove(statePath);
    }
    this.settings.remoteFolderId = "";
    this.settings.lastSyncTime = null;
    await this.saveSettings();
  }

  configureAutoSyncInterval(): void {
    if (this.intervalId !== null) {
      window.clearInterval(this.intervalId);
      this.intervalId = null;
    }

    const minutes = this.settings.autoSyncIntervalMinutes;
    if (minutes > 0) {
      this.intervalId = this.registerInterval(
        window.setInterval(() => {
          if (this.settings.refreshToken) {
            void this.runSync(false);
          }
        }, minutes * 60 * 1000)
      );
    }
  }

  openAuthModal(onComplete?: () => void): void {
    const modal = new DeviceAuthModal(this.app, {
      http: this.http,
      clientId: this.settings.clientId,
      clientSecret: this.settings.clientSecret,
      onSuccess: async (tokens: OAuthTokens) => {
        this.settings.accessToken = tokens.access_token;
        if (tokens.refresh_token) {
          this.settings.refreshToken = tokens.refresh_token;
        }
        this.settings.tokenExpiresAt = Date.now() + tokens.expires_in * 1000;
        await this.saveSettings();
        onComplete?.();
      },
    });
    modal.open();
  }

  async signOut(): Promise<void> {
    this.settings.accessToken = "";
    this.settings.refreshToken = "";
    this.settings.tokenExpiresAt = 0;
    await this.saveSettings();
  }

  async runSync(manual: boolean): Promise<void> {
    if (this.isSyncing) {
      if (manual) {
        new Notice("Google Drive sync is already running.");
      }
      return;
    }

    if (!this.settings.clientId || !this.settings.refreshToken) {
      if (manual) {
        new Notice("Please configure your Google Client ID and sign in first.");
      }
      return;
    }

    this.isSyncing = true;
    this.updateStatusBar();
    if (manual) {
      new Notice("Syncing vault with Google Drive...");
    }

    try {
      const rootFolderId = await this.driveClient.ensureRootFolder(
        this.settings.remoteFolderName,
        this.settings.remoteFolderId || undefined
      );
      if (rootFolderId !== this.settings.remoteFolderId) {
        this.settings.remoteFolderId = rootFolderId;
        await this.saveSettings();
      }

      let folderCache = new Map<string, string>();
      const remoteStore: RemoteStore = {
        listFiles: async () => {
          const tree = await this.driveClient.listVaultTree(rootFolderId);
          folderCache = tree.folders;
          return tree.files;
        },
        uploadNew: (path, data) =>
          this.driveClient.uploadNewFile(rootFolderId, folderCache, path, data),
        updateFile: (fileId, path, data) =>
          this.driveClient.updateFileContent(fileId, path, data),
        downloadFile: (fileId) => this.driveClient.downloadFile(fileId),
        trashFile: (fileId) => this.driveClient.trashFile(fileId),
      };

      const { summary, updatedSyncState } = await executeSync(
        this.vaultStore,
        remoteStore,
        this.syncState,
        [...this.settings.ignorePatterns, `${this.getPluginDir()}/`]
      );

      this.syncState = updatedSyncState;
      this.settings.lastSyncTime = Date.now();
      await Promise.all([this.saveSyncState(), this.saveSettings()]);

      const parts: string[] = [];
      if (summary.uploaded > 0) parts.push(`${summary.uploaded} uploaded`);
      if (summary.downloaded > 0) parts.push(`${summary.downloaded} downloaded`);
      if (summary.deletedLocal > 0) parts.push(`${summary.deletedLocal} trashed locally`);
      if (summary.deletedRemote > 0) parts.push(`${summary.deletedRemote} trashed remotely`);
      if (summary.conflicts.length > 0) {
        parts.push(`${summary.conflicts.length} conflict(s) saved`);
      }

      const detail = parts.length > 0 ? parts.join(", ") : "Already up to date";
      if (summary.errors.length > 0) {
        new Notice(
          `Google Drive sync finished with ${summary.errors.length} error(s): ${summary.errors[0].path} (${summary.errors[0].message})`,
          8000
        );
      } else if (manual || parts.length > 0) {
        new Notice(`Google Drive sync: ${detail}`);
      }

      if (summary.conflicts.length > 0) {
        new Notice(
          `Conflict copy created: ${summary.conflicts.join(", ")}`,
          8000
        );
      }
    } catch (err) {
      if (err instanceof OAuthInvalidGrantError) {
        new Notice(err.message, 8000);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        if (manual) {
          new Notice(`Google Drive sync failed: ${message}`, 8000);
        } else {
          console.error("[Simple Google Drive Sync]", err);
        }
      }
    } finally {
      this.isSyncing = false;
      this.updateStatusBar();
    }
  }

  private updateStatusBar(): void {
    if (!this.statusBarEl || !this.statusBarTextEl) return;

    if (this.statusBarSyncBtn) {
      this.statusBarSyncBtn.disabled = this.isSyncing;
      this.statusBarSyncBtn.classList.toggle("is-syncing", this.isSyncing);
      const label = this.isSyncing
        ? "Syncing with Google Drive..."
        : "Sync with Google Drive";
      this.statusBarSyncBtn.setAttribute("aria-label", label);
      this.statusBarSyncBtn.setAttribute("title", label);
    }

    if (this.isSyncing) {
      this.statusBarTextEl.setText("GDrive: Syncing...");
      return;
    }
    if (!this.settings.refreshToken) {
      this.statusBarTextEl.setText("GDrive: Not signed in");
      return;
    }
    if (this.settings.lastSyncTime) {
      const timeStr = new Date(this.settings.lastSyncTime).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });
      this.statusBarTextEl.setText(`GDrive: ${timeStr}`);
    } else {
      this.statusBarTextEl.setText("GDrive: Ready");
    }
  }
}
