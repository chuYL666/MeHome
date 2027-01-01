// 海尔热水器卡片预览：在线开机 / 在线燃气 / 离线三种状态，核对开关与温度显示。
import '../mobile/style.css';
import { renderHeaterCard } from '../src/haier-heater';

const devices = [
  {
    id: 'h1', name: '主卧电热水器', productName: '储水式电热水器 60L', online: true,
    attributes: [
      { name: 'onOffStatus', desc: '开关', value: 'true', writable: true, kind: 'select' },
      { name: 'currentTemperature', desc: '当前温度', value: '42', writable: false, kind: 'sensor' },
      { name: 'targetTemperature', desc: '目标温度', value: '55', writable: false, kind: 'sensor' },
      { name: 'scourTargetTemp', desc: '洗浴温度', value: '50', writable: true, kind: 'number' },
      { name: 'heatingMode', desc: '加热模式', value: '1', writable: true, kind: 'select' },
    ],
  },
  {
    id: 'h2', name: '厨房燃气热水器', productName: '燃气热水器 16L', online: true,
    attributes: [
      { name: 'onOffStatus', desc: '电源', value: true, writable: true, kind: 'switch' },
      { name: 'outWaterTemp', desc: '出水温度', value: '42.5℃', writable: false, kind: 'sensor' },
    ],
  },
  {
    id: 'h3', name: '阳台小厨宝', productName: '储水式小厨宝 6.6L', online: false,
    attributes: [
      { name: 'onOffStatus', desc: '开关', value: false, writable: true, kind: 'switch' },
      { name: 'currentTemperature', desc: '当前温度', value: '35', writable: false, kind: 'sensor' },
    ],
  },
];

const host = document.getElementById('heater-devices')!;
for (const device of devices) {
  host.append(renderHeaterCard(device, {
    connected: true,
    busy: false,
    onToggle: () => {},
  }));
}
