/** 主窗口请求监控墙直接放大某台摄像头。两个窗口同源，用 localStorage 交接一次。 */
const KEY='mijia.monitor-focus.v1';
const MAX_AGE=30000;
export function requestMonitorCameraFocus(did:string):void{
 try{localStorage.setItem(KEY,JSON.stringify({did,at:Date.now()}));}catch{/* 存不下时仍打开监控墙 */}
}
export function takeMonitorCameraFocus():string|undefined{
 try{
  const raw=localStorage.getItem(KEY);
  if(!raw)return;
  localStorage.removeItem(KEY);
  const value=JSON.parse(raw) as {did?:unknown;at?:unknown};
  if(typeof value.did!=='string'||!value.did)return;
  if(typeof value.at==='number'&&Date.now()-value.at>MAX_AGE)return;
  return value.did;
 }catch{
  try{localStorage.removeItem(KEY);}catch{/* 忽略 */ }
  return;
 }
}
