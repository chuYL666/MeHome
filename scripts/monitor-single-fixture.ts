// 离线夹具：只验证看板「监控」清单的双击行为，不发任何设备指令。
import '../src/style.css';
import '../src/theme.css';
import '../src/ui/app-font.css';
import {deviceSheet} from '../src/dashboard';
import type {Device} from '../src/types';

const checks:{name:string;passed:boolean}[]=[];
const check=(name:string,value:unknown)=>{checks.push({name,passed:!!value});};
const opened:string[]=[];

const device=(did:string,name:string,room:string):Device=>({did,name,model:'chuangmi.camera.mock',online:true,roomId:'room',roomName:room});

function openSheet():void{
  deviceSheet('监控',[
    device('chuangmi.camera.039a01','老家二楼','二楼客厅'),
    device('chuangmi.camera.ip029a','出租屋','出租屋客厅'),
    device('isa.camera.hlmax','鸡圈菜地双摄','老屋'),
  ],{
    onOpenDouble:did=>{opened.push(did);},
    onAlertSwitch:()=>{},
    alertSwitches:{},
    onAlertDuration:()=>{},
  });
}
openSheet();
(window as unknown as {openMonitorSheet:()=>void}).openMonitorSheet=openSheet;

const rows=()=>[...document.querySelectorAll<HTMLElement>('.dashboard-sheet-row')];
const mains=()=>rows().map(row=>row.querySelector<HTMLElement>('.dashboard-sheet-main')!);

(window as unknown as {runMonitorSingleChecks:()=>unknown}).runMonitorSingleChecks=()=>{
  const list=mains();
  check('清单头部给出双击提示',document.querySelector('.dashboard-sheet-hint')?.textContent?.includes('双击'));
  check('每行都有可点区域',list.length===3&&list.every(main=>!!main));
  check('行标题说明是双击打开',list.every(main=>(main.title??'').includes('双击')));
  const before=opened.length;
  for(const main of list)main.dispatchEvent(new MouseEvent('click',{bubbles:true}));
  check('单击不做任何事',opened.length===before);
  list[1].dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));
  check('双击弹出这台摄像头的独立窗口',opened.length===before+1&&opened.at(-1)==='chuangmi.camera.ip029a');
  check('双击后清单关闭',!document.querySelector('.dashboard-sheet'));
  return {complete:checks.every(item=>item.passed),checks};
};
