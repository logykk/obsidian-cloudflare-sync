import { App, Modal, Notice, PluginSettingTab, Setting } from "obsidian";
import type CloudflareSyncPlugin from "./main";
import { isValidDatabaseName, normaliseServerUrl } from "./helpers";
import type { ConnectionSettings, SyncStatusSnapshot } from "./types";

function formatRelativeTime(timestamp: number): string {
    if (!timestamp) return "Not synced yet";
    const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
    if (seconds < 10) return "Just now";
    if (seconds < 60) return `${seconds} seconds ago`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
    return new Date(timestamp).toLocaleDateString();
}

class ConfirmModal extends Modal {
    private resolved = false;

    constructor(
        app: App,
        private readonly title: string,
        private readonly message: string,
        private readonly confirmText: string,
        private readonly onConfirm: () => void
    ) {
        super(app);
    }

    override onOpen(): void {
        this.contentEl.createEl("h3", { text: this.title });
        this.contentEl.createEl("p", { text: this.message });
        const buttons = this.contentEl.createDiv({ cls: "modal-button-container" });
        buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
        const confirm = buttons.createEl("button", {
            text: this.confirmText,
            cls: "mod-warning",
        });
        confirm.addEventListener("click", () => {
            this.resolved = true;
            this.close();
            this.onConfirm();
        });
    }

    override onClose(): void {
        this.contentEl.empty();
        if (this.resolved) return;
    }
}

export class CloudflareSyncSettingTab extends PluginSettingTab {
    private statusCard: HTMLElement | null = null;
    private statusDot: HTMLElement | null = null;
    private statusTitle: HTMLElement | null = null;
    private statusDetail: HTMLElement | null = null;
    private statusError: HTMLElement | null = null;
    private syncButton: HTMLButtonElement | null = null;
    private pauseButton: HTMLButtonElement | null = null;
    private formError: HTMLElement | null = null;
    private statusBarToggle: Setting | null = null;

    constructor(
        app: App,
        private readonly plugin: CloudflareSyncPlugin
    ) {
        super(app, plugin);
    }

    override display(): void {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.addClass("cfs-settings");
        new Setting(containerEl).setName("Cloudflare Sync").setHeading();
        const connection = this.plugin.data.connection;
        if (!connection) {
            this.renderConnectionForm(containerEl);
        } else {
            this.renderConnectedView(containerEl, connection);
        }
        containerEl.createEl("p", {
            cls: "cfs-footnote",
            text: `Files in ${this.app.vault.configDir}, .trash, and .git are excluded. Files larger than 10 MB are skipped.`,
        });
    }

    private renderConnectionForm(containerEl: HTMLElement): void {
        containerEl.createEl("p", {
            cls: "cfs-lead",
            text: "Connect this vault to your Cloudflare Worker. Your notes are encrypted on this device before upload.",
        });
        const existing = this.plugin.data.connection;
        const draft: ConnectionSettings = existing
            ? { ...existing }
            : {
                  serverUrl: "",
                  username: "livesync",
                  password: "",
                  databaseName: "obsidian-sync",
                  passphrase: "",
              };

        new Setting(containerEl)
            .setName("Worker URL")
            .setDesc("The HTTPS address of your deployed Cloudflare Worker.")
            .addText((text) =>
                text
                    .setPlaceholder("https://livesync.example.workers.dev")
                    .setValue(draft.serverUrl)
                    .onChange((value) => (draft.serverUrl = value.trim()))
            );

        new Setting(containerEl)
            .setName("Username")
            .addText((text) => text.setValue(draft.username).onChange((value) => (draft.username = value.trim())));

        new Setting(containerEl).setName("Worker password").addText((text) => {
            text.inputEl.type = "password";
            text.setValue(draft.password).onChange((value) => (draft.password = value));
        });

        new Setting(containerEl)
            .setName("Vault name")
            .setDesc("Use the same lowercase name on each device to synchronise this vault.")
            .addText((text) =>
                text.setValue(draft.databaseName).onChange((value) => (draft.databaseName = value.trim().toLowerCase()))
            );

        new Setting(containerEl)
            .setName("Encryption password")
            .setDesc("Required. Use the same password on every device. Keep it somewhere safe.")
            .addText((text) => {
                text.inputEl.type = "password";
                text.setValue(draft.passphrase).onChange((value) => (draft.passphrase = value));
            });

        this.formError = containerEl.createDiv({ cls: "cfs-error" });
        this.formError.hide();
        const connectButton = containerEl.createEl("button", {
            cls: "mod-cta cfs-connect-button",
            text: "Connect",
        });
        connectButton.addEventListener("click", () => {
            void this.attemptConnect(draft, connectButton);
        });
    }

