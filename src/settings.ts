import {
    App,
    Modal,
    Notice,
    PluginSettingTab,
    requireApiVersion,
    Setting,
    type SettingDefinitionControl,
    type SettingDefinitionGroup,
    type SettingDefinitionItem,
    type SettingDefinitionRender,
} from "obsidian";
import type CloudflareSyncPlugin from "./main";
import { isValidDatabaseName, normaliseServerUrl } from "./helpers";
import type { ConnectionSettings, SyncStatusSnapshot } from "./types";

type ConnectionField = keyof ConnectionSettings;

const SYNC_LIMITS_TEXT =
    "Files in this vault's configuration folder, .trash, and .git are excluded. Files larger than 10 MB are skipped.";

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
    private connectButton: HTMLButtonElement | null = null;
    private formErrorText = "";
    private draft: ConnectionSettings | null = null;

    constructor(
        app: App,
        private readonly plugin: CloudflareSyncPlugin
    ) {
        super(app, plugin);
    }

    override display(): void {
        this.renderLegacy();
    }

    /** Rebuilds the settings view in both the declarative and legacy runtimes. */
    refresh(): void {
        if (this.supportsDeclarativeSettings()) this.updateDeclarative();
        else this.renderLegacy();
    }

    /** Resets the connection form after disconnecting this device. */
    resetForConnectionChange(): void {
        this.draft = null;
        this.formErrorText = "";
        this.refresh();
    }

    private supportsDeclarativeSettings(): boolean {
        return requireApiVersion("1.13.0") && typeof this.update === "function";
    }

    private updateDeclarative(): void {
        if (requireApiVersion("1.13.0") && typeof this.update === "function") {
            this.update();
        }
    }

    private resetViewReferences(): void {
        this.statusCard = null;
        this.statusDot = null;
        this.statusTitle = null;
        this.statusDetail = null;
        this.statusError = null;
        this.syncButton = null;
        this.pauseButton = null;
        this.formError = null;
        this.connectButton = null;
    }

    private currentDraft(): ConnectionSettings {
        if (!this.draft) {
            const existing = this.plugin.data.connection;
            this.draft = existing
                ? { ...existing }
                : {
                      serverUrl: "",
                      username: "livesync",
                      password: "",
                      databaseName: "obsidian-sync",
                      passphrase: "",
                  };
        }
        return this.draft;
    }

    private isConnectionField(key: string): key is ConnectionField {
        return (
            key === "serverUrl" ||
            key === "username" ||
            key === "password" ||
            key === "databaseName" ||
            key === "passphrase"
        );
    }

    private requireString(value: unknown, key: string): string {
        if (typeof value !== "string") throw new TypeError(`Invalid value for ${key}.`);
        return value;
    }

    override getControlValue(key: string): unknown {
        if (key === "autoSync") return this.plugin.data.options.autoSync;
        if (key === "showStatusBar") return this.plugin.data.options.showStatusBar;
        if (this.isConnectionField(key)) return this.currentDraft()[key];
        throw new Error(`Unknown setting: ${key}`);
    }

    override async setControlValue(key: string, value: unknown): Promise<void> {
        switch (key) {
            case "autoSync":
                if (typeof value !== "boolean") throw new TypeError("Invalid value for autoSync.");
                await this.plugin.setAutoSync(value, false);
                return;
            case "showStatusBar":
                if (typeof value !== "boolean") throw new TypeError("Invalid value for showStatusBar.");
                await this.plugin.setShowStatusBar(value);
                return;
            case "serverUrl":
                this.currentDraft().serverUrl = this.requireString(value, key).trim();
                return;
            case "username":
                this.currentDraft().username = this.requireString(value, key).trim();
                return;
            case "password":
                this.currentDraft().password = this.requireString(value, key);
                return;
            case "databaseName":
                this.currentDraft().databaseName = this.requireString(value, key).trim().toLowerCase();
                return;
            case "passphrase":
                this.currentDraft().passphrase = this.requireString(value, key);
                return;
            default:
                throw new Error(`Unknown setting: ${key}`);
        }
    }

    override getSettingDefinitions(): SettingDefinitionItem[] {
        this.resetViewReferences();
        const connection = this.plugin.data.connection;
        const definitions: SettingDefinitionItem[] = connection
            ? this.createConnectedDefinitions(connection)
            : this.createConnectionDefinitions();
        definitions.push(this.createLimitsDefinition());
        return definitions;
    }

    private createTextRow(
        name: string,
        desc: string,
        className: string,
        text: string,
        searchable = true
    ): SettingDefinitionRender {
        return {
            name,
            desc,
            ...(searchable ? {} : { searchable: false }),
            render: (setting) => {
                setting.settingEl.empty();
                setting.settingEl.addClass("cfs-custom-row");
                setting.settingEl.createEl("p", { cls: className, text });
            },
        };
    }

    private createLimitsDefinition(): SettingDefinitionRender {
        return this.createTextRow("Sync limits", SYNC_LIMITS_TEXT, "cfs-footnote", SYNC_LIMITS_TEXT, false);
    }

    private createPasswordDefinition(
        name: string,
        desc: string | undefined,
        field: "password" | "passphrase"
    ): SettingDefinitionRender {
        return {
            name,
            ...(desc ? { desc } : {}),
            render: (setting) => {
                setting.addText((text) => {
                    text.inputEl.type = "password";
                    text.setPlaceholder(name);
                    text.setValue(this.currentDraft()[field]).onChange((value) => {
                        this.currentDraft()[field] = value;
                    });
                });
            },
        };
    }

    private createConnectionDefinitions(): SettingDefinitionItem[] {
        const workerUrl: SettingDefinitionControl = {
            name: "Worker URL",
            desc: "The HTTPS address of your deployed Cloudflare Worker.",
            control: {
                type: "text",
                key: "serverUrl",
                placeholder: "https://livesync.example.workers.dev",
            },
        };
        const username: SettingDefinitionControl = {
            name: "Username",
            control: { type: "text", key: "username" },
        };
        const vaultName: SettingDefinitionControl = {
            name: "Vault name",
            desc: "Use the same lowercase name on each device to synchronise this vault.",
            control: { type: "text", key: "databaseName" },
        };
        const workerPassword = this.createPasswordDefinition(
            "Worker password",
            "The password configured as SYNC_PASSWORD on your Worker.",
            "password"
        );
        const encryptionPassword = this.createPasswordDefinition(
            "Encryption password",
            "Required. Use the same password on every device. Keep it somewhere safe.",
            "passphrase"
        );
        const errorRow: SettingDefinitionRender = {
            name: "Connection error",
            desc: this.formErrorText,
            searchable: false,
            visible: () => this.formErrorText.length > 0,
            render: (setting) => {
                setting.settingEl.addClass("cfs-error-row");
            },
        };
        const connectRow: SettingDefinitionRender = {
            name: "Connect",
            desc: "Validate these details and start syncing this vault.",
            render: (setting) => {
                setting.addButton((button) => {
                    this.connectButton = button.buttonEl;
                    button
                        .setButtonText("Connect")
                        .setCta()
                        .onClick(() => {
                            void this.attemptConnect();
                        });
                });
            },
        };

        return [
            this.createTextRow(
                "Connect this vault",
                "Connect this vault to your Cloudflare Worker. Your notes are encrypted on this device before upload.",
                "cfs-lead",
                "Connect this vault to your Cloudflare Worker. Your notes are encrypted on this device before upload."
            ),
            workerUrl,
            username,
            workerPassword,
            vaultName,
            encryptionPassword,
            errorRow,
            connectRow,
        ];
    }

    private createConnectedDefinitions(connection: ConnectionSettings): SettingDefinitionItem[] {
        const statusRow: SettingDefinitionRender = {
            name: "Sync status",
            desc: "Current synchronisation state for this vault.",
            aliases: ["Sync now", "Pause sync", "Resume sync", "Cloudflare Sync"],
            render: (setting) => {
                setting.settingEl.empty();
                setting.settingEl.addClass("cfs-custom-row");
                this.buildStatusCard(setting.settingEl);
            },
        };
        const automaticSync: SettingDefinitionControl = {
            name: "Sync automatically",
            desc: "Keep LiveSync-style continuous synchronisation active while Obsidian is open.",
            control: { type: "toggle", key: "autoSync" },
        };
        const statusBar: SettingDefinitionControl = {
            name: "Show status bar item",
            desc: "Display the current sync state at the bottom of the Obsidian window.",
            control: { type: "toggle", key: "showStatusBar" },
        };
        const accountRow: SettingDefinitionRender = {
            name: "Connected account",
            desc: `Account: ${connection.username}. Vault: ${connection.databaseName}.`,
            render: (setting) => {
                setting.settingEl.empty();
                setting.settingEl.addClass("cfs-custom-row");
                this.buildConnectionInfo(setting.settingEl, connection);
            },
        };
        const disconnectRow: SettingDefinitionRender = {
            name: "Disconnect this device",
            desc: "Stops syncing on this device. Local notes and files on the server are kept.",
            render: (setting) => {
                setting.addButton((button) => {
                    button.setButtonText("Disconnect");
                    if (requireApiVersion("1.13.0") && typeof button.setDestructive === "function") {
                        button.setDestructive();
                    } else {
                        button.buttonEl.classList.add("mod-warning");
                    }
                    button.onClick(() => this.openDisconnectConfirmation());
                });
            },
        };
        const connectionGroup: SettingDefinitionGroup = {
            type: "group",
            heading: "Connection",
            items: [accountRow, disconnectRow],
        };
        return [statusRow, automaticSync, statusBar, connectionGroup];
    }

    private buildStatusCard(containerEl: HTMLElement): void {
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
            void this.plugin.setAutoSync(!this.plugin.data.options.autoSync, false);
        });
        this.updateStatus(this.plugin.getStatus());
    }

    private buildConnectionInfo(containerEl: HTMLElement, connection: ConnectionSettings): void {
        const info = containerEl.createDiv({ cls: "cfs-connection-info" });
        info.createDiv({ text: `Account: ${connection.username}` });
        info.createDiv({ text: `Vault: ${connection.databaseName}` });
        info.createDiv({ text: `Worker: ${connection.serverUrl}` });
    }

    private openDisconnectConfirmation(): void {
        new ConfirmModal(
            this.app,
            "Disconnect Cloudflare Sync?",
            "This device will stop syncing. Your local vault files and the remote vault are kept.",
            "Disconnect",
            () => {
                void this.plugin.disconnect();
            }
        ).open();
    }

    private renderLegacy(): void {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.addClass("cfs-settings");
        this.resetViewReferences();
        const connection = this.plugin.data.connection;
        if (!connection) {
            this.renderLegacyConnectionForm(containerEl);
        } else {
            this.renderLegacyConnectedView(containerEl, connection);
        }
        containerEl.createEl("p", {
            cls: "cfs-footnote",
            text: SYNC_LIMITS_TEXT,
        });
    }

    private renderLegacyConnectionForm(containerEl: HTMLElement): void {
        containerEl.createEl("p", {
            cls: "cfs-lead",
            text: "Connect this vault to your Cloudflare Worker. Your notes are encrypted on this device before upload.",
        });
        const draft = this.currentDraft();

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
        if (this.formErrorText) {
            this.formError.setText(this.formErrorText);
        } else {
            this.formError.hide();
        }
        this.connectButton = containerEl.createEl("button", {
            cls: "mod-cta cfs-connect-button",
            text: "Connect",
        });
        this.connectButton.addEventListener("click", () => {
            void this.attemptConnect();
        });
    }

    private renderLegacyConnectedView(containerEl: HTMLElement, connection: ConnectionSettings): void {
        this.buildStatusCard(containerEl);

        new Setting(containerEl)
            .setName("Sync automatically")
            .setDesc("Keep LiveSync-style continuous synchronisation active while Obsidian is open.")
            .addToggle((toggle) =>
                toggle
                    .setValue(this.plugin.data.options.autoSync)
                    .onChange((value) => void this.plugin.setAutoSync(value, false))
            );

        new Setting(containerEl)
            .setName("Show status bar item")
            .setDesc("Display the current sync state at the bottom of the Obsidian window.")
            .addToggle((toggle) =>
                toggle
                    .setValue(this.plugin.data.options.showStatusBar)
                    .onChange((value) => void this.plugin.setShowStatusBar(value))
            );

        new Setting(containerEl).setName("Connection").setHeading();
        this.buildConnectionInfo(containerEl, connection);

        new Setting(containerEl)
            .setName("Disconnect this device")
            .setDesc("Stops syncing on this device. Local notes and files on the server are kept.")
            .addButton((button) => {
                button.setButtonText("Disconnect");
                button.buttonEl.classList.add("mod-warning");
                button.onClick(() => this.openDisconnectConfirmation());
            });
    }

    private clearFormError(): void {
        if (!this.formErrorText) return;
        this.formErrorText = "";
        if (this.supportsDeclarativeSettings()) this.updateDeclarative();
        else this.formError?.hide();
    }

    private showFormError(message: string): void {
        this.formErrorText = message;
        if (this.supportsDeclarativeSettings()) {
            this.updateDeclarative();
            return;
        }
        if (!this.formError) return;
        this.formError.setText(message);
        this.formError.show();
    }

    private setConnectBusy(busy: boolean): void {
        if (!this.connectButton) return;
        this.connectButton.disabled = busy;
        this.connectButton.setText(busy ? "Connecting…" : "Connect");
    }

    private async attemptConnect(): Promise<void> {
        this.clearFormError();
        const draft = this.currentDraft();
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
        this.setConnectBusy(true);
        try {
            await this.plugin.connect({ ...draft, serverUrl });
            new Notice("Connected to Cloudflare Sync.");
            this.formErrorText = "";
            this.refresh();
        } catch (error) {
            this.showFormError(error instanceof Error ? error.message : String(error));
            this.setConnectBusy(false);
        }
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
