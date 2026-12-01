import { TokenManager } from "./oauth";
import { hexToBase64Url } from "./sha256";
import { HttpClient, HttpRequest, HttpResponse, RemoteFileMeta } from "./types";

const DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";
const GOOGLE_APP_PREFIX = "application/vnd.google-apps.";
const MULTIPART_THRESHOLD_BYTES = 4 * 1024 * 1024;

export interface RemoteTree {
  files: Map<string, RemoteFileMeta>;
  folders: Map<string, string>;
}

interface RawDriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  sha256Checksum?: string;
  modifiedTime?: string;
  trashed?: boolean;
  size?: string;
}

function normalizeRemoteSha256(checksum?: string): string {
  if (!checksum) return "";
  return hexToBase64Url(checksum);
}

/**
 * Escapes backslashes and single quotes for Google Drive `q` search predicates.
 */
export function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/**
 * Case-insensitive lookup for HTTP response headers.
 */
export function getHeader(
  headers: Record<string, string> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return v;
    }
  }
  return undefined;
}

/**
 * Slices a Uint8Array into a standalone tightly bounded ArrayBuffer.
 */
export function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
}

function concatUint8Arrays(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

function extractDriveError(response: HttpResponse): string {
  try {
    const obj =
      response.json && typeof response.json === "object"
        ? (response.json as Record<string, unknown>)
        : (JSON.parse(response.text) as Record<string, unknown>);
    const err = obj.error;
    if (err && typeof err === "object" && "message" in err) {
      return String((err as Record<string, unknown>).message);
    }
    if (typeof err === "string") {
      return err;
    }
  } catch {
    // ignore JSON parse failure
  }
  return response.text || `HTTP ${response.status}`;
}

/**
 * Minimal Google Drive REST v3 client operating strictly with `drive.file` scope.
 */
export class DriveClient {
  private readonly encoder = new TextEncoder();

  constructor(
    private readonly http: HttpClient,
    private readonly tokenManager: TokenManager
  ) {}

  private async authenticatedRequest(request: HttpRequest): Promise<HttpResponse> {
    let token = await this.tokenManager.getValidAccessToken(false);
    let response = await this.http({
      ...request,
      headers: {
        ...(request.headers ?? {}),
        Authorization: `Bearer ${token}`,
      },
    });

    if (response.status === 401) {
      token = await this.tokenManager.getValidAccessToken(true);
      response = await this.http({
        ...request,
        headers: {
          ...(request.headers ?? {}),
          Authorization: `Bearer ${token}`,
        },
      });
    }

    return response;
  }

  /**
   * Finds or creates the top-level Drive folder for this vault, verifying cached IDs first.
   */
  async ensureRootFolder(folderName: string, cachedFolderId?: string): Promise<string> {
    const cleanName = folderName.trim() || "ObsidianVault";

    if (cachedFolderId) {
      const checkRes = await this.authenticatedRequest({
        url: `${DRIVE_FILES_URL}/${encodeURIComponent(
          cachedFolderId
        )}?fields=id,name,mimeType,trashed`,
        method: "GET",
      });
      if (checkRes.status >= 200 && checkRes.status < 300) {
        const meta = checkRes.json as RawDriveFile;
        if (
          meta &&
          !meta.trashed &&
          meta.mimeType === FOLDER_MIME_TYPE &&
          meta.name === cleanName
        ) {
          return meta.id;
        }
      }
    }

    const q = `name = '${escapeDriveQueryValue(
      cleanName
    )}' and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false and 'root' in parents`;
    const searchUrl =
      `${DRIVE_FILES_URL}?q=${encodeURIComponent(q)}` +
      `&orderBy=${encodeURIComponent("createdTime asc")}` +
      `&pageSize=10&fields=${encodeURIComponent("files(id,name,mimeType,trashed)")}`;

    const searchRes = await this.authenticatedRequest({
      url: searchUrl,
      method: "GET",
    });

    if (searchRes.status < 200 || searchRes.status >= 300) {
      throw new Error(`Failed to search Google Drive folder: ${extractDriveError(searchRes)}`);
    }

    const found = ((searchRes.json as { files?: RawDriveFile[] })?.files ?? [])[0];
    if (found?.id) {
      return found.id;
    }

    const createRes = await this.authenticatedRequest({
      url: `${DRIVE_FILES_URL}?fields=id,name`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: cleanName,
        mimeType: FOLDER_MIME_TYPE,
        parents: ["root"],
      }),
    });

    if (createRes.status < 200 || createRes.status >= 300) {
      throw new Error(`Failed to create Google Drive folder: ${extractDriveError(createRes)}`);
    }

    const created = createRes.json as { id?: string };
    if (!created?.id) {
      throw new Error("Google Drive folder creation did not return an id.");
    }
    return created.id;
  }

  /**
   * Lists all non-trashed files and folders created by this app and builds
   * relative POSIX paths rooted under `rootFolderId`.
   */
  async listVaultTree(rootFolderId: string): Promise<RemoteTree> {
    const allItems: RawDriveFile[] = [];
    let pageToken: string | undefined;

    do {
      const params = [
        `q=${encodeURIComponent("trashed = false")}`,
        `pageSize=1000`,
        `fields=${encodeURIComponent(
          "nextPageToken,files(id,name,mimeType,parents,sha256Checksum,modifiedTime,trashed,size)"
        )}`,
      ];
      if (pageToken) {
        params.push(`pageToken=${encodeURIComponent(pageToken)}`);
      }

      const res = await this.authenticatedRequest({
        url: `${DRIVE_FILES_URL}?${params.join("&")}`,
        method: "GET",
      });

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Failed to list Google Drive files: ${extractDriveError(res)}`);
      }

      const payload = res.json as { files?: RawDriveFile[]; nextPageToken?: string };
      if (Array.isArray(payload.files)) {
        allItems.push(...payload.files);
      }
      pageToken = payload.nextPageToken;
    } while (pageToken);

    const folderById = new Map<string, RawDriveFile>();
    for (const item of allItems) {
      if (item.mimeType === FOLDER_MIME_TYPE && !item.trashed) {
        folderById.set(item.id, item);
      }
    }

    const folderPathCache = new Map<string, string | null>();

    const resolveFolderPath = (folderId: string, visited = new Set<string>()): string | null => {
      if (folderId === rootFolderId) {
        return "";
      }
      if (folderPathCache.has(folderId)) {
        return folderPathCache.get(folderId) ?? null;
      }
      if (visited.has(folderId)) {
        return null;
      }
      const folder = folderById.get(folderId);
      if (!folder || !folder.parents || folder.parents.length === 0) {
        folderPathCache.set(folderId, null);
        return null;
      }

      visited.add(folderId);
      const parentPath = resolveFolderPath(folder.parents[0], visited);
      if (parentPath === null) {
        folderPathCache.set(folderId, null);
        return null;
      }

      const fullPath = parentPath ? `${parentPath}/${folder.name}` : folder.name;
      folderPathCache.set(folderId, fullPath);
      return fullPath;
    };

    const folders = new Map<string, string>();
    for (const folder of folderById.values()) {
      const path = resolveFolderPath(folder.id);
      if (path) {
        folders.set(path, folder.id);
      }
    }

    const files = new Map<string, RemoteFileMeta>();
    for (const item of allItems) {
      if (item.trashed) continue;
      if (item.mimeType === FOLDER_MIME_TYPE) continue;
      if (item.mimeType.startsWith(GOOGLE_APP_PREFIX)) continue;
      if (!item.parents || item.parents.length === 0) continue;

      const parentPath = resolveFolderPath(item.parents[0]);
      if (parentPath === null) continue;

      const relativePath = parentPath ? `${parentPath}/${item.name}` : item.name;
      const candidate: RemoteFileMeta = {
        id: item.id,
        path: relativePath,
        name: item.name,
        sha256: normalizeRemoteSha256(item.sha256Checksum),
        modifiedTime: item.modifiedTime ?? "",
        size: item.size ? Number(item.size) : 0,
      };

      const existing = files.get(relativePath);
      if (!existing || candidate.modifiedTime > existing.modifiedTime) {
        files.set(relativePath, candidate);
      }
    }

    return { files, folders };
  }

  /**
   * Ensures every segment of `relativeFolderPath` exists under `rootFolderId`,
   * updating `folderCache` in place. Returns the target folder ID.
   */
  async ensureFolderPath(
    rootFolderId: string,
    folderCache: Map<string, string>,
    relativeFolderPath: string
  ): Promise<string> {
    if (!relativeFolderPath) {
      return rootFolderId;
    }

    const segments = relativeFolderPath.split("/").filter(Boolean);
    let currentParentId = rootFolderId;
    let currentRelPath = "";

    for (const segment of segments) {
      currentRelPath = currentRelPath ? `${currentRelPath}/${segment}` : segment;
      const cached = folderCache.get(currentRelPath);
      if (cached) {
        currentParentId = cached;
        continue;
      }

      const q = `name = '${escapeDriveQueryValue(
        segment
      )}' and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false and '${escapeDriveQueryValue(
        currentParentId
      )}' in parents`;
      const searchRes = await this.authenticatedRequest({
        url: `${DRIVE_FILES_URL}?q=${encodeURIComponent(q)}&pageSize=5&fields=files(id,name)`,
        method: "GET",
      });

      if (searchRes.status < 200 || searchRes.status >= 300) {
        throw new Error(
          `Failed to check folder "${currentRelPath}": ${extractDriveError(searchRes)}`
        );
      }

      const existing = ((searchRes.json as { files?: RawDriveFile[] })?.files ?? [])[0];
      if (existing?.id) {
        folderCache.set(currentRelPath, existing.id);
        currentParentId = existing.id;
        continue;
      }

      const createRes = await this.authenticatedRequest({
        url: `${DRIVE_FILES_URL}?fields=id,name`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: segment,
          mimeType: FOLDER_MIME_TYPE,
          parents: [currentParentId],
        }),
      });

      if (createRes.status < 200 || createRes.status >= 300) {
        throw new Error(
          `Failed to create folder "${currentRelPath}": ${extractDriveError(createRes)}`
        );
      }

      const created = createRes.json as { id?: string };
      if (!created?.id) {
        throw new Error(`Folder creation for "${currentRelPath}" returned no id.`);
      }

      folderCache.set(currentRelPath, created.id);
      currentParentId = created.id;
    }

    return currentParentId;
  }

  /**
   * Uploads a brand-new file into `rootFolderId` at `relativePath`.
   */
  async uploadNewFile(
    rootFolderId: string,
    folderCache: Map<string, string>,
    relativePath: string,
    data: Uint8Array
  ): Promise<RemoteFileMeta> {
    const lastSlash = relativePath.lastIndexOf("/");
    const parentRelPath = lastSlash >= 0 ? relativePath.slice(0, lastSlash) : "";
    const fileName = lastSlash >= 0 ? relativePath.slice(lastSlash + 1) : relativePath;

    const parentId = await this.ensureFolderPath(rootFolderId, folderCache, parentRelPath);

    let raw: RawDriveFile;
    if (data.byteLength <= MULTIPART_THRESHOLD_BYTES) {
      raw = await this.multipartCreate(fileName, parentId, data);
    } else {
      raw = await this.resumableUpload(
        `${DRIVE_UPLOAD_URL}?uploadType=resumable&fields=id,name,mimeType,parents,sha256Checksum,modifiedTime,trashed,size`,
        "POST",
        JSON.stringify({ name: fileName, parents: [parentId] }),
        data
      );
    }

    return {
      id: raw.id,
      path: relativePath,
      name: raw.name ?? fileName,
      sha256: normalizeRemoteSha256(raw.sha256Checksum),
      modifiedTime: raw.modifiedTime ?? "",
      size: raw.size ? Number(raw.size) : data.byteLength,
    };
  }

  /**
   * Replaces the contents of an existing file on Google Drive.
   */
  async updateFileContent(
    fileId: string,
    relativePath: string,
    data: Uint8Array
  ): Promise<RemoteFileMeta> {
    let raw: RawDriveFile;
    const fields = "id,name,mimeType,parents,sha256Checksum,modifiedTime,trashed,size";

    if (data.byteLength <= MULTIPART_THRESHOLD_BYTES) {
      const res = await this.authenticatedRequest({
        url: `${DRIVE_UPLOAD_URL}/${encodeURIComponent(fileId)}?uploadType=media&fields=${encodeURIComponent(
          fields
        )}`,
        method: "PATCH",
        headers: {
          "Content-Type": "application/octet-stream",
        },
        body: toArrayBuffer(data),
      });

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Failed to update "${relativePath}": ${extractDriveError(res)}`);
      }
      raw = res.json as RawDriveFile;
    } else {
      raw = await this.resumableUpload(
        `${DRIVE_UPLOAD_URL}/${encodeURIComponent(
          fileId
        )}?uploadType=resumable&fields=${encodeURIComponent(fields)}`,
        "PATCH",
        "{}",
        data
      );
    }

    return {
      id: raw.id ?? fileId,
      path: relativePath,
      name: raw.name ?? relativePath.split("/").pop() ?? relativePath,
      sha256: normalizeRemoteSha256(raw.sha256Checksum),
      modifiedTime: raw.modifiedTime ?? "",
      size: raw.size ? Number(raw.size) : data.byteLength,
    };
  }

  private async multipartCreate(
    fileName: string,
    parentId: string,
    data: Uint8Array
  ): Promise<RawDriveFile> {
    const boundary = `sgds_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    const metadataJson = JSON.stringify({
      name: fileName,
      parents: [parentId],
    });

    const preamble = this.encoder.encode(
      `--${boundary}\r\n` +
        `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
        `${metadataJson}\r\n` +
        `--${boundary}\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`
    );
    const epilogue = this.encoder.encode(`\r\n--${boundary}--`);
    const bodyBytes = concatUint8Arrays([preamble, data, epilogue]);

    const res = await this.authenticatedRequest({
      url: `${DRIVE_UPLOAD_URL}?uploadType=multipart&fields=id,name,mimeType,parents,sha256Checksum,modifiedTime,trashed,size`,
      method: "POST",
      headers: {
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body: toArrayBuffer(bodyBytes),
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Failed to upload "${fileName}": ${extractDriveError(res)}`);
    }
    return res.json as RawDriveFile;
  }

  private async resumableUpload(
    initUrl: string,
    method: "POST" | "PATCH",
    metadataBody: string,
    data: Uint8Array
  ): Promise<RawDriveFile> {
    const initRes = await this.authenticatedRequest({
      url: initUrl,
      method,
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "application/octet-stream",
        "X-Upload-Content-Length": String(data.byteLength),
      },
      body: metadataBody,
    });

    if (initRes.status < 200 || initRes.status >= 300) {
      throw new Error(`Failed to initiate resumable upload: ${extractDriveError(initRes)}`);
    }

    const sessionUrl = getHeader(initRes.headers, "location");
    if (!sessionUrl) {
      throw new Error("Resumable upload initiation response missing Location header.");
    }

    const uploadRes = await this.authenticatedRequest({
      url: sessionUrl,
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
      },
      body: toArrayBuffer(data),
    });

    if (uploadRes.status < 200 || uploadRes.status >= 300) {
      throw new Error(`Resumable upload failed: ${extractDriveError(uploadRes)}`);
    }

    return uploadRes.json as RawDriveFile;
  }

  /**
   * Downloads the raw bytes of a Google Drive file.
   */
  async downloadFile(fileId: string): Promise<Uint8Array> {
    const res = await this.authenticatedRequest({
      url: `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?alt=media`,
      method: "GET",
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Failed to download file ${fileId}: ${extractDriveError(res)}`);
    }

    return new Uint8Array(res.arrayBuffer);
  }

  /**
   * Moves a Google Drive file to the trash rather than permanently deleting it.
   */
  async trashFile(fileId: string): Promise<void> {
    const res = await this.authenticatedRequest({
      url: `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}`,
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ trashed: true }),
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Failed to trash remote file ${fileId}: ${extractDriveError(res)}`);
    }
  }
}
