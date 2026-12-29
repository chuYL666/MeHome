import {invoke} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import type {Device} from './types';

/** 第三方智能 · 移动和家亲 / 移动爱家云账号（Rust `hejiaqin.rs` 返回的结构）。 */
export interface HejiaqinDevice {
  id: string; name: string; categoryLabel: string; model: string;
  online: boolean; firmware: string; ptz: boolean;
}
export interface HejiaqinSnapshot {
  loggedIn: boolean; account?: string | null; connected: boolean; loading: boolean;
  error?: string | null; devices: HejiaqinDevice[]; smsSent: boolean;
}
export interface HejiaqinMediaUrl { url: string; expiresIn?: number | null; }

export const emptyHejiaqinSnapshot = (): HejiaqinSnapshot => ({
  loggedIn: false, account: null, connected: false, loading: false, error: null, devices: [], smsSent: false,
});

function normalize(value: unknown): HejiaqinSnapshot {
  if (!value || typeof value !== 'object') return emptyHejiaqinSnapshot();
  const raw = value as Partial<HejiaqinSnapshot>;
  return {
    loggedIn: !!raw.loggedIn, account: raw.account ?? null, connected: !!raw.connected,
    loading: !!raw.loading, error: raw.error ?? null,
    devices: Array.isArray(raw.devices) ? raw.devices.map(device => ({
      id: String(device?.id ?? ''), name: String(device?.name ?? ''), categoryLabel: String(device?.categoryLabel ?? '和家亲摄像头'),
      model: String(device?.model ?? ''), online: !!device?.online, firmware: String(device?.firmware ?? ''), ptz: !!device?.ptz,
    })) : [],
    smsSent: !!raw.smsSent,
  };
}

export async function hejiaqinSnapshot(): Promise<HejiaqinSnapshot> {
  try { return normalize(await invoke('hejiaqin_snapshot')); } catch { return emptyHejiaqinSnapshot(); }
}
export async function hejiaqinRefresh(): Promise<HejiaqinSnapshot> {
  return normalize(await invoke('hejiaqin_refresh'));
}
export async function hejiaqinSendCode(phone: string): Promise<HejiaqinSnapshot> {
  return normalize(await invoke('hejiaqin_send_code', {phone}));
}
export async function hejiaqinLogin(phone: string, code: string): Promise<HejiaqinSnapshot> {
  return normalize(await invoke('hejiaqin_login', {phone, code}));
}
export async function hejiaqinPasswordLogin(phone: string, password: string): Promise<HejiaqinSnapshot> {
  return normalize(await invoke('hejiaqin_password_login', {phone, password}));
}
export async function hejiaqinLogout(): Promise<HejiaqinSnapshot> {
  return normalize(await invoke('hejiaqin_logout'));
}
export async function hejiaqinMediaUrl(deviceId: string): Promise<HejiaqinMediaUrl> {
  const result = await invoke<HejiaqinMediaUrl>('hejiaqin_media_url', {deviceId});
  return {url: String(result?.url ?? ''), expiresIn: result?.expiresIn ?? null};
}
export async function listenHejiaqinChanged(changed: () => void): Promise<() => void> {
  return listen('hejiaqin-changed', () => changed());
}
/** 诊断日志全文，供界面上「复制诊断日志」直接复制回传。 */
export async function hejiaqinProbeLog(): Promise<string> {
  try { return String(await invoke('hejiaqin_probe_log') ?? ''); } catch { return ''; }
}

/** 和家亲摄像头在九宫格/看板中使用的虚拟家庭与设备标识（与后端 `hejiaqin.rs` 一致）。 */
export const HEJIAQIN_HOME_ID = 'hejiaqin-home';
export const HEJIAQIN_DID_PREFIX = 'hejiaqin:';
export const HEJIAQIN_WALL_MODEL = '和家亲';
export const hejiaqinWallDid = (id: string): string => `${HEJIAQIN_DID_PREFIX}${id}`;
export const isHejiaqinWallDid = (did: string): boolean => did.startsWith(HEJIAQIN_DID_PREFIX);
export const hejiaqinWallCode = (did: string): string => isHejiaqinWallDid(did) ? did.slice(HEJIAQIN_DID_PREFIX.length) : '';
/** 把已登录的和家亲摄像头映射成监控链路认识的摄像头设备（后端有同名虚拟花名册）。 */
export function hejiaqinWallDevices(snapshot: HejiaqinSnapshot | undefined): Device[] {
  if (!snapshot?.loggedIn) return [];
  return snapshot.devices.map(device => ({
    did: hejiaqinWallDid(device.id), name: device.name || '和家亲摄像头', model: HEJIAQIN_WALL_MODEL,
    online: device.online, roomId: 'hejiaqin', roomName: '和家亲', icon: null, customIcon: null, productIcon: null,
    specType: 'urn:miot-spec-v2:device:camera:0000A01C:hejiaqin:1',
  }));
}
