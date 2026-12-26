import {invoke} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';

/** 第三方智能 · 科沃斯 ECOVACS 云账号设备（Rust `ecovacs.rs` 返回的结构）。 */
export interface EcovacsDevice {
  id: string; name: string; deviceName: string; class: string; resource: string;
  online: boolean; battery?: number | null; state: string; stateLabel: string;
  paused: boolean; charging: boolean; error?: string | null;
}
export interface EcovacsSnapshot {
  loggedIn: boolean; account?: string | null; connected: boolean; error?: string | null;
  devices: EcovacsDevice[];
}
export type EcovacsAction = 'start' | 'resume' | 'pause' | 'stop' | 'dock';

export const emptyEcovacsSnapshot = (): EcovacsSnapshot => ({
  loggedIn: false, account: null, connected: false, error: null, devices: [],
});

function normalize(value: unknown): EcovacsSnapshot {
  if (!value || typeof value !== 'object') return emptyEcovacsSnapshot();
  const raw = value as Partial<EcovacsSnapshot>;
  return {
    loggedIn: !!raw.loggedIn, account: raw.account ?? null, connected: !!raw.connected,
    error: raw.error ?? null, devices: Array.isArray(raw.devices) ? raw.devices : [],
  };
}

export async function ecovacsSnapshot(): Promise<EcovacsSnapshot> {
  try { return normalize(await invoke('ecovacs_snapshot')); } catch { return emptyEcovacsSnapshot(); }
}
export async function ecovacsLogin(account: string, password: string, country?: string): Promise<EcovacsSnapshot> {
  return normalize(await invoke('ecovacs_login', {account, password, country: country || null}));
}
export async function ecovacsLogout(): Promise<EcovacsSnapshot> {
  return normalize(await invoke('ecovacs_logout'));
}
export async function ecovacsRefresh(): Promise<EcovacsSnapshot> {
  return normalize(await invoke('ecovacs_refresh'));
}
export async function ecovacsControl(id: string, action: EcovacsAction): Promise<EcovacsSnapshot> {
  return normalize(await invoke('ecovacs_control', {id, action}));
}
export async function listenEcovacsChanged(changed: () => void): Promise<() => void> {
  return listen('ecovacs-changed', () => changed());
}
