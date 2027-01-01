/** 第三方通道的统一诊断：把当前状态快照和接口日志拼成一段纯文本，一键复制回传。 */
import {invoke} from '@tauri-apps/api/core';
import {element} from './dom';
import {scrubDiagnostic} from './redact';

export type ThirdPartyChannel =
  'haier' | 'midea' | 'lan-camera' | 'ecovacs' | 'xiaoyi' | 'hejiaqin' | 'ezviz';

const CHANNEL_LABELS: Record<ThirdPartyChannel, string> = {
  haier: '海尔智家',
  midea: '美的美居',
  'lan-camera': '局域网摄像头',
  ecovacs: '科沃斯',
  xiaoyi: '小翼管家',
  hejiaqin: '和家亲 / 移动爱家',
  ezviz: '萤石云',
};

const SENSITIVE_KEY = /pass(word)?|token|session|secret|passid|cookie|authorization/i;

/** 状态快照里的敏感字段直接隐藏，其余文本统一走 `scrubDiagnostic`。 */
const scrub = scrubDiagnostic;

/** 把快照转成单行 JSON，顺手把密码、令牌这类字段的值藏起来。 */
function safeJson(value: unknown): string {
  try {
    return scrub(JSON.stringify(value, (key, item) => (SENSITIVE_KEY.test(key) ? '<hidden>' : item)) ?? '');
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
  let issues: string[] = [];
  try {
    issues = (await invoke<string[]>('secret_migration_report')) ?? [];
  } catch {
    issues = [];
  }
  const tail = scrub(log.trimEnd().split('\n').filter(Boolean).slice(-40).join('\n'));
  const rows = [
    `【${CHANNEL_LABELS[channel]}】诊断 · ${stamp}`,
    `状态：${safeJson(payload)}`,
    tail ? `接口日志（最近 40 行）：\n${tail}` : '接口日志：暂无记录，先点一次「刷新」再复制。',
  ];
  // 旧明文凭据没迁成功、或已有密文读不出来时，把问题一条条列出来，
  // 不再让它只躺在磁盘上没人知道。
  if (issues.length) rows.push(`凭据存储提示：\n${issues.map((line) => `- ${scrub(line)}`).join('\n')}`);
  return rows.join('\n');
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
