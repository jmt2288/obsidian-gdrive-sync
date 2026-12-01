import { sha256Base64Url } from "./sha256";
import {
  HARD_EXCLUDED_PLUGIN_DIR,
  LocalFileMeta,
  RemoteFileMeta,
  SyncAction,
  SyncedFileEntry,
  SyncSummary,
} from "./types";

export interface LocalStore {
  listFiles(ignorePatterns: string[]): Promise<LocalFileMeta[]>;
  readBinary(path: string): Promise<Uint8Array>;
  writeBinary(path: string, data: Uint8Array): Promise<LocalFileMeta>;
  deleteFile(path: string): Promise<void>;
}

export interface RemoteStore {
  listFiles(): Promise<Map<string, RemoteFileMeta>>;
  uploadNew(path: string, data: Uint8Array): Promise<RemoteFileMeta>;
  updateFile(fileId: string, path: string, data: Uint8Array): Promise<RemoteFileMeta>;
  downloadFile(fileId: string): Promise<Uint8Array>;
  trashFile(fileId: string): Promise<void>;
}

export interface LocalHashedFile extends LocalFileMeta {
  sha256: string;
}

export interface SyncExecutionResult {
  summary: SyncSummary;
  updatedSyncState: Record<string, SyncedFileEntry>;
}

/**
 * Normalizes a vault-relative path to forward slashes with no leading slash.
 */
export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

function globMatch(pattern: string, text: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(text);
}

/**
 * Checks whether a vault-relative path should be excluded from synchronization.
 * Always hard-excludes this plugin's own directory so OAuth credentials and tokens
 * in `data.json` are never synced even if ignore rules are customized.
 */
