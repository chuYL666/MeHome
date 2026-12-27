import {describe,expect,it} from 'vitest';
import {emptyHejiaqinSnapshot,hejiaqinWallCode,hejiaqinWallDevices,isHejiaqinWallDid,hejiaqinWallDid} from './hejiaqin';
import {scopeMonitorCatalog,selectedMonitorMembers,type MonitorCatalog} from './monitor-catalog';
import {monitorEligible} from './monitor';

describe('和家亲摄像头接入监控',()=>{
 it('已登录设备映射为米家监控可识别的摄像头',()=>{
  const snapshot={...emptyHejiaqinSnapshot(),loggedIn:true,connected:true,devices:[{id:'9114112000022748',name:'客厅和家亲',categoryLabel:'和家亲摄像头',model:'HJQ-CAM',online:true,firmware:'1.0',ptz:false}]};
  const devices=hejiaqinWallDevices(snapshot);
  expect(devices).toHaveLength(1);
  expect(devices[0]).toMatchObject({did:'hejiaqin:9114112000022748',name:'客厅和家亲',model:'和家亲',roomName:'和家亲',online:true});
  expect(monitorEligible(devices[0])).toBe(true);
  expect(isHejiaqinWallDid(devices[0].did)).toBe(true);
  expect(hejiaqinWallCode(devices[0].did)).toBe('9114112000022748');
  expect(hejiaqinWallDid('abc')).toBe('hejiaqin:abc');
 });
 it('未登录时不产生监控设备',()=>{
  expect(hejiaqinWallDevices(emptyHejiaqinSnapshot())).toEqual([]);
 });
 it('单家庭模式下保留和家亲虚拟家庭',()=>{
  const xiaomiHome={id:'home-1',name:'我家',ownerId:'u',rooms:[],shared:false};
  const camera={did:'mi-1',name:'门口',model:'isa.camera',online:true,roomId:'r',roomName:'客厅'};
  const view:MonitorCatalog={scope:'s',generation:1,allHomes:false,incomplete:false,homes:[
   {home:xiaomiHome,devices:[camera],excludedDeviceIds:[]},
   {home:{id:'hejiaqin-home',name:'和家亲',ownerId:'hejiaqin',rooms:[],shared:false},devices:[{...camera,did:'hejiaqin:cam-1',name:'和家亲客厅',model:'和家亲'}],excludedDeviceIds:[]},
  ]};
  const scoped=scopeMonitorCatalog(view,'home-1');
  expect(scoped.homes.map(h=>h.home.id)).toEqual(['home-1','hejiaqin-home']);
  expect(selectedMonitorMembers(scoped).map(m=>m.device.did)).toEqual(['mi-1','hejiaqin:cam-1']);
 });
});
