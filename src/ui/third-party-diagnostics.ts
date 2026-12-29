/** 第三方通道的统一诊断：把当前状态快照和接口日志拼成一段纯文本，一键复制回传。 */
import {invoke} from '@tauri-apps/api/core';
import {element} from './dom';

export type ThirdPartyChannel =
  'haier' | 'midea' | 'lan-camera' | 'daikin' | 'gree' | 'tcl-ac' | 'narwal' | 'panasonic-tv' | 'ecovacs' | 'xiaoyi' | 'hejiaqin' | 'ezviz';

const CHANNEL_LABELS: Record<ThirdPartyChannel, string> = {
  haier: '海尔智家',
  midea: '美的美居',
  'lan-camera': '局域网摄像头',
  daikin: '大金空调',
  gree: '格力空调',
  'tcl-ac': 'TCL 空调',
  narwal: '云鲸机器人',
  'panasonic-tv': '松下电视',
  ecovacs: '科沃斯',
  xiaoyi: '小翼管家',
  hejiaqin: '和家亲 / 移动爱家',
  ezviz: '萤石云',
};

const SENSITIVE_KEY = /pass(word)?|token|session|secret|passid|cookie|authorization/i;

/** 把快照转成单行 JSON，顺手把密码、令牌这类字段的值藏起来。 */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, (key, item) => (SENSITIVE_KEY.test(key) ? '<hidden>' : item)) ?? '';
  } catch {
    return '';
  }
}

/** 生成某个第三方通道的诊断文本：状态 + 接口日志最近若干行。 */
export async function thirdPartyDiagnosticsText(channel: ThirdPartyChannel, payload: unknown): Promise<string> {
  const stamp = new Date().toLocaleString('zh-CN');
  let log = '';
  try {
    log = String((await invoke('third_party_probe_log', {provider: channel})) ?? '');
  } catch {
    log = '';
  }
  const tail = log.trimEnd().split('\n').filter(Boolean).slice(-40).join('\n');
  return [
    `【${CHANNEL_LABELS[channel]}】诊断 · ${stamp}`,
    `状态：${safeJson(payload)}`,
    tail ? `接口日志（最近 40 行）：\n${tail}` : '接口日志：暂无记录，先点一次「刷新」再复制。',
  ].join('\n');
}

/** 复制文本到剪贴板，navigator.clipboard 不可用时退回选中复制。 */
export async function copyPlainText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    area.remove();
    return copied;
  }
}

/** 各第三方分区共用的「复制诊断」按钮。 */
export function thirdPartyDiagnosticsButton(channel: ThirdPartyChannel, payload: () => unknown): HTMLElement {
  const button = element('button', 'third-party-probe-copy', '复制诊断');
  button.type = 'button';
  const reset = () => {
    button.textContent = '复制诊断';
  };
  button.addEventListener('click', () => {
    void (async () => {
      const text = await thirdPartyDiagnosticsText(channel, payload());
      const copied = await copyPlainText(text);
      button.textContent = copied ? '已复制，直接粘给助手' : '复制失败，请重试';
      window.setTimeout(reset, 2800);
    })();
  });
  return button;
}
