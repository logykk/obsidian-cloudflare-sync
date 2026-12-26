export interface ConnectionSettings {
    serverUrl: string;
    username: string;
    password: string;
    databaseName: string;
    passphrase: string;
}

export interface PluginOptions {
    autoSync: boolean;
    showStatusBar: boolean;
}

export interface SyncedFile {
    hash: string;
    rev: string;
    mtime: number;
    size: number;
    deleted?: boolean;
}

export interface SyncState {
    since: number;
    files: Record<string, SyncedFile>;
    deviceId: string;
}

export interface CloudflareSyncData {
    connection: ConnectionSettings | null;
    options: PluginOptions;
    syncState: SyncState;
}

export type SyncPhase = "unconfigured" | "connecting" | "syncing" | "synced" | "paused" | "offline" | "error";

export interface SyncStatusSnapshot {
    phase: SyncPhase;
    message: string;
    lastSyncAt: number;
    error?: string;
}

export interface StoredFilePayload {
    path: string;
    hash: string;
    mtime: number;
    size: number;
    deleted: boolean;
    content?: string;
    deviceId: string;
}
