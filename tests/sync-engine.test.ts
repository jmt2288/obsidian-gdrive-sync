import { describe, expect, it } from "vitest";
import { sha256Base64Url } from "../src/sha256";
import {
  executeSync,
  LocalStore,
  makeConflictPath,
  RemoteStore,
  shouldIgnorePath,
} from "../src/sync-engine";
import {
  DEFAULT_SETTINGS,
  HARD_EXCLUDED_PLUGIN_DIR,
  LocalFileMeta,
  RemoteFileMeta,
  SyncedFileEntry,
} from "../src/types";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class MemoryLocalStore implements LocalStore {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  readCount = 0;
  deleted: string[] = [];
  private clock = 1000;

  putText(path: string, text: string, mtime?: number): void {
    this.files.set(path, { data: encoder.encode(text), mtime: mtime ?? ++this.clock });
  }

  async listFiles(ignorePatterns: string[]): Promise<LocalFileMeta[]> {
    const out: LocalFileMeta[] = [];
    for (const [path, entry] of this.files.entries()) {
      if (shouldIgnorePath(path, ignorePatterns)) continue;
      out.push({ path, mtime: entry.mtime, size: entry.data.byteLength });
    }
    return out;
  }

  async readBinary(path: string): Promise<Uint8Array> {
    this.readCount++;
    const entry = this.files.get(path);
    if (!entry) throw new Error(`Missing local file: ${path}`);
    return entry.data;
  }

  async writeBinary(path: string, data: Uint8Array): Promise<LocalFileMeta> {
    const mtime = ++this.clock;
    this.files.set(path, { data: new Uint8Array(data), mtime });
    return { path, mtime, size: data.byteLength };
  }

  async deleteFile(path: string): Promise<void> {
    this.deleted.push(path);
    this.files.delete(path);
  }

  getText(path: string): string | undefined {
    const entry = this.files.get(path);
    return entry ? decoder.decode(entry.data) : undefined;
  }
}

class MemoryRemoteStore implements RemoteStore {
  files = new Map<string, { id: string; data: Uint8Array; modifiedTime: string }>();
  trashedIds: string[] = [];
  failOnPath: string | null = null;
  private nextId = 1;
  private seq = 1;

  putText(path: string, text: string, id?: string): string {
    const fileId = id ?? `drive-${this.nextId++}`;
    this.files.set(path, {
      id: fileId,
      data: encoder.encode(text),
      modifiedTime: `2026-12-01T10:00:${String(this.seq++).padStart(2, "0")}Z`,
    });
    return fileId;
  }

  async listFiles(): Promise<Map<string, RemoteFileMeta>> {
    const out = new Map<string, RemoteFileMeta>();
    for (const [path, entry] of this.files.entries()) {
      out.set(path, {
        id: entry.id,
        path,
        name: path.split("/").pop() ?? path,
        sha256: await sha256Base64Url(entry.data),
        modifiedTime: entry.modifiedTime,
        size: entry.data.byteLength,
      });
    }
    return out;
  }

  async uploadNew(path: string, data: Uint8Array): Promise<RemoteFileMeta> {
    if (this.failOnPath === path) {
      throw new Error("Simulated upload error");
    }
    const id = `drive-${this.nextId++}`;
    const modifiedTime = `2026-12-01T10:00:${String(this.seq++).padStart(2, "0")}Z`;
    this.files.set(path, { id, data: new Uint8Array(data), modifiedTime });
    return {
      id,
      path,
      name: path.split("/").pop() ?? path,
      sha256: await sha256Base64Url(data),
      modifiedTime,
      size: data.byteLength,
    };
  }

  async updateFile(fileId: string, path: string, data: Uint8Array): Promise<RemoteFileMeta> {
    if (this.failOnPath === path) {
      throw new Error("Simulated update error");
    }
    const modifiedTime = `2026-12-01T10:00:${String(this.seq++).padStart(2, "0")}Z`;
    this.files.set(path, { id: fileId, data: new Uint8Array(data), modifiedTime });
    return {
      id: fileId,
      path,
      name: path.split("/").pop() ?? path,
      sha256: await sha256Base64Url(data),
      modifiedTime,
      size: data.byteLength,
    };
  }

