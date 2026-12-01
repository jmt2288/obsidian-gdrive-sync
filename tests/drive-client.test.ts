import { describe, expect, it } from "vitest";
import { DriveClient } from "../src/drive-client";
import { TokenManager, TokenStore } from "../src/oauth";
import { hexToBase64Url } from "../src/sha256";
import { HttpClient, HttpRequest, HttpResponse } from "../src/types";

function jsonResp(
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): HttpResponse {
  const text = JSON.stringify(body);
  return {
    status,
    headers: { "content-type": "application/json", ...headers },
    text,
    json: body,
    arrayBuffer: new TextEncoder().encode(text).buffer,
  };
}

function makeTokenManager(http: HttpClient, startAccess = "token-1"): TokenManager {
  let creds = {
    clientId: "cid",
    clientSecret: "csec",
    accessToken: startAccess,
    refreshToken: "ref-1",
    tokenExpiresAt: Date.now() + 3_600_000,
  };
  const store: TokenStore = {
    getCredentials: () => creds,
    saveTokens: async (t) => {
      creds = {
        ...creds,
        accessToken: t.accessToken,
        refreshToken: t.refreshToken ?? creds.refreshToken,
        tokenExpiresAt: t.tokenExpiresAt,
      };
    },
    clearTokens: async () => {
      creds.accessToken = "";
      creds.refreshToken = "";
    },
  };
  return new TokenManager(http, store);
}

