import { App, Modal, Notice } from "obsidian";
import {
  DeviceCodeResponse,
  OAuthTokens,
  pollDeviceTokenOnce,
  requestDeviceCode,
} from "./oauth";
import { HttpClient } from "./types";

export interface DeviceAuthModalOptions {
  http: HttpClient;
  clientId: string;
  clientSecret: string;
  onSuccess: (tokens: OAuthTokens) => Promise<void>;
}

/**
 * Interactive modal for Google's OAuth 2.0 Device Authorization Grant.
 * Works identically on Desktop and iOS without a localhost redirect server.
 */
export class DeviceAuthModal extends Modal {
  private pollTimer: number | null = null;
  private isClosed = false;
  private isPolling = false;
  private pollIntervalMs = 5000;
  private deviceCodeData: DeviceCodeResponse | null = null;
  private statusEl: HTMLElement | null = null;
  private visibilityHandler: (() => void) | null = null;

  constructor(app: App, private readonly options: DeviceAuthModalOptions) {
    super(app);
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("sgds-auth-modal");

    contentEl.createEl("h2", { text: "Sign in to Google Drive" });

    if (!this.options.clientId.trim()) {
      contentEl.createEl("p", {
        text: "Please enter your Google Cloud OAuth Client ID in settings first.",
        cls: "sgds-status-error",
      });
      return;
    }

    this.statusEl = contentEl.createEl("p", {
      text: "Requesting verification code from Google...",
      cls: "sgds-status-text",
    });

    try {
      const codeData = await requestDeviceCode(this.options.http, this.options.clientId);
      if (this.isClosed) return;

      this.deviceCodeData = codeData;
      this.pollIntervalMs = Math.max(codeData.interval, 5) * 1000;
      this.renderCodeUI(codeData);
      this.attachVisibilityListener();
      this.scheduleNextPoll();
    } catch (err) {
      if (this.isClosed) return;
      this.setStatus(
        err instanceof Error ? err.message : "Failed to start Google sign-in.",
        true
      );
    }
  }

  private renderCodeUI(codeData: DeviceCodeResponse): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h2", { text: "Sign in to Google Drive" });

    const steps = contentEl.createEl("ol");
    steps.createEl("li", { text: "Copy the code below." });
    steps.createEl("li", {
      text: `Open ${codeData.verification_url} in your browser and paste the code.`,
    });
    steps.createEl("li", {
      text: "Approve access for your personal app, then return to Obsidian.",
    });

    contentEl.createDiv({
      text: codeData.user_code,
      cls: "sgds-code-box",
    });

    const btnRow = contentEl.createDiv({ cls: "sgds-button-row" });

    const copyBtn = btnRow.createEl("button", { text: "Copy code" });
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(codeData.user_code);
        new Notice("Code copied to clipboard");
      } catch {
        new Notice("Could not copy automatically — please select and copy the code above.");
      }
    });

    const openBtn = btnRow.createEl("button", {
      text: `Open ${codeData.verification_url.replace(/^https?:\/\//, "")}`,
      cls: "mod-cta",
    });
    openBtn.addEventListener("click", () => {
      window.open(codeData.verification_url, "_blank");
    });

    const checkNowBtn = btnRow.createEl("button", {
      text: "I've approved — check now",
    });
    checkNowBtn.addEventListener("click", () => {
      void this.pollNow();
    });

    const cancelBtn = btnRow.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => {
      this.close();
    });

    this.statusEl = contentEl.createEl("p", {
      text: "Waiting for approval in your browser...",
      cls: "sgds-status-text",
    });
  }

  private attachVisibilityListener(): void {
    this.visibilityHandler = () => {
      if (document.visibilityState === "visible" && !this.isClosed) {
        void this.pollNow();
      }
    };
    document.addEventListener("visibilitychange", this.visibilityHandler);
  }

  private setStatus(message: string, isError = false): void {
    if (!this.statusEl) return;
    this.statusEl.setText(message);
    this.statusEl.className = isError ? "sgds-status-error" : "sgds-status-text";
  }

  private scheduleNextPoll(): void {
    if (this.isClosed) return;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
    }
    this.pollTimer = window.setTimeout(() => {
      void this.pollNow();
    }, this.pollIntervalMs);
  }

  private async pollNow(): Promise<void> {
    if (this.isClosed || this.isPolling || !this.deviceCodeData) return;

    this.isPolling = true;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }

    try {
      const result = await pollDeviceTokenOnce(
        this.options.http,
        this.options.clientId,
        this.options.clientSecret,
        this.deviceCodeData.device_code
      );

      if (this.isClosed) return;

      switch (result.status) {
        case "success":
          await this.options.onSuccess(result.tokens);
          new Notice("Connected to Google Drive!");
          this.close();
          return;

        case "pending":
          this.setStatus("Waiting for approval in your browser...");
          this.scheduleNextPoll();
          return;

        case "slow_down":
          this.pollIntervalMs += 5000;
          this.setStatus("Waiting for approval in your browser (slowing down polling)...");
          this.scheduleNextPoll();
          return;

        case "denied":
          this.setStatus("Sign-in was canceled or denied in Google.", true);
          return;

        case "expired":
          this.setStatus("Verification code expired. Close and try signing in again.", true);
          return;

        case "error":
          this.setStatus(`Authentication error: ${result.message}`, true);
          return;
      }
    } catch (err) {
      if (!this.isClosed) {
        this.setStatus(
          err instanceof Error ? err.message : "Network error while checking approval.",
          true
        );
        this.scheduleNextPoll();
      }
    } finally {
      this.isPolling = false;
    }
  }

  onClose(): void {
    this.isClosed = true;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.visibilityHandler) {
      document.removeEventListener("visibilitychange", this.visibilityHandler);
      this.visibilityHandler = null;
    }
    this.contentEl.empty();
  }
}