  async downloadFile(fileId: string): Promise<Uint8Array> {
    for (const entry of this.files.values()) {
      if (entry.id === fileId) {
        return new Uint8Array(entry.data);
      }
    }
    throw new Error(`Missing remote id: ${fileId}`);
  }

  async trashFile(fileId: string): Promise<void> {
    this.trashedIds.push(fileId);
    for (const [path, entry] of this.files.entries()) {
      if (entry.id === fileId) {
        this.files.delete(path);
        return;
      }
    }
  }

  getText(path: string): string | undefined {
    const entry = this.files.get(path);
    return entry ? decoder.decode(entry.data) : undefined;
  }

  getId(path: string): string {
    const entry = this.files.get(path);
    if (!entry) throw new Error(`Missing remote file: ${path}`);
    return entry.id;
  }
}

describe("shouldIgnorePath & makeConflictPath", () => {
  it("always hard-excludes the plugin's own directory even with empty ignore patterns", () => {
    expect(shouldIgnorePath(`${HARD_EXCLUDED_PLUGIN_DIR}/data.json`, [])).toBe(true);
    expect(shouldIgnorePath(`${HARD_EXCLUDED_PLUGIN_DIR}/main.js`, [])).toBe(true);
    expect(shouldIgnorePath(HARD_EXCLUDED_PLUGIN_DIR, [])).toBe(true);
    expect(shouldIgnorePath("Notes/Today.md", [".obsidian/", "*.tmp"])).toBe(false);
    expect(shouldIgnorePath(".obsidian/workspace.json", [".obsidian/"])).toBe(true);
    expect(shouldIgnorePath("draft.tmp", ["*.tmp"])).toBe(true);
  });

  it("ignores .tasknotes/ and .agents/ by default while syncing regular task notes", () => {
    expect(DEFAULT_SETTINGS.ignorePatterns).toContain(".tasknotes/");
    expect(DEFAULT_SETTINGS.ignorePatterns).toContain(".agents/");
    expect(
      shouldIgnorePath(".tasknotes/migrations/backup.json", DEFAULT_SETTINGS.ignorePatterns)
    ).toBe(true);
    expect(
      shouldIgnorePath(".agents/skills/helper.md", DEFAULT_SETTINGS.ignorePatterns)
    ).toBe(true);
    expect(
      shouldIgnorePath("TaskNotes/MyTask.md", DEFAULT_SETTINGS.ignorePatterns)
    ).toBe(false);
  });

  it("formats conflict names cleanly for normal, extensionless, and colliding paths", () => {
    const fixed = new Date(2026, 11, 1, 21, 5, 9);
    const existing = new Set<string>();
    const c1 = makeConflictPath("Folder/Note.md", fixed, existing);
    expect(c1).toBe("Folder/Note (conflict 2026-12-01 21-05-09).md");

    existing.add(c1);
    const c2 = makeConflictPath("Folder/Note.md", fixed, existing);
    expect(c2).toBe("Folder/Note (conflict 2026-12-01 21-05-09)-2.md");

    expect(makeConflictPath("README", fixed, existing)).toBe(
      "README (conflict 2026-12-01 21-05-09)"
    );
  });
});

