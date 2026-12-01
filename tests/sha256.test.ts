import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  bytesToBase64Url,
  hexToBase64Url,
  sha256Base64Url,
  sha256Hex,
} from "../src/sha256";

const encoder = new TextEncoder();

describe("sha256", () => {
  it("matches node:crypto SHA-256 hex and base64url for empty, ASCII, UTF-8, and binary inputs", async () => {
    const samples = [
      new Uint8Array(0),
      encoder.encode("a"),
      encoder.encode("abc"),
      encoder.encode("Café 📝 Obsidian"),
      Uint8Array.from({ length: 256 }, (_, i) => i),
    ];

    for (const sample of samples) {
      const expectedHex = createHash("sha256").update(sample).digest("hex");
      const expectedB64Url = createHash("sha256")
        .update(sample)
        .digest("base64url");

      expect(await sha256Hex(sample)).toBe(expectedHex);
      expect(await sha256Base64Url(sample)).toBe(expectedB64Url);
      expect(hexToBase64Url(expectedHex)).toBe(expectedB64Url);
      expect(expectedB64Url).toHaveLength(43);
    }
  });

  it("hashes only the viewed slice for Uint8Array views with non-zero byteOffset", async () => {
    const full = encoder.encode("prefix-Hello Obsidian-suffix");
    const slice = full.subarray(7, 21); // "Hello Obsidian"
    const expectedHex = createHash("sha256").update(slice).digest("hex");
    const expectedB64Url = createHash("sha256")
      .update(slice)
      .digest("base64url");

    expect(slice.byteOffset).toBe(7);
    expect(await sha256Hex(slice)).toBe(expectedHex);
    expect(await sha256Base64Url(slice)).toBe(expectedB64Url);
  });

  it("encodes arbitrary byte lengths as unpadded base64url and rejects invalid hex", () => {
    expect(bytesToBase64Url(new Uint8Array(0))).toBe("");
    expect(bytesToBase64Url(Uint8Array.from([0xfb, 0xff]))).toBe("-_8");
    expect(bytesToBase64Url(Uint8Array.from([0x01]))).toBe("AQ");

    expect(() => hexToBase64Url("")).toThrow();
    expect(() => hexToBase64Url("abc")).toThrow();
    expect(() => hexToBase64Url("zzzz")).toThrow();
  });
});
