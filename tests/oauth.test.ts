import { describe, expect, it, vi } from "vitest";
import {
  DRIVE_FILE_SCOPE,
  OAuthInvalidGrantError,
  pollDeviceTokenOnce,
  refreshAccessToken,
  requestDeviceCode,
  TokenManager,
  TokenStore,
} from "../src/oauth";
import { HttpClient, HttpRequest, HttpResponse } from "../src/types";

function makeResponse(status: number, body: unknown): HttpResponse {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    status,
    headers: { "content-type": "application/json" },
    text,
    json: typeof body === "string" ? undefined : body,
    arrayBuffer: new TextEncoder().encode(text).buffer,
  };
}

describe("OAuth Device Flow & TokenManager", () => {
  it("requests a device code with drive.file scope", async () => {
    const calls: HttpRequest[] = [];
    const http: HttpClient = async (req) => {
      calls.push(req);
      return makeResponse(200, {
        device_code: "dev-123",
        user_code: "ABCD-EFGH",
        verification_url: "https://www.google.com/device",
        expires_in: 1800,
        interval: 5,
      });
    };

    const res = await requestDeviceCode(http, "my-client-id");
    expect(res.device_code).toBe("dev-123");
    expect(res.user_code).toBe("ABCD-EFGH");
    expect(calls[0].body).toContain(`scope=${encodeURIComponent(DRIVE_FILE_SCOPE)}`);
    expect(calls[0].body).toContain("client_id=my-client-id");
  });

  it("handles all device polling states", async () => {
    const states = [
      makeResponse(428, { error: "authorization_pending" }),
      makeResponse(403, { error: "slow_down" }),
      makeResponse(400, { error: "access_denied" }),
      makeResponse(400, { error: "expired_token" }),
      makeResponse(200, {
        access_token: "acc-1",
        refresh_token: "ref-1",
        expires_in: 3600,
        token_type: "Bearer",
      }),
    ];
    let idx = 0;
    const http: HttpClient = async () => states[idx++];

    expect((await pollDeviceTokenOnce(http, "cid", "csec", "dev")).status).toBe("pending");
    expect((await pollDeviceTokenOnce(http, "cid", "csec", "dev")).status).toBe("slow_down");
    expect((await pollDeviceTokenOnce(http, "cid", "csec", "dev")).status).toBe("denied");
    expect((await pollDeviceTokenOnce(http, "cid", "csec", "dev")).status).toBe("expired");

    const ok = await pollDeviceTokenOnce(http, "cid", "csec", "dev");
    expect(ok).toEqual({
      status: "success",
      tokens: {
        access_token: "acc-1",
        refresh_token: "ref-1",
        expires_in: 3600,
        token_type: "Bearer",
        scope: undefined,
      },
    });
  });

  it("throws OAuthInvalidGrantError and clears tokens when refresh token is revoked", async () => {
    const http: HttpClient = async () =>
      makeResponse(400, {
        error: "invalid_grant",
        error_description: "Token has been expired or revoked.",
      });

    await expect(
      refreshAccessToken(http, "cid", "csec", "bad-refresh")
    ).rejects.toBeInstanceOf(OAuthInvalidGrantError);

    let cleared = false;
    const store: TokenStore = {
      getCredentials: () => ({
        clientId: "cid",
        clientSecret: "csec",
        accessToken: "old-acc",
        refreshToken: "bad-refresh",
        tokenExpiresAt: 0,
      }),
      saveTokens: async () => {},
      clearTokens: async () => {
        cleared = true;
      },
    };

    const manager = new TokenManager(http, store, () => 1_000_000);
    await expect(manager.getValidAccessToken()).rejects.toBeInstanceOf(OAuthInvalidGrantError);
    expect(cleared).toBe(true);
  });

  it("proactively refreshes near-expiry tokens and deduplicates concurrent refreshes", async () => {
    let currentTime = 1_000_000;
    let state = {
      clientId: "cid",
      clientSecret: "csec",
      accessToken: "stale-acc",
      refreshToken: "ref-token",
      tokenExpiresAt: currentTime + 30_000, // within 60s window
    };

    const httpSpy = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return makeResponse(200, {
        access_token: "fresh-acc",
        expires_in: 3600,
        token_type: "Bearer",
      });
    });

    const store: TokenStore = {
      getCredentials: () => ({ ...state }),
      saveTokens: async (tokens) => {
        state.accessToken = tokens.accessToken;
        if (tokens.refreshToken) state.refreshToken = tokens.refreshToken;
        state.tokenExpiresAt = tokens.tokenExpiresAt;
      },
      clearTokens: async () => {
        state.accessToken = "";
        state.refreshToken = "";
      },
    };

    const manager = new TokenManager(httpSpy, store, () => currentTime);

    const [t1, t2, t3] = await Promise.all([
      manager.getValidAccessToken(),
      manager.getValidAccessToken(),
      manager.getValidAccessToken(),
    ]);

    expect(t1).toBe("fresh-acc");
    expect(t2).toBe("fresh-acc");
    expect(t3).toBe("fresh-acc");
    expect(httpSpy).toHaveBeenCalledTimes(1);

    // Subsequent call within valid window reuses cached token without HTTP call
    const t4 = await manager.getValidAccessToken();
    expect(t4).toBe("fresh-acc");
    expect(httpSpy).toHaveBeenCalledTimes(1);
  });
});