describe("executeSync 3-way sync", () => {
  it("performs initial bidirectional sync and uses mtime/size fast-path on repeat sync", async () => {
    const local = new MemoryLocalStore();
    const remote = new MemoryRemoteStore();
    local.putText("LocalOnly.md", "hello local");
    remote.putText("RemoteOnly.md", "hello remote");

    const first = await executeSync(local, remote, {}, [".obsidian/"]);
    expect(first.summary.uploaded).toBe(1);
    expect(first.summary.downloaded).toBe(1);
    expect(remote.getText("LocalOnly.md")).toBe("hello local");
    expect(local.getText("RemoteOnly.md")).toBe("hello remote");
    expect(Object.keys(first.updatedSyncState["LocalOnly.md"]).sort()).toEqual([
      "localMtime",
      "localSize",
      "sha256",
    ]);

    // Repeat sync with unchanged mtime & size should not call readBinary at all
    local.readCount = 0;
    const second = await executeSync(local, remote, first.updatedSyncState, [".obsidian/"]);
    expect(second.summary.unchanged).toBe(2);
    expect(local.readCount).toBe(0);
  });

  it("propagates edits and deletions cleanly in both directions", async () => {
    const local = new MemoryLocalStore();
    const remote = new MemoryRemoteStore();
    local.putText("A.md", "v1");
    local.putText("B.md", "v1");
    local.putText("C.md", "v1");
    local.putText("D.md", "v1");

    const init = await executeSync(local, remote, {}, []);
    let state: Record<string, SyncedFileEntry> = init.updatedSyncState;

    // A: edited locally -> upload update
    local.putText("A.md", "v2-local");
    // B: edited remotely -> download update
    remote.putText("B.md", "v2-remote", remote.getId("B.md"));
    // C: deleted locally -> trash remotely
    local.files.delete("C.md");
    // D: deleted remotely -> trash locally
    const dId = remote.getId("D.md");
    await remote.trashFile(dId);

    const res = await executeSync(local, remote, state, []);
    expect(res.summary).toMatchObject({
      uploaded: 1,
      downloaded: 1,
      deletedLocal: 1,
      deletedRemote: 1,
      errors: [],
    });
    expect(remote.getText("A.md")).toBe("v2-local");
    expect(local.getText("B.md")).toBe("v2-remote");
    expect(remote.getText("C.md")).toBeUndefined();
    expect(local.getText("D.md")).toBeUndefined();
    expect(local.deleted).toContain("D.md");
  });

  it("never loses edits when one side deletes and the other side modifies", async () => {
    const local = new MemoryLocalStore();
    const remote = new MemoryRemoteStore();
    local.putText("LocalEdited.md", "base");
    local.putText("RemoteEdited.md", "base");

    const init = await executeSync(local, remote, {}, []);
    const state = init.updatedSyncState;

    // LocalEdited.md: deleted remotely, edited locally -> local wins & re-uploads
    remote.files.delete("LocalEdited.md");
    local.putText("LocalEdited.md", "important local edit");

    // RemoteEdited.md: deleted locally, edited remotely -> remote wins & re-downloads
    local.files.delete("RemoteEdited.md");
    remote.putText("RemoteEdited.md", "important remote edit", remote.getId("RemoteEdited.md"));

    const res = await executeSync(local, remote, state, []);
    expect(res.summary.uploaded).toBe(1);
    expect(res.summary.downloaded).toBe(1);
    expect(remote.getText("LocalEdited.md")).toBe("important local edit");
    expect(local.getText("RemoteEdited.md")).toBe("important remote edit");
  });

  it("creates conflict copies when both sides edit differently", async () => {
    const local = new MemoryLocalStore();
    const remote = new MemoryRemoteStore();
    local.putText("Notes/Journal.md", "original");

    const init = await executeSync(local, remote, {}, []);
    const state = init.updatedSyncState;

    local.putText("Notes/Journal.md", "edited on iphone");
    remote.putText("Notes/Journal.md", "edited on desktop", remote.getId("Notes/Journal.md"));

    const fixedDate = new Date(2026, 11, 1, 18, 30, 0);
    const res = await executeSync(local, remote, state, [], { now: () => fixedDate });

    const expectedConflict = "Notes/Journal (conflict 2026-12-01 18-30-00).md";
    expect(res.summary.conflicts).toEqual([expectedConflict]);
    expect(local.getText("Notes/Journal.md")).toBe("edited on desktop");
    expect(local.getText(expectedConflict)).toBe("edited on iphone");
    expect(remote.getText(expectedConflict)).toBe("edited on iphone");
    expect(res.updatedSyncState[expectedConflict]).toBeDefined();
    expect(res.updatedSyncState["Notes/Journal.md"]).toBeDefined();
  });

  it("keeps syncing other files when one file fails and preserves prior state for failed file", async () => {
    const local = new MemoryLocalStore();
    const remote = new MemoryRemoteStore();
    local.putText("Good.md", "good");
    local.putText("Bad.md", "bad");
    remote.failOnPath = "Bad.md";

    const res = await executeSync(local, remote, {}, []);
    expect(res.summary.uploaded).toBe(1);
    expect(res.summary.errors).toHaveLength(1);
    expect(res.summary.errors[0].path).toBe("Bad.md");
    expect(res.updatedSyncState["Good.md"]).toBeDefined();
    expect(res.updatedSyncState["Bad.md"]).toBeUndefined();
  });
});
