import { describe, expect, it } from "vitest";
import { sha256Base64Url } from "../src/sha256";
import {
  deserializeSyncState,
  formatSyncStateEntry,
  parseSyncStateEntry,
  serializeSyncState,
} from "../src/sync-state";

describe("sync-state compact serialization", () => {
  it("serializes entries as sorted one-line strings without driveFileId or remoteModifiedTime", async () => {
    const hashA = await sha256Base64Url(new TextEncoder().encode("note a"));
    const hashB = await sha256Base64Url(new TextEncoder().encode("note b"));

    const json = serializeSyncState({
      "z/Note.md": { sha256: hashB, localMtime: 1795918669472.5, localSize: 6 },
      "a/First.md": { sha256: hashA, localMtime: 1795918669000, localSize: 10 },
    });

    const lines = json.split("\n");
    expect(lines).toEqual([
      "{",
      `  "a/First.md": "${hashA}:1795918669000:10",`,
      `  "z/Note.md": "${hashB}:1795918669472.5:6"`,
      "}",
    ]);
    expect(json).not.toContain("driveFileId");
    expect(json).not.toContain("remoteModifiedTime");

    expect(deserializeSyncState(json)).toEqual({
      "a/First.md": { sha256: hashA, localMtime: 1795918669000, localSize: 10 },
      "z/Note.md": { sha256: hashB, localMtime: 1795918669472.5, localSize: 6 },
    });
  });

  it("ignores legacy object entries, MD5 digests, and malformed inputs safely", async () => {
    const validHash = await sha256Base64Url(new TextEncoder().encode("valid"));
    const validLine = formatSyncStateEntry({
      sha256: validHash,
      localMtime: 12345,
      localSize: 5,
    });

    const mixedJson = JSON.stringify({
      "valid.md": validLine,
      "legacy-obj.md": {
        driveFileId: "1abc",
        md5: "d41d8cd98f00b204e9800998ecf8427e",
        localMtime: 100,
        localSize: 20,
      },
      "legacy-md5-str.md": "d41d8cd98f00b204e9800998ecf8427e:100:20",
      "bad-size.md": `${validHash}:100:1.5`,
      "bad-num.md": `${validHash}:-1:20`,
    });

    expect(deserializeSyncState(mixedJson)).toEqual({
      "valid.md": { sha256: validHash, localMtime: 12345, localSize: 5 },
    });
    expect(deserializeSyncState("")).toEqual({});
    expect(deserializeSyncState("{not-json")).toEqual({});
    expect(deserializeSyncState("[]")).toEqual({});
    expect(parseSyncStateEntry(null)).toBeNull();
  });
});
