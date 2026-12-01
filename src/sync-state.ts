import { SyncedFileEntry } from "./types";

export const SHA256_B64URL_RE = /^[A-Za-z0-9_-]{43}$/;
const ENTRY_RE = /^([A-Za-z0-9_-]{43}):(\d+(?:\.\d+)?):(\d+)$/;

/**
 * Formats a sync state entry into a compact single-line string:
 * `<43-char-base64url-sha256>:<localMtime>:<localSize>`.
 */
export function formatSyncStateEntry(entry: SyncedFileEntry): string {
  return `${entry.sha256}:${entry.localMtime}:${entry.localSize}`;
}

/**
 * Parses a compact sync state string back into a `SyncedFileEntry`.
 * Returns `null` for legacy object entries, MD5 digests, or malformed values.
 */
export function parseSyncStateEntry(raw: unknown): SyncedFileEntry | null {
  if (typeof raw !== "string") {
    return null;
  }
  const match = ENTRY_RE.exec(raw.trim());
  if (!match) {
    return null;
  }
  const localMtime = Number(match[2]);
  const localSize = Number(match[3]);
  if (!Number.isFinite(localMtime) || localMtime < 0 || !Number.isFinite(localSize) || localSize < 0) {
    return null;
  }
  return {
    sha256: match[1],
    localMtime,
    localSize,
  };
}

/**
 * Serializes `syncState` with sorted paths and one compact line per file.
 */
export function serializeSyncState(state: Record<string, SyncedFileEntry>): string {
  const compact: Record<string, string> = {};
  const sortedPaths = Object.keys(state).sort();
  for (const path of sortedPaths) {
    compact[path] = formatSyncStateEntry(state[path]);
  }
  return JSON.stringify(compact, null, 2);
}

/**
 * Deserializes a compact `sync-state.json` string, skipping any invalid or legacy entries.
 */
export function deserializeSyncState(rawJson: string): Record<string, SyncedFileEntry> {
  if (!rawJson || !rawJson.trim()) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {};
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }

  const out: Record<string, SyncedFileEntry> = {};
  for (const [path, val] of Object.entries(parsed as Record<string, unknown>)) {
    const entry = parseSyncStateEntry(val);
    if (entry) {
      out[path] = entry;
    }
  }
  return out;
}