    private async attemptConnect(draft: ConnectionSettings, connectButton: HTMLButtonElement): Promise<void> {
        if (!this.formError) return;
        this.formError.hide();
        let serverUrl: string;
        try {
            serverUrl = normaliseServerUrl(draft.serverUrl);
        } catch (error) {
            this.showFormError(error instanceof Error ? error.message : String(error));
            return;
        }
        if (!draft.username || !draft.password) {
            this.showFormError("Enter your Worker username and password.");
            return;
        }
        if (!isValidDatabaseName(draft.databaseName)) {
            this.showFormError("Vault names must use lowercase letters, numbers, dots, hyphens, or underscores.");
            return;
        }
        if (!draft.passphrase) {
            this.showFormError("Enter an encryption password.");
            return;
        }
        connectButton.disabled = true;
        connectButton.setText("Connecting…");
        try {
            await this.plugin.connect({ ...draft, serverUrl });
            new Notice("Connected to Cloudflare Sync.");
            this.display();
        } catch (error) {
            this.showFormError(error instanceof Error ? error.message : String(error));
            connectButton.disabled = false;
            connectButton.setText("Connect");
        }
    }

    private showFormError(message: string): void {
        if (!this.formError) return;
        this.formError.setText(message);
        this.formError.show();
    }

    private renderConnectedView(containerEl: HTMLElement, connection: ConnectionSettings): void {
        this.statusCard = containerEl.createDiv({ cls: "cfs-card" });
        const row = this.statusCard.createDiv({ cls: "cfs-status-row" });
        this.statusDot = row.createSpan({ cls: "cfs-status-dot" });
        this.statusTitle = row.createSpan({ cls: "cfs-status-title" });
        this.statusDetail = this.statusCard.createDiv({ cls: "cfs-meta" });
        this.statusError = this.statusCard.createDiv({ cls: "cfs-error" });
        this.statusError.hide();
        const actions = this.statusCard.createDiv({ cls: "cfs-actions" });
        this.syncButton = actions.createEl("button", {
            cls: "mod-cta",
            text: "Sync now",
        });
        this.syncButton.addEventListener("click", () => void this.plugin.syncNow());
        this.pauseButton = actions.createEl("button", { text: "Pause sync" });
        this.pauseButton.addEventListener("click", () => {
            void this.plugin.setAutoSync(!this.plugin.data.options.autoSync);
        });

        new Setting(containerEl)
            .setName("Sync automatically")
            .setDesc("Keep LiveSync-style continuous synchronisation active while Obsidian is open.")
            .addToggle((toggle) =>
                toggle
                    .setValue(this.plugin.data.options.autoSync)
                    .onChange((value) => void this.plugin.setAutoSync(value))
            );

        this.statusBarToggle = new Setting(containerEl)
            .setName("Show status bar item")
            .setDesc("Display the current sync state at the bottom of the Obsidian window.")
            .addToggle((toggle) =>
                toggle
                    .setValue(this.plugin.data.options.showStatusBar)
                    .onChange((value) => void this.plugin.setShowStatusBar(value))
            );

        new Setting(containerEl).setName("Connection").setHeading();
        const info = containerEl.createDiv({ cls: "cfs-connection-info" });
        info.createDiv({ text: `Account: ${connection.username}` });
        info.createDiv({ text: `Vault: ${connection.databaseName}` });
        info.createDiv({ text: `Worker: ${connection.serverUrl}` });

        new Setting(containerEl)
            .setName("Disconnect this device")
            .setDesc("Stops syncing on this device. Local notes and files on the server are kept.")
            .addButton((button) =>
                button
                    .setButtonText("Disconnect")
                    .setWarning()
                    .onClick(() => {
                        new ConfirmModal(
                            this.app,
                            "Disconnect Cloudflare Sync?",
                            "This device will stop syncing. Your local vault files and the remote vault are kept.",
                            "Disconnect",
                            () => {
                                void this.plugin.disconnect();
                            }
                        ).open();
                    })
            );
        this.updateStatus(this.plugin.getStatus());
    }

    updateStatus(status: SyncStatusSnapshot): void {
        if (!this.statusCard || !this.statusTitle || !this.statusDetail || !this.statusDot) return;
        const connection = this.plugin.data.connection;
        this.statusCard.removeClass("is-synced", "is-syncing", "is-paused", "is-error", "is-offline", "is-connecting");
        this.statusCard.addClass(`is-${status.phase}`);
        if (this.statusError) {
            if (status.error) {
                this.statusError.setText(status.error);
                this.statusError.show();
            } else {
                this.statusError.hide();
            }
        }
        if (this.syncButton) this.syncButton.disabled = status.phase === "syncing" || status.phase === "connecting";
        if (this.pauseButton) {
            const paused = !this.plugin.data.options.autoSync;
            this.pauseButton.setText(paused ? "Resume sync" : "Pause sync");
        }
        if (this.statusBarToggle) this.statusBarToggle.settingEl.toggle(this.plugin.data.options.showStatusBar);

        const labels: Record<SyncStatusSnapshot["phase"], string> = {
            unconfigured: "Not connected",
            connecting: "Connecting…",
            syncing: "Syncing…",
            synced: "All notes synced",
            paused: "Sync paused",
            offline: "Offline",
            error: "Sync needs attention",
        };
        this.statusTitle.setText(labels[status.phase]);
        const vault = connection?.databaseName ?? "";
        this.statusDetail.setText(
            status.phase === "synced"
                ? `${formatRelativeTime(status.lastSyncAt)} · ${vault}`
                : status.phase === "paused"
                  ? `Automatic syncing is paused · ${vault}`
                  : vault
        );
    }
}
