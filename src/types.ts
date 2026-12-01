export interface SyncedFileEntry {
  sha256: string;
  localMtime: number;
  localSize: number;
}

export interface PluginSettings {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: number;
  remoteFolderName: string;
  remoteFolderId: string;
  autoSyncOnStartup: boolean;
  autoSyncIntervalMinutes: number;
  ignorePatterns: string[];
  lastSyncTime: number | null;
}

export const HARD_EXCLUDED_PLUGIN_DIR = ".obsidian/plugins/simple-gdrive-sync";

export const DEFAULT_SETTINGS: PluginSettings = {
  clientId: "",
  clientSecret: "",
  accessToken: "",
  refreshToken: "",
  tokenExpiresAt: 0,
  remoteFolderName: "ObsidianVault",
  remoteFolderId: "",
  autoSyncOnStartup: true,
  autoSyncIntervalMinutes: 10,
  ignorePatterns: [
    ".obsidian/",
    ".trash/",
    ".git/",
    ".tasknotes/",
    ".agents/",
    ".DS_Store",
    "Thumbs.db",
    "desktop.ini",
  ],
  lastSyncTime: null,
};

export interface HttpRequest {
  url: string;
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
  arrayBuffer: ArrayBuffer;
}

export type HttpClient = (request: HttpRequest) => Promise<HttpResponse>;

export interface LocalFileMeta {
  path: string;
  mtime: number;
  size: number;
}

export interface RemoteFileMeta {
  id: string;
  path: string;
  name: string;
  sha256: string;
  modifiedTime: string;
  size: number;
}

export type SyncActionType =
  | "upload-new"
  | "upload-update"
  | "download-new"
  | "download-update"
  | "delete-remote"
  | "delete-local"
  | "conflict"
  | "record-unchanged"
  | "forget";

export interface SyncAction {
  type: SyncActionType;
  path: string;
  local?: LocalFileMeta & { sha256: string };
  remote?: RemoteFileMeta;
  previous?: SyncedFileEntry;
}

export interface SyncError {
  path: string;
  action: SyncActionType;
  message: string;
}

export interface SyncSummary {
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: string[];
  unchanged: number;
  errors: SyncError[];
}
