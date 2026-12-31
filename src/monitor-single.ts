import './style.css';
import './theme.css';
import './ui/quiet-feedback.css';
import {isTauri} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import {getCurrentWindow} from '@tauri-apps/api/window';
import {api} from './api';
import {normalizeError} from './logic';
import {setupDesktopFrame} from './ui/desktop-frame';
import {nativeFullscreen,setNativeFullscreen} from './desktop-fullscreen';
import {MonitorWall} from './ui/monitor-wall';
import type {MonitorCatalog} from './monitor-catalog';
import type {MonitorTransport} from './monitor';

/** 单摄像头独立窗口：看板「监控」清单里双击某台摄像头时弹出，只显示这一台的实时画面。 */
setupDesktopFrame();
const frameTitle=document.querySelector<HTMLElement>('.desktop-title-drag>span');
if(frameTitle)frameTitle.textContent='MeHome监控';
window.addEventListener('monitor-exit',()=>exit());

/** 花名册 15 秒对一次：摄像头掉线/恢复能在十几秒内反应。 */
const REFRESH_MS=15000;
const host=document.getElementById('app')!;
const notice=document.createElement('p');
notice.className='monitor-window-notice';
notice.setAttribute('role','status');
notice.hidden=true;
notice.style.cssText='position:fixed;inset:auto 0 0 0;z-index:20;margin:0;padding:10px 14px;background:#1b1d1f;color:#d6dadd;font-size:13px;line-height:18px;text-align:center';
host.append(notice);

let target='';

/** 会话走窗口自己那套命令：每台摄像头一个独立注册表，不打断监控墙和桌面卡片。
 *  一律用调用方给的 context（开这条会话时的 homeId/generation），不再读窗口里的可变全局值：
 *  家庭切换或代次刷新之后，旧会话仍能被它自己的工作代次停掉，不会等超时。 */
const transport:MonitorTransport={
 create:(c,dids)=>api.monitorSingleCreate(c.homeId,c.generation,dids),
 read:(c,id)=>api.monitorSingleRead(c.homeId,c.generation,id),
 retry:(c,id,did)=>api.monitorSingleRetry(c.homeId,c.generation,id,did),
 stop:(c,id)=>api.monitorSingleStop(c.homeId,c.generation,id),
 command:(c,id,did,revision,operation)=>api.monitorSingleCommand({homeId:c.homeId,generation:c.generation,viewerId:id,did,revision},operation),
 screenshot:(c,id,did,revision,png)=>api.monitorSingleScreenshot({homeId:c.homeId,generation:c.generation,viewerId:id,did,revision},png),
};

const wall=new MonitorWall(exit,error=>report(normalizeError(error).message),transport);
host.append(wall.root);
// 独立窗口只有一路画面：右键的分屏菜单没有意义，直接吞掉。
wall.root.addEventListener('contextmenu',event=>{event.preventDefault();event.stopImmediatePropagation();},true);

let flight:Promise<void>|undefined;
let flightTarget='';
function load():Promise<void>{
 if(flight)return flight;
 if(document.hidden)return Promise.resolve();
 flightTarget=target;
 flight=(async()=>{
  try{
   const session=await api.session();
   if(!session.loggedIn){report('请先在主窗口登录小米账号。');return;}
   if(!target){
    target=(await api.monitorSingleTarget())??'';
    if(!target){report('没有指定要显示的摄像头，请回到看板重新双击打开。');return;}
   }
   const catalog=await api.monitorCatalog();
   const household=catalog.homes.find(entry=>!entry.error&&entry.devices.some(device=>device.did===target));
   if(!household){report('这台摄像头已不在账号里，请回到看板重新双击打开。');return;}
   notice.hidden=true;
   const name=household.devices.find(device=>device.did===target)?.name;
   if(frameTitle&&name)frameTitle.textContent=`MeHome监控 · ${name}`;
   // 花名册到手时窗口可能已经最小化：这时再排一次版就会把视频流重新拉到后台跑。
   if(document.hidden)return;
   // 九宫格的勾选（excluded）不影响独立窗口：把排除名单清掉再交给监控墙。
   const everything:MonitorCatalog={...catalog,homes:catalog.homes.map(entry=>({...entry,excludedDeviceIds:[]}))};
   // 先定好只看这一台，再喂花名册：第一次排版就不会为其它摄像头建会话。
   wall.isolate(target);
   wall.updateAll(everything);
  }catch(error){report(normalizeError(error).message);}
 })().finally(()=>{
  flight=undefined;
  // 这一轮在途时用户又双击了另一台：去重不能把新目标吞掉，立刻按新目标补跑一次。
  if(target!==flightTarget&&!document.hidden)void load();
 });
 return flight;
}

function exit():void{if(isTauri())void getCurrentWindow().close();}
function report(message:string):void{notice.textContent=message;notice.hidden=false;notice.style.background='#3d2627';}

async function toggleFullscreen():Promise<void>{
 try{if(nativeFullscreen()||document.fullscreenElement)await setNativeFullscreen(false);else await setNativeFullscreen(true);}
 catch(error){report(normalizeError(error).message);}
}
window.addEventListener('keydown',event=>{
 if(event.key==='F11'||event.key==='Enter'&&event.altKey){event.preventDefault();void toggleFullscreen();}
});
// 窗口最小化时放掉视频会话，重新显示时再连回来。
document.addEventListener('visibilitychange',()=>{if(document.hidden)wall.close();else void load();});
window.addEventListener('pagehide',()=>wall.close());
void listen<string>('monitor-single-target',event=>{
 const did=event.payload;
 if(typeof did==='string'&&did&&did!==target){target=did;void load();}
}).catch(()=>{});
setInterval(()=>void load(),REFRESH_MS);
void load();
