import { describe, it, expect } from 'vitest';
import {
  haierSwitchOn, haierPowerAttribute, haierTempNumber, haierCurrentTemperature, haierHeaters,
} from './haier-heater';

describe('海尔热水器 · 开关识别', () => {
  it('识别 onOffStatus，即使被当成 select/other 也不丢开关', () => {
    const device = {
      id: 'h1', name: '主卧电热水器',
      attributes: [
        { name: 'onOffStatus', desc: '开关', value: 'true', writable: true, kind: 'select' },
        { name: 'heatingMode', desc: '加热模式', value: '1', writable: true, kind: 'select' },
      ],
    };
    expect(haierPowerAttribute(device)?.name).toBe('onOffStatus');
  });

  it('电源开关状态兼容 0/1/开/关/true/false', () => {
    expect(haierSwitchOn(true)).toBe(true);
    expect(haierSwitchOn(1)).toBe(true);
    expect(haierSwitchOn('true')).toBe(true);
    expect(haierSwitchOn('开')).toBe(true);
    expect(haierSwitchOn(false)).toBe(false);
    expect(haierSwitchOn(0)).toBe(false);
    expect(haierSwitchOn('false')).toBe(false);
  });
});

describe('海尔热水器 · 温度识别', () => {
  it('电热水器取 currentTemperature，不把只读目标温度当当前温度', () => {
    const attrs = [
      { name: 'currentTemperature', desc: '当前温度', value: '42', writable: false, kind: 'sensor' },
      { name: 'targetTemperature', desc: '目标温度', value: '55', writable: false, kind: 'sensor' },
      { name: 'scourTargetTemp', desc: '洗浴温度', value: '50', writable: true, kind: 'number' },
    ];
    const temp = haierCurrentTemperature(attrs);
    expect(temp?.name).toBe('currentTemperature');
    expect(haierTempNumber(temp?.value)).toBe(42);
  });

  it('燃气热水器取出水温度 outWaterTemp，兼容带单位/文字数值', () => {
    const attrs = [
      { name: 'outWaterTemp', desc: '出水温度', value: '42.5℃', writable: false, kind: 'sensor' },
    ];
    const temp = haierCurrentTemperature(attrs);
    expect(temp?.name).toBe('outWaterTemp');
    expect(haierTempNumber(temp?.value)).toBe(42.5);
  });

  it('只读 number 类型的温度也能兜底识别', () => {
    const attrs = [
      { name: 'currentTemperature', desc: '当前温度', value: '38', writable: false, kind: 'number' },
    ];
    expect(haierCurrentTemperature(attrs)?.name).toBe('currentTemperature');
  });

  it('温度数值兼容小数与单位字符串', () => {
    expect(haierTempNumber('42℃')).toBe(42);
    expect(haierTempNumber('出水 42.5℃')).toBe(42.5);
    expect(haierTempNumber(36.0)).toBe(36);
    expect(haierTempNumber('--')).toBeNaN();
  });
});

describe('海尔热水器 · 设备挑选', () => {
  it('按名字匹配热水器；名字缺失时按当前温度兜底', () => {
    const snapshot = {
      devices: [
        { id: 'c1', name: '客厅空调', attributes: [{ name: 'indoorTemperature', desc: '室内温度', value: '26', writable: false, kind: 'sensor' }] },
        { id: 'h1', name: '热水器', attributes: [{ name: 'currentTemperature', desc: '当前温度', value: '40', writable: false, kind: 'sensor' }] },
      ],
    };
    const picked = haierHeaters(snapshot);
    expect(picked.map(d => d.id)).toEqual(['h1']);
  });
});