describe("DriveClient", () => {
  it("reuses valid cached root folder and recovers if cached folder is trashed", async () => {
    const calls: HttpRequest[] = [];
    const http: HttpClient = async (req) => {
      calls.push(req);
      if (req.url.includes("/files/cached-ok")) {
        return jsonResp(200, {
          id: "cached-ok",
          name: "ObsidianVault",
          mimeType: "application/vnd.google-apps.folder",
          trashed: false,
        });
      }
      if (req.url.includes("/files/cached-trashed")) {
        return jsonResp(200, {
          id: "cached-trashed",
          name: "ObsidianVault",
          mimeType: "application/vnd.google-apps.folder",
          trashed: true,
        });
      }
      if (req.method === "GET" && req.url.includes("q=")) {
        return jsonResp(200, { files: [] });
      }
      if (req.method === "POST") {
        return jsonResp(200, { id: "new-root-id", name: "ObsidianVault" });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const client = new DriveClient(http, makeTokenManager(http));

    expect(await client.ensureRootFolder("ObsidianVault", "cached-ok")).toBe("cached-ok");
    expect(calls).toHaveLength(1);

    expect(await client.ensureRootFolder("ObsidianVault", "cached-trashed")).toBe("new-root-id");
  });

  it("lists paginated vault tree, ignores unrelated folders/Google Docs, and picks newest duplicate", async () => {
    const requestedUrls: string[] = [];
    const oldShaHex = "a".repeat(64);
    const newShaHex = "b".repeat(64);

    const http: HttpClient = async (req) => {
      requestedUrls.push(req.url);
      if (!req.url.includes("pageToken=p2")) {
        return jsonResp(200, {
          nextPageToken: "p2",
          files: [
            {
              id: "f-daily",
              name: "Daily",
              mimeType: "application/vnd.google-apps.folder",
              parents: ["root-vault"],
            },
            {
              id: "other-vault",
              name: "OtherVault",
              mimeType: "application/vnd.google-apps.folder",
              parents: ["drive-root"],
            },
            {
              id: "other-note",
              name: "Secret.md",
              mimeType: "text/markdown",
              parents: ["other-vault"],
              sha256Checksum: "1".repeat(64),
              modifiedTime: "2026-01-01T00:00:00Z",
            },
            {
              id: "gdoc-1",
              name: "NativeDoc",
              mimeType: "application/vnd.google-apps.document",
              parents: ["root-vault"],
            },
            {
              id: "note-old",
              name: "2026-12-01.md",
              mimeType: "text/markdown",
              parents: ["f-daily"],
              sha256Checksum: oldShaHex,
              modifiedTime: "2026-12-01T10:00:00Z",
              size: "10",
            },
          ],
        });
      }

      return jsonResp(200, {
        files: [
          {
            id: "note-new",
            name: "2026-12-01.md",
            mimeType: "text/markdown",
            parents: ["f-daily"],
            sha256Checksum: newShaHex,
            modifiedTime: "2026-12-01T12:00:00Z",
            size: "12",
          },
        ],
      });
    };

    const client = new DriveClient(http, makeTokenManager(http));
    const tree = await client.listVaultTree("root-vault");

    expect(requestedUrls.every((u) => u.includes("sha256Checksum") && !u.includes("md5Checksum"))).toBe(
      true
    );
    expect(tree.folders.get("Daily")).toBe("f-daily");
    expect(tree.files.size).toBe(1);
    expect(tree.files.get("Daily/2026-12-01.md")).toMatchObject({
      id: "note-new",
      sha256: hexToBase64Url(newShaHex),
      size: 12,
    });
  });

  it("uploads 0-byte multipart files, >4MB resumable files, and retries once after 401", async () => {
    const seenAuthHeaders: string[] = [];
    const seenUploadUrls: string[] = [];
    let uploadedBytes = 0;
    const emptyShaHex = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const bigShaHex = "c".repeat(64);

    const http: HttpClient = async (req) => {
      if (req.url === "https://oauth2.googleapis.com/token") {
        return jsonResp(200, { access_token: "token-2", expires_in: 3600, token_type: "Bearer" });
      }

      seenUploadUrls.push(req.url);
      const auth = req.headers?.Authorization ?? "";
      seenAuthHeaders.push(auth);
      if (auth === "Bearer token-1") {
        return jsonResp(401, { error: { message: "Invalid Credentials" } });
      }

      if (req.url.includes("uploadType=multipart")) {
        return jsonResp(200, {
          id: "empty-id",
          name: "Empty.md",
          sha256Checksum: emptyShaHex,
          modifiedTime: "2026-12-01T12:00:00Z",
          size: "0",
        });
      }

      if (req.url.includes("uploadType=resumable") && req.method === "POST") {
        return jsonResp(200, {}, { Location: "https://upload.example.com/session-1" });
      }

      if (req.url === "https://upload.example.com/session-1" && req.method === "PUT") {
        uploadedBytes = req.body instanceof ArrayBuffer ? req.body.byteLength : 0;
        return jsonResp(200, {
          id: "big-id",
          name: "Video.bin",
          sha256Checksum: bigShaHex,
          modifiedTime: "2026-12-01T12:05:00Z",
          size: String(uploadedBytes),
        });
      }

      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const client = new DriveClient(http, makeTokenManager(http, "token-1"));
    const folderCache = new Map<string, string>([["Attachments", "folder-att"]]);

    // First call hits 401 with token-1, refreshes to token-2, and retries
    const emptyMeta = await client.uploadNewFile(
      "root",
      folderCache,
      "Empty.md",
      new Uint8Array(0)
    );
    expect(emptyMeta.id).toBe("empty-id");
    expect(emptyMeta.sha256).toBe(hexToBase64Url(emptyShaHex));
    expect(seenAuthHeaders.slice(0, 2)).toEqual(["Bearer token-1", "Bearer token-2"]);

    // >4MB binary triggers resumable upload with case-insensitive Location header
    const bigData = new Uint8Array(4 * 1024 * 1024 + 128);
    bigData[0] = 0x42;
    const bigMeta = await client.uploadNewFile(
      "root",
      folderCache,
      "Attachments/Video.bin",
      bigData
    );
    expect(bigMeta.id).toBe("big-id");
    expect(bigMeta.sha256).toBe(hexToBase64Url(bigShaHex));
    expect(uploadedBytes).toBe(bigData.byteLength);
    expect(
      seenUploadUrls
        .filter((u) => u.includes("fields="))
        .every((u) => u.includes("sha256Checksum") && !u.includes("md5Checksum"))
    ).toBe(true);
  });
});
