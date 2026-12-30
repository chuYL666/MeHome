import {invoke} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import type {Device} from './types';

/** 第三方智能 · 联通看家（联通智家里的「看家」，视频云是 blurams 定制版，Rust `unicom.rs`）。 */
export interface UnicomDevice {
  id: string; name: string; online: boolean; channel: string; model: string; ptz: boolean;
}
export interface UnicomSnapshot {
  loggedIn: boolean; mobile?: string | null; loading: boolean; error?: string | null; devices: UnicomDevice[];
}

export const emptyUnicomSnapshot = (): UnicomSnapshot => ({
  loggedIn: false, mobile: null, loading: false, error: null, devices: [],
});

function normalize(value: unknown): UnicomSnapshot {
  if (!value || typeof value !== 'object') return emptyUnicomSnapshot();
  const raw = value as Partial<UnicomSnapshot>;
  return {
    loggedIn: !!raw.loggedIn, mobile: raw.mobile ?? null, loading: !!raw.loading, error: raw.error ?? null,
    devices: Array.isArray(raw.devices) ? raw.devices.map(device => ({
      id: String(device?.id ?? ''), name: String(device?.name ?? ''), online: !!device?.online,
      channel: String(device?.channel ?? ''), model: String(device?.model ?? '联通看家'), ptz: !!device?.ptz,
    })) : [],
  };
}

export async function unicomSnapshot(): Promise<UnicomSnapshot> {
  try { return normalize(await invoke('unicom_snapshot')); } catch { return emptyUnicomSnapshot(); }
}
export async function unicomLogin(tokenOnline: string): Promise<UnicomSnapshot> {
  return normalize(await invoke('unicom_login', {tokenOnline}));
}
export async function unicomLogout(): Promise<UnicomSnapshot> {
  return normalize(await invoke('unicom_logout'));
}
export async function unicomRefresh(): Promise<UnicomSnapshot> {
  return normalize(await invoke('unicom_refresh'));
}
export async function listenUnicomChanged(changed: () => void): Promise<() => void> {
  return listen('unicom-changed', () => changed());
}

/** 联通看家摄像头在九宫格/看板中使用的虚拟家庭与设备标识（与后端 `unicom.rs` 一致）。 */
export const UNICOM_HOME_ID = 'unicom-home';
export const UNICOM_DID_PREFIX = 'unicom:';
export const UNICOM_WALL_MODEL = '联通看家';
export const unicomWallDid = (id: string): string => `${UNICOM_DID_PREFIX}${id}`;
export const isUnicomWallDid = (did: string): boolean => did.startsWith(UNICOM_DID_PREFIX);
export const unicomWallCode = (did: string): string => isUnicomWallDid(did) ? did.slice(UNICOM_DID_PREFIX.length) : '';
export function unicomWallDevices(snapshot: UnicomSnapshot | undefined): Device[] {
  if (!snapshot?.loggedIn) return [];
  return snapshot.devices.map(device => ({
    did: unicomWallDid(device.id), name: device.name || '联通看家摄像头', model: UNICOM_WALL_MODEL,
    online: device.online, roomId: 'unicom', roomName: '联通看家', icon: null, customIcon: null, productIcon: null,
    specType: 'urn:miot-spec-v2:device:camera:0000A01C:unicom:1',
  }));
}
