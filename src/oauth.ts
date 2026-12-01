import { HttpClient, HttpResponse } from "./types";

export const DEVICE_CODE_URL = "https://oauth2.googleapis.com/device/code";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";

export interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_url: string;
  expires_in: number;
  interval: number;
}

export interface OAuthTokens {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type: string;
  scope?: string;
}

export type DevicePollResult =
  | { status: "success"; tokens: OAuthTokens }
  | { status: "pending" }
  | { status: "slow_down" }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "error"; message: string };

export class OAuthInvalidGrantError extends Error {
  constructor(message = "Google authorization has expired or been revoked. Please sign in again.") {
    super(message);
    this.name = "OAuthInvalidGrantError";
  }
}

function encodeFormBody(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([key, val]) => `${encodeURIComponent(key)}=${encodeURIComponent(val)}`)
    .join("&");
}

function parseJsonSafe(response: HttpResponse): Record<string, unknown> {
  if (response.json && typeof response.json === "object") {
    return response.json as Record<string, unknown>;
  }
  try {
    const parsed = JSON.parse(response.text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Initiates Google's OAuth 2.0 Device Authorization Grant ("TVs and Limited Input devices").
 */
export async function requestDeviceCode(
  http: HttpClient,
  clientId: string
): Promise<DeviceCodeResponse> {
  const response = await http({
    url: DEVICE_CODE_URL,
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: encodeFormBody({
      client_id: clientId.trim(),
      scope: DRIVE_FILE_SCOPE,
    }),
  });

  const data = parseJsonSafe(response);
  if (response.status < 200 || response.status >= 300) {
    const detail =
      (typeof data.error_description === "string" && data.error_description) ||
      (typeof data.error === "string" && data.error) ||
      `HTTP ${response.status}`;
    throw new Error(`Failed to request device code: ${detail}`);
  }

  return {
    device_code: String(data.device_code ?? ""),
    user_code: String(data.user_code ?? ""),
    verification_url: String(
      data.verification_url ?? data.verification_uri ?? "https://www.google.com/device"
    ),
    expires_in: typeof data.expires_in === "number" ? data.expires_in : 1800,
    interval: typeof data.interval === "number" ? data.interval : 5,
  };
}

/**
 * Performs a single poll to Google's token endpoint for the Device Code Flow.
 */
export async function pollDeviceTokenOnce(
  http: HttpClient,
  clientId: string,
  clientSecret: string,
  deviceCode: string
): Promise<DevicePollResult> {
  const params: Record<string, string> = {
    client_id: clientId.trim(),
    device_code: deviceCode,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  };
  if (clientSecret.trim()) {
    params.client_secret = clientSecret.trim();
  }

  const response = await http({
    url: TOKEN_URL,
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: encodeFormBody(params),
  });

  const data = parseJsonSafe(response);
  if (response.status >= 200 && response.status < 300) {
    return {
      status: "success",
      tokens: {
        access_token: String(data.access_token ?? ""),
        refresh_token:
          typeof data.refresh_token === "string" ? data.refresh_token : undefined,
        expires_in: typeof data.expires_in === "number" ? data.expires_in : 3600,
        token_type: typeof data.token_type === "string" ? data.token_type : "Bearer",
        scope: typeof data.scope === "string" ? data.scope : undefined,
      },
    };
  }

  const errorCode = typeof data.error === "string" ? data.error : "";
  if (errorCode === "authorization_pending") {
    return { status: "pending" };
  }
  if (errorCode === "slow_down") {
    return { status: "slow_down" };
  }
  if (errorCode === "access_denied") {
    return { status: "denied" };
  }
  if (errorCode === "expired_token") {
    return { status: "expired" };
  }

  const description =
    (typeof data.error_description === "string" && data.error_description) ||
    errorCode ||
    `HTTP ${response.status}`;
  return { status: "error", message: description };
}

/**
 * Exchanges a stored refresh_token for a fresh short-lived access_token.
 */
export async function refreshAccessToken(
  http: HttpClient,
  clientId: string,
  clientSecret: string,
  refreshToken: string
): Promise<OAuthTokens> {
  const params: Record<string, string> = {
    client_id: clientId.trim(),
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  };
  if (clientSecret.trim()) {
    params.client_secret = clientSecret.trim();
  }

  const response = await http({
    url: TOKEN_URL,
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: encodeFormBody(params),
  });

  const data = parseJsonSafe(response);
  if (response.status < 200 || response.status >= 300) {
    const errorCode = typeof data.error === "string" ? data.error : "";
    const description =
      (typeof data.error_description === "string" && data.error_description) ||
      errorCode ||
      `HTTP ${response.status}`;

    if (errorCode === "invalid_grant") {
      throw new OAuthInvalidGrantError(
        `Google refresh token is invalid or revoked (${description}). Please sign in again.`
      );
    }
    throw new Error(`Token refresh failed: ${description}`);
  }

  return {
    access_token: String(data.access_token ?? ""),
    refresh_token:
      typeof data.refresh_token === "string" ? data.refresh_token : undefined,
    expires_in: typeof data.expires_in === "number" ? data.expires_in : 3600,
    token_type: typeof data.token_type === "string" ? data.token_type : "Bearer",
    scope: typeof data.scope === "string" ? data.scope : undefined,
  };
}

export interface TokenStore {
  getCredentials(): {
    clientId: string;
    clientSecret: string;
    accessToken: string;
    refreshToken: string;
    tokenExpiresAt: number;
  };
  saveTokens(tokens: {
    accessToken: string;
    refreshToken?: string;
    tokenExpiresAt: number;
  }): Promise<void>;
  clearTokens(): Promise<void>;
}

/**
 * Coordinates OAuth access token validity, proactive refresh, and concurrent refresh deduplication.
 */
export class TokenManager {
  private refreshPromise: Promise<string> | null = null;
  private readonly now: () => number;

  constructor(
    private readonly http: HttpClient,
    private readonly store: TokenStore,
    now: () => number = () => Date.now()
  ) {
    this.now = now;
  }

  /**
   * Returns a valid access token, refreshing proactively if within 60s of expiry
   * or when `forceRefresh` is true (e.g. after a 401 response).
   */
  async getValidAccessToken(forceRefresh = false): Promise<string> {
    const creds = this.store.getCredentials();
    if (!creds.clientId.trim()) {
      throw new Error("Google OAuth Client ID is not configured.");
    }

    const isExpiringSoon = this.now() >= creds.tokenExpiresAt - 60_000;
    if (!forceRefresh && creds.accessToken && !isExpiringSoon) {
      return creds.accessToken;
    }

    if (!creds.refreshToken) {
      throw new Error("Not signed in to Google Drive. Please sign in from plugin settings.");
    }

    if (!this.refreshPromise) {
      this.refreshPromise = this.performRefresh().finally(() => {
        this.refreshPromise = null;
      });
    }

    return this.refreshPromise;
  }

  private async performRefresh(): Promise<string> {
    const creds = this.store.getCredentials();
    try {
      const tokens = await refreshAccessToken(
        this.http,
        creds.clientId,
        creds.clientSecret,
        creds.refreshToken
      );
      const expiresAt = this.now() + tokens.expires_in * 1000;
      await this.store.saveTokens({
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        tokenExpiresAt: expiresAt,
      });
      return tokens.access_token;
    } catch (err) {
      if (err instanceof OAuthInvalidGrantError) {
        await this.store.clearTokens();
      }
      throw err;
    }
  }
}