export function shouldIgnorePath(rawPath: string, ignorePatterns: string[]): boolean {
  const path = normalizePath(rawPath);
  if (!path) return true;

  if (
    path === HARD_EXCLUDED_PLUGIN_DIR ||
    path.startsWith(`${HARD_EXCLUDED_PLUGIN_DIR}/`)
  ) {
    return true;
  }

  const basename = path.split("/").pop() ?? path;

  for (const rawPattern of ignorePatterns) {
    const pattern = normalizePath(rawPattern.trim());
    if (!pattern) continue;

    if (pattern.endsWith("/")) {
      const dirPrefix = pattern.slice(0, -1);
      if (path === dirPrefix || path.startsWith(pattern)) {
        return true;
      }
      continue;
    }

    if (pattern.includes("*")) {
      if (globMatch(pattern, path) || (!pattern.includes("/") && globMatch(pattern, basename))) {
        return true;
      }
      continue;
    }

    if (pattern.includes("/")) {
      if (path === pattern || path.startsWith(`${pattern}/`)) {
        return true;
      }
    } else if (basename === pattern || path === pattern) {
      return true;
    }
  }

  return false;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Formats a safe conflict filename preserving the original extension and folder.
 */
export function makeConflictPath(
  originalPath: string,
  now: Date,
  existingPaths: Set<string>
): string {
  const normalized = normalizePath(originalPath);
  const lastSlash = normalized.lastIndexOf("/");
  const dir = lastSlash >= 0 ? normalized.slice(0, lastSlash + 1) : "";
  const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;

  const stamp =
    `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ` +
    `${pad2(now.getHours())}-${pad2(now.getMinutes())}-${pad2(now.getSeconds())}`;

  const lastDot = fileName.lastIndexOf(".");
  const hasExtension = lastDot > 0;
  const stem = hasExtension ? fileName.slice(0, lastDot) : fileName;
  const ext = hasExtension ? fileName.slice(lastDot) : "";

  let candidate = `${dir}${stem} (conflict ${stamp})${ext}`;
  let counter = 2;
  while (existingPaths.has(candidate)) {
    candidate = `${dir}${stem} (conflict ${stamp})-${counter}${ext}`;
    counter++;
  }
  return candidate;
}

/**
 * Computes deterministic 3-way sync actions across all local, remote, and previously synced paths.
 */
export function planSync(
  localFiles: Map<string, LocalHashedFile>,
  remoteFiles: Map<string, RemoteFileMeta>,
  syncState: Record<string, SyncedFileEntry>
): SyncAction[] {
  const allPaths = new Set<string>([
    ...localFiles.keys(),
    ...remoteFiles.keys(),
    ...Object.keys(syncState),
  ]);

  const sortedPaths = Array.from(allPaths).sort();
  const actions: SyncAction[] = [];

  for (const path of sortedPaths) {
    const local = localFiles.get(path);
    const remote = remoteFiles.get(path);
    const prev = syncState[path];

    if (local && !remote && !prev) {
      actions.push({ type: "upload-new", path, local });
    } else if (!local && remote && !prev) {
      actions.push({ type: "download-new", path, remote });
    } else if (!local && !remote && prev) {
      actions.push({ type: "forget", path, previous: prev });
    } else if (local && !remote && prev) {
      if (local.sha256 === prev.sha256) {
        actions.push({ type: "delete-local", path, local, previous: prev });
      } else {
        // Remote deleted while local modified: keep local edits rather than losing data
        actions.push({ type: "upload-new", path, local, previous: prev });
      }
    } else if (!local && remote && prev) {
      if (remote.sha256 === prev.sha256) {
        actions.push({ type: "delete-remote", path, remote, previous: prev });
      } else {
        // Local deleted while remote modified: keep remote edits rather than losing data
        actions.push({ type: "download-new", path, remote, previous: prev });
      }
    } else if (local && remote && !prev) {
      if (local.sha256 === remote.sha256) {
        actions.push({ type: "record-unchanged", path, local, remote });
      } else {
        actions.push({ type: "conflict", path, local, remote });
      }
    } else if (local && remote && prev) {
      const localChanged = local.sha256 !== prev.sha256;
      const remoteChanged = remote.sha256 !== prev.sha256;

      if (!localChanged && !remoteChanged) {
        actions.push({ type: "record-unchanged", path, local, remote, previous: prev });
      } else if (localChanged && !remoteChanged) {
        actions.push({ type: "upload-update", path, local, remote, previous: prev });
      } else if (!localChanged && remoteChanged) {
        actions.push({ type: "download-update", path, local, remote, previous: prev });
      } else if (local.sha256 === remote.sha256) {
        // Both sides made identical edits
        actions.push({ type: "record-unchanged", path, local, remote, previous: prev });
      } else {
        actions.push({ type: "conflict", path, local, remote, previous: prev });
      }
    }
  }

  return actions;
}

/**
 * Executes a full 3-way sync between `localStore` and `remoteStore`.
 * Uses `(mtime, size)` fast-path to skip re-hashing unchanged local files.
 */
export async function executeSync(
  localStore: LocalStore,
  remoteStore: RemoteStore,
  syncState: Record<string, SyncedFileEntry>,
  ignorePatterns: string[],
  options: { now?: () => Date } = {}
): Promise<SyncExecutionResult> {
  const nowFn = options.now ?? (() => new Date());

  const [rawLocalFiles, rawRemoteFiles] = await Promise.all([
    localStore.listFiles(ignorePatterns),
    remoteStore.listFiles(),
  ]);

  const localHashed = new Map<string, LocalHashedFile>();
  for (const file of rawLocalFiles) {
    const norm = normalizePath(file.path);
    if (shouldIgnorePath(norm, ignorePatterns)) continue;

    const prev = syncState[norm];
    let fileSha256: string;
    if (prev && prev.localMtime === file.mtime && prev.localSize === file.size) {
      fileSha256 = prev.sha256;
    } else {
      const bytes = await localStore.readBinary(norm);
      fileSha256 = await sha256Base64Url(bytes);
    }

    localHashed.set(norm, {
      path: norm,
      mtime: file.mtime,
      size: file.size,
      sha256: fileSha256,
    });
  }

  const remoteFiltered = new Map<string, RemoteFileMeta>();
  for (const [rawPath, remoteMeta] of rawRemoteFiles.entries()) {
    const norm = normalizePath(rawPath);
    if (shouldIgnorePath(norm, ignorePatterns)) continue;
    remoteFiltered.set(norm, { ...remoteMeta, path: norm });
  }

  const actions = planSync(localHashed, remoteFiltered, syncState);
  const nextSyncState: Record<string, SyncedFileEntry> = { ...syncState };
  const occupiedPaths = new Set<string>([
    ...localHashed.keys(),
    ...remoteFiltered.keys(),
  ]);

  const summary: SyncSummary = {
    uploaded: 0,
    downloaded: 0,
    deletedLocal: 0,
    deletedRemote: 0,
    conflicts: [],
    unchanged: 0,
    errors: [],
  };

  for (const action of actions) {
    try {
      switch (action.type) {
        case "upload-new": {
          const local = action.local!;
          const bytes = await localStore.readBinary(action.path);
          const actualSha256 = await sha256Base64Url(bytes);
          const uploaded = await remoteStore.uploadNew(action.path, bytes);
          nextSyncState[action.path] = {
            sha256: uploaded.sha256 || actualSha256,
            localMtime: local.mtime,
            localSize: local.size,
          };
          summary.uploaded++;
          break;
        }

        case "upload-update": {
          const local = action.local!;
          const remote = action.remote!;
          const bytes = await localStore.readBinary(action.path);
          const actualSha256 = await sha256Base64Url(bytes);
          const updated = await remoteStore.updateFile(remote.id, action.path, bytes);
          nextSyncState[action.path] = {
            sha256: updated.sha256 || actualSha256,
            localMtime: local.mtime,
            localSize: local.size,
          };
          summary.uploaded++;
          break;
        }

        case "download-new":
        case "download-update": {
          const remote = action.remote!;
          const bytes = await remoteStore.downloadFile(remote.id);
          const written = await localStore.writeBinary(action.path, bytes);
          const actualSha256 = remote.sha256 || (await sha256Base64Url(bytes));
          nextSyncState[action.path] = {
            sha256: actualSha256,
            localMtime: written.mtime,
            localSize: written.size,
          };
          summary.downloaded++;
          break;
        }

        case "delete-remote": {
          const remote = action.remote!;
          await remoteStore.trashFile(remote.id);
          delete nextSyncState[action.path];
          summary.deletedRemote++;
          break;
        }

        case "delete-local": {
          await localStore.deleteFile(action.path);
          delete nextSyncState[action.path];
          summary.deletedLocal++;
          break;
        }

        case "conflict": {
          const remote = action.remote!;
          const localBytes = await localStore.readBinary(action.path);
          const localActualSha256 = await sha256Base64Url(localBytes);

          const conflictPath = makeConflictPath(action.path, nowFn(), occupiedPaths);
          occupiedPaths.add(conflictPath);

          const writtenConflict = await localStore.writeBinary(conflictPath, localBytes);
          const uploadedConflict = await remoteStore.uploadNew(conflictPath, localBytes);
          nextSyncState[conflictPath] = {
            sha256: uploadedConflict.sha256 || localActualSha256,
            localMtime: writtenConflict.mtime,
            localSize: writtenConflict.size,
          };

          const remoteBytes = await remoteStore.downloadFile(remote.id);
          const writtenMain = await localStore.writeBinary(action.path, remoteBytes);
          nextSyncState[action.path] = {
            sha256: remote.sha256 || (await sha256Base64Url(remoteBytes)),
            localMtime: writtenMain.mtime,
            localSize: writtenMain.size,
          };

          summary.conflicts.push(conflictPath);
          break;
        }

        case "record-unchanged": {
          const local = action.local!;
          const remote = action.remote!;
          nextSyncState[action.path] = {
            sha256: remote.sha256 || local.sha256,
            localMtime: local.mtime,
            localSize: local.size,
          };
          summary.unchanged++;
          break;
        }

        case "forget": {
          delete nextSyncState[action.path];
          break;
        }
      }
    } catch (err) {
      summary.errors.push({
        path: action.path,
        action: action.type,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { summary, updatedSyncState: nextSyncState };
}
