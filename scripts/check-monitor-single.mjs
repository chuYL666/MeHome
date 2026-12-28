import fs from 'node:fs/promises';
import path from 'node:path';
import {connect,pages,until} from './perf/cdp.mjs';

// 看板「监控」清单：单击不做任何事，双击才弹出这台摄像头自己的独立窗口。
// 用法：先起好 vite（127.0.0.1:1421）与带调试端口的浏览器（9444），再 node scripts/check-monitor-single.mjs [输出目录]
const out=process.argv[2]??'.cache/monitor-single';
await fs.mkdir(out,{recursive:true});
const client=await connect((await pages(9444))[0]);
try{
  await client.call('Page.enable');
  await client.call('Emulation.setDeviceMetricsOverride',{width:520,height:660,deviceScaleFactor:2,mobile:false});
  await client.call('Page.navigate',{url:'http://127.0.0.1:1421/scripts/monitor-single-fixture.html'});
  await until(client,'typeof runMonitorSingleChecks==="function"',600);
  const report=await client.evaluate('runMonitorSingleChecks()');
  await fs.writeFile(path.join(out,'report.json'),JSON.stringify(report,null,2));
  // 双击会把清单关掉：截图前重新打开清单，并分别截浅色与深色两套主题。
  for(const theme of ['light','dark']){
    await client.evaluate('openMonitorSheet()');
    await client.evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)};document.documentElement.dataset.appearance=${JSON.stringify(theme)};true`);
    await new Promise(resolve=>setTimeout(resolve,400));
    const shot=await client.call('Page.captureScreenshot',{format:'png'});
    await fs.writeFile(path.join(out,`sheet-${theme}.png`),Buffer.from(shot.data,'base64'));
  }
  console.log(JSON.stringify(report));
  if(!report.complete)process.exitCode=1;
}finally{client.close();}
