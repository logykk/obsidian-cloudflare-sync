import { Notice, Plugin, setIcon } from "obsidian";
import { SyncEngine } from "./engine";
import { CloudflareSyncSettingTab } from "./settings";
import type { CloudflareSyncData, ConnectionSettings, SyncStatusSnapshot } from "./types";

function createDeviceId(): string {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

export default class CloudflareSyncPlugin extends Plugin {
    data!: CloudflareSyncData;
    private engine: SyncEngine | null = null;
    private settingsTab: CloudflareSyncSettingTab | null = null;
    private statusBarEl: HTMLElement | null = null;
    private statusBarIcon: HTMLElement | null = null;
    private statusBarText: HTMLElement | null = null;
    private loaded = false;

    override async onload(): Promise<void> {
        const stored = (await this.loadData()) as Partial<CloudflareSyncData> | null;
        this.data = {
            connection: stored?.connection ?? null,
            options: {
                autoSync: stored?.options?.autoSync ?? true,
                showStatusBar: stored?.options?.showStatusBar ?? true,
            },
            syncState: {
                since: stored?.syncState?.since ?? 0,
                files: stored?.syncState?.files ?? {},
                deviceId: stored?.syncState?.deviceId || createDeviceId(),
            },
        };

        this.engine = new SyncEngine({
            app: this.app,
            getData: () => this.data,
            saveData: async () => {
                await this.saveData(this.data);
            },
            notify: (message) => new Notice(message, 6000),
            onStatus: (status) => this.updateStatusBar(status),
        });

        this.settingsTab = new CloudflareSyncSettingTab(this.app, this);
        this.addSettingTab(this.settingsTab);
        this.setupStatusBar();
        this.addRibbonIcon("cloud", "Cloudflare Sync", () => this.openSettings());
        this.addCommand({
            id: "sync-now",
            name: "Sync now",
            callback: () => void this.syncNow(),
        });
        this.addCommand({
            id: "toggle-pause",
            name: "Pause or resume sync",
            callback: () => void this.setAutoSync(!this.data.options.autoSync),
        });
        this.addCommand({
            id: "open-settings",
            name: "Open settings",
            callback: () => this.openSettings(),
        });

        this.registerEvent(this.app.vault.on("create", () => this.engine?.scheduleSync()));
        this.registerEvent(this.app.vault.on("modify", () => this.engine?.scheduleSync()));
        this.registerEvent(this.app.vault.on("delete", () => this.engine?.scheduleSync()));
        this.registerEvent(this.app.vault.on("rename", () => this.engine?.scheduleSync()));

        this.loaded = true;
        this.app.workspace.onLayoutReady(() => {
            if (!this.loaded) return;
            void this.startSync();
        });
        this.updateStatusBar(
            this.data.connection
                ? { phase: "connecting", message: "Connecting…", lastSyncAt: 0 }
                : { phase: "unconfigured", message: "Not connected", lastSyncAt: 0 }
        );
    }

    override onunload(): void {
        this.loaded = false;
        void this.engine?.stop();
    }

    getStatus(): SyncStatusSnapshot {
        return (
            this.engine?.getStatus() ?? {
                phase: "unconfigured",
                message: "Not connected",
                lastSyncAt: 0,
            }
        );
    }

    private setupStatusBar(): void {
        this.statusBarEl = this.addStatusBarItem();
        this.statusBarEl.addClass("cfs-status-bar");
        this.statusBarIcon = this.statusBarEl.createSpan({
            cls: "cfs-status-bar-icon",
        });
        this.statusBarText = this.statusBarEl.createSpan({
            cls: "cfs-status-bar-text",
        });
        this.statusBarEl.addEventListener("click", () => this.openSettings());
        this.statusBarEl.toggle(this.data.options.showStatusBar);
    }

    private updateStatusBar(status: SyncStatusSnapshot): void {
        if (!this.statusBarEl || !this.statusBarIcon || !this.statusBarText) return;
        this.statusBarEl.toggle(this.data.options.showStatusBar);
        const mapping: Record<SyncStatusSnapshot["phase"], { icon: string; label: string }> = {
            unconfigured: { icon: "cloud-off", label: "Connect" },
            connecting: { icon: "refresh-cw", label: "Connecting" },
            syncing: { icon: "refresh-cw", label: "Syncing" },
            synced: { icon: "cloud", label: "Synced" },
            paused: { icon: "cloud-off", label: "Paused" },
            offline: { icon: "wifi-off", label: "Offline" },
            error: { icon: "alert-triangle", label: "Sync error" },
        };
        const { icon, label } = mapping[status.phase];
        setIcon(this.statusBarIcon, icon);
        this.statusBarText.setText(label);
        this.statusBarEl.dataset.syncPhase = status.phase;
        this.statusBarEl.toggleClass("is-spinning", status.phase === "connecting" || status.phase === "syncing");
        this.statusBarEl.setAttribute(
            "aria-label",
            status.error ??
                (status.phase === "synced" ? "Cloudflare Sync: all notes synced" : `Cloudflare Sync: ${label}`)
        );
        this.settingsTab?.updateStatus(status);
    }

    private async startSync(): Promise<void> {
        if (!this.data.connection) {
            this.openSettings();
            return;
        }
        try {
            await this.engine?.connect(this.data.connection);
        } catch {
            // The engine publishes the user-facing error through status and Notice.
        }
    }

    async connect(connection: ConnectionSettings): Promise<void> {
        const previous = this.data.connection;
        const changed =
            !previous ||
            previous.serverUrl !== connection.serverUrl ||
            previous.username !== connection.username ||
            previous.databaseName !== connection.databaseName ||
            previous.passphrase !== connection.passphrase;
        this.data.connection = { ...connection };
        if (changed) {
            this.data.syncState = { since: 0, files: {}, deviceId: createDeviceId() };
        }
        await this.saveData(this.data);
        await this.engine?.connect(this.data.connection);
    }

    async disconnect(): Promise<void> {
        await this.engine?.stop();
        this.data.connection = null;
        this.data.syncState = { since: 0, files: {}, deviceId: createDeviceId() };
        await this.saveData(this.data);
        this.settingsTab?.resetForConnectionChange();
    }

    async setAutoSync(enabled: boolean, refreshSettings = true): Promise<void> {
        await this.engine?.setAutoSync(enabled);
        if (refreshSettings) this.settingsTab?.refresh();
        else this.settingsTab?.updateStatus(this.getStatus());
    }

    async setShowStatusBar(enabled: boolean): Promise<void> {
        this.data.options.showStatusBar = enabled;
        await this.saveData(this.data);
        this.statusBarEl?.toggle(enabled);
    }

    async syncNow(): Promise<void> {
        if (!this.data.connection) {
            this.openSettings();
            return;
        }
        await this.engine?.syncNow();
    }

    openSettings(): void {
        const app = this.app as unknown as {
            setting?: { open(): void; openTabById(id: string): void };
        };
        app.setting?.open();
        app.setting?.openTabById(this.manifest.id);
    }
}
