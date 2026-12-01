import { DataAdapter, requestUrl } from "obsidian";
import { toArrayBuffer } from "./drive-client";
import { LocalStore, normalizePath, shouldIgnorePath } from "./sync-engine";
import { HttpClient, HttpRequest, HttpResponse, LocalFileMeta } from "./types";

/**
 * Wraps Obsidian's platform-independent `requestUrl` into our `HttpClient` interface.
 * Always sets `throw: false` so OAuth polling and 401 retries can inspect HTTP status codes.
 */
export function createObsidianHttpClient(): HttpClient {
  return async (req: HttpRequest): Promise<HttpResponse> => {
    const res = await requestUrl({
      url: req.url,
      method: req.method ?? "GET",
      headers: req.headers,
      body: req.body,
      throw: false,
    });

    return {
      status: res.status,
      headers: res.headers ?? {},
      get text(): string {
        try {
          return res.text;
        } catch {
          return "";
        }
      },
      get json(): unknown {
        try {
          return res.json;
        } catch {
          return undefined;
        }
      },
      get arrayBuffer(): ArrayBuffer {
        return res.arrayBuffer;
      },
    };
  };
}

/**
 * Adapts Obsidian's `DataAdapter` to `LocalStore` for mobile-safe file I/O.
 */
export class ObsidianVaultStore implements LocalStore {
  constructor(private readonly adapter: DataAdapter) {}

  async listFiles(ignorePatterns: string[]): Promise<LocalFileMeta[]> {
    const results: LocalFileMeta[] = [];
    await this.walkFolder("", ignorePatterns, results);
    return results;
  }

  private async walkFolder(
    folderPath: string,
    ignorePatterns: string[],
    results: LocalFileMeta[]
  ): Promise<void> {
    const listed = await this.adapter.list(folderPath);

    for (const filePath of listed.files) {
      const norm = normalizePath(filePath);
      if (shouldIgnorePath(norm, ignorePatterns)) continue;

      const stat = await this.adapter.stat(norm);
      if (!stat || stat.type !== "file") continue;

      results.push({
        path: norm,
        mtime: stat.mtime,
        size: stat.size,
      });
    }

    for (const subFolder of listed.folders) {
      const normFolder = normalizePath(subFolder);
      if (shouldIgnorePath(`${normFolder}/`, ignorePatterns)) continue;
      await this.walkFolder(normFolder, ignorePatterns, results);
    }
  }

  async readBinary(path: string): Promise<Uint8Array> {
    const buffer = await this.adapter.readBinary(normalizePath(path));
    return new Uint8Array(buffer);
  }

  async writeBinary(path: string, data: Uint8Array): Promise<LocalFileMeta> {
    const norm = normalizePath(path);
    await this.ensureParentFolders(norm);
    await this.adapter.writeBinary(norm, toArrayBuffer(data));

    const stat = await this.adapter.stat(norm);
    return {
      path: norm,
      mtime: stat?.mtime ?? Date.now(),
      size: stat?.size ?? data.byteLength,
    };
  }

  async deleteFile(path: string): Promise<void> {
    const norm = normalizePath(path);
    if (!(await this.adapter.exists(norm))) {
      return;
    }

    const maybeTrash = this.adapter as DataAdapter & {
      trashLocal?: (normalizedPath: string) => Promise<void>;
    };
    if (typeof maybeTrash.trashLocal === "function") {
      await maybeTrash.trashLocal(norm);
    } else {
      await this.adapter.remove(norm);
    }
  }

  private async ensureParentFolders(filePath: string): Promise<void> {
    const parts = filePath.split("/");
    parts.pop();
    if (parts.length === 0) return;

    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!(await this.adapter.exists(current))) {
        await this.adapter.mkdir(current);
      }
    }
  }
}
