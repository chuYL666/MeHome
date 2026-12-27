import {invoke} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import type {Device} from './types';

/** 第三方智能 · 小翼管家 / 天翼看家云账号设备（Rust `xiaoyi.rs` 返回的结构）。 */
export interface XiaoyiDevice {
  id: string; name: string; categoryLabel: string; model: string;
  online: boolean; firmware: string; ptz: boolean; legacy: boolean; cloudActive: boolean;
}
export interface XiaoyiSnapshot {
  loggedIn: boolean; account?: string | null; connected: boolean; loading: boolean;
  error?: string | null; devices: XiaoyiDevice[];
  qrImage?: string | null; qrExpired: boolean; smsSent: boolean;
}
export interface XiaoyiQrPoll { status: string; error?: string | null; snapshot: XiaoyiSnapshot; }
export interface XiaoyiMediaUrl { url: string; quality: string; }

export const emptyXiaoyiSnapshot = (): XiaoyiSnapshot => ({
  loggedIn: false, account: null, connected: false, loading: false, error: null,
  devices: [], qrImage: null, qrExpired: false, smsSent: false,
});

function normalize(value: unknown): XiaoyiSnapshot {
  if (!value || typeof value !== 'object') return emptyXiaoyiSnapshot();
  const raw = value as Partial<XiaoyiSnapshot>;
  return {
    loggedIn: !!raw.loggedIn, account: raw.account ?? null, connected: !!raw.connected,
    loading: !!raw.loading, error: raw.error ?? null,
    devices: Array.isArray(raw.devices) ? raw.devices : [],
    qrImage: raw.qrImage ?? null, qrExpired: !!raw.qrExpired, smsSent: !!raw.smsSent,
  };
}

function normalizePoll(value: unknown): XiaoyiQrPoll {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<XiaoyiQrPoll>;
  return {
    status: typeof raw.status === 'string' ? raw.status : 'waiting',
    error: raw.error ?? null,
    snapshot: normalize(raw.snapshot),
  };
}

export async function xiaoyiSnapshot(): Promise<XiaoyiSnapshot> {
  try { return normalize(await invoke('xiaoyi_snapshot')); } catch { return emptyXiaoyiSnapshot(); }
}
export async function xiaoyiRefresh(): Promise<XiaoyiSnapshot> {
  return normalize(await invoke('xiaoyi_refresh'));
}
export async function xiaoyiSendCode(mobile: string): Promise<XiaoyiSnapshot> {
  return normalize(await invoke('xiaoyi_send_code', {mobile}));
}
export async function xiaoyiLogin(mobile: string, code: string): Promise<XiaoyiSnapshot> {
  return normalize(await invoke('xiaoyi_login', {mobile, code}));
}
export async function xiaoyiQrStart(): Promise<XiaoyiSnapshot> {
  return normalize(await invoke('xiaoyi_qr_start'));
}
export async function xiaoyiQrPoll(): Promise<XiaoyiQrPoll> {
  return normalizePoll(await invoke('xiaoyi_qr_poll'));
}
export async function xiaoyiLogout(): Promise<XiaoyiSnapshot> {
  return normalize(await invoke('xiaoyi_logout'));
}
export async function xiaoyiMediaUrl(deviceId: string, quality?: string): Promise<XiaoyiMediaUrl> {
  const result = await invoke<XiaoyiMediaUrl>('xiaoyi_media_url', {deviceId, quality: quality ?? null});
  return {url: String(result?.url ?? ''), quality: String(result?.quality ?? quality ?? '1')};
}
export async function listenXiaoyiChanged(changed: () => void): Promise<() => void> {
  return listen('xiaoyi-changed', () => changed());
}


/** 小翼管家摄像头在九宫格/看板中使用的虚拟家庭与设备标识。 */
export const XIAOYI_HOME_ID='xiaoyi-home';
export const XIAOYI_DID_PREFIX='xiaoyi:';
export const XIAOYI_WALL_MODEL='小翼管家';
export const xiaoyiWallDid=(id:string):string=>`${XIAOYI_DID_PREFIX}${id}`;
export const isXiaoyiWallDid=(did:string):boolean=>did.startsWith(XIAOYI_DID_PREFIX);
export const xiaoyiWallCode=(did:string):string=>isXiaoyiWallDid(did)?did.slice(XIAOYI_DID_PREFIX.length):'';
/** 把已登录的小翼管家摄像头映射成米家监控链路认识的摄像头设备（后端有同名虚拟花名册）。 */
export function xiaoyiWallDevices(snapshot:XiaoyiSnapshot|undefined):Device[]{
 if(!snapshot?.loggedIn)return [];
 return snapshot.devices.map(device=>({
  did:xiaoyiWallDid(device.id),name:device.name||'小翼管家摄像头',model:XIAOYI_WALL_MODEL,
  online:device.online,roomId:'xiaoyi',roomName:'天翼看家',icon:null,customIcon:null,productIcon:null,
  specType:'urn:miot-spec-v2:device:camera:0000A01C:xiaoyi:1',
 }));
}
