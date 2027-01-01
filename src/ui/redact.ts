/** 诊断文本的统一脱敏（与 Rust 侧 `redact::scrub` 同一套规则）。
 *
 *  诊断文本会被用户「复制诊断」外发，里面常混着手机号、验证码、token、密码，
 *  所以在生成文本的最后一刻统一过一遍，别指望每个调用点各自记得处理。 */

const SECRET_KEYS =
  'token|jwtoken|jwt_token|accesstoken|access_token|refresh_token|password|passwd|secret|authorization|cookie|sessionid|session_id|signature|sig|key_code|public_key|private_key|sn';

const PAIR = new RegExp(
  `(?<![A-Za-z0-9_])(${SECRET_KEYS})(["']?\\s*[:=]\\s*["']?)([A-Za-z0-9\\-_./+=:]{4,})`,
  'gi',
);

/** 手机号打码：13812345678 → 138****5678。 */
function maskPhones(text: string): string {
  return text.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, (value) => `${value.slice(0, 3)}****${value.slice(7)}`);
}

export function scrubDiagnostic(input: string): string {
  if (!input) return '';
  let text = maskPhones(input);
  // `token=xxx` / `"accessToken": "xxx"`：键保留，值打码。
  text = text.replace(PAIR, (_all, key: string, glue: string) => `${key}${glue}***`);
  // 6 位短信验证码。
  text = text.replace(/(?<!\d)\d{6}(?!\d)/g, '<code>');
  // 24 位以上、字母数字混合的长串（各家云平台的令牌/签名形态）。
  text = text.replace(/[A-Za-z0-9_\-+/=]{24,}/g, (run) => (/[A-Za-z]/.test(run) && /\d/.test(run) ? '<hidden>' : run));
  return text;
}
