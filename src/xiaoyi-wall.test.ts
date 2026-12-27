import {describe,expect,it} from 'vitest';
import {emptyXiaoyiSnapshot,xiaoyiWallCode,xiaoyiWallDevices,isXiaoyiWallDid} from './xiaoyi';
import {scopeMonitorCatalog,selectedMonitorMembers,type MonitorCatalog} from './monitor-catalog';
import {monitorEligible} from './monitor';

describe('小翼管家摄像头接入监控',()=>{
 it('已登录设备映射为米家监控可识别的摄像头',()=>{
  const snapshot={...emptyXiaoyiSnapshot(),loggedIn:true,devices:[{id:'cam-1',name:'客厅摄像头',categoryLabel:'摄像头',model:'小翼',online:true,firmware:'1.0',ptz:true,legacy:false,cloudActive:true}]};
  const devices=xiaoyiWallDevices(snapshot);
  expect(devices).toHaveLength(1);
  expect(devices[0]).toMatchObject({did:'xiaoyi:cam-1',name:'客厅摄像头',model:'小翼管家',roomName:'天翼看家',online:true});
  expect(monitorEligible(devices[0])).toBe(true);
  expect(isXiaoyiWallDid(devices[0].did)).toBe(true);
  expect(xiaoyiWallCode(devices[0].did)).toBe('cam-1');
 });
 it('单家庭模式下保留小翼管家虚拟家庭',()=>{
  const xiaomiHome={id:'home-1',name:'我家',ownerId:'u',rooms:[],shared:false};
  const camera={did:'mi-1',name:'门口',model:'isa.camera',online:true,roomId:'r',roomName:'客厅'};
  const view:MonitorCatalog={scope:'s',generation:1,allHomes:false,incomplete:false,homes:[
   {home:xiaomiHome,devices:[camera],excludedDeviceIds:[]},
   {home:{id:'xiaoyi-home',name:'小翼管家',ownerId:'xiaoyi',rooms:[],shared:false},devices:[{...camera,did:'xiaoyi:cam-1',name:'客厅摄像头',model:'小翼管家'}],excludedDeviceIds:[]},
  ]};
  const scoped=scopeMonitorCatalog(view,'home-1');
  expect(scoped.homes.map(h=>h.home.id)).toEqual(['home-1','xiaoyi-home']);
  expect(selectedMonitorMembers(scoped).map(m=>m.device.did)).toEqual(['mi-1','xiaoyi:cam-1']);
 });
});
