//! 诊断文本的统一脱敏。
//!
//! 第三方通道的诊断信息（以及摄像头诊断日志）会被用户「复制诊断」外发到聊天、邮件里，
//! 里面常常带着手机号、`token=`、`jwtoken`、`accessToken`、密码等字段。
//! 以前只有云端助手的结果走过 `redact_known()`，诊断文本没有统一处理，
//! 手机号与令牌可能随复制一起外发（审查报告：诊断日志脱敏不一致）。
//!
//! 这里提供一套不依赖额外 crate 的纯文本脱敏，前后端用同一套规则：
//! 手机号打码、键值对里的令牌/密码打码、超长随机串打码。

/// 出现这些键名时，紧跟其后的值一律打码。
const SECRET_KEYS: &[&str] = &[
    "token",
    "jwtoken",
    "jwt_token",
    "accesstoken",
    "access_token",
    "refresh_token",
    "password",
    "passwd",
    "secret",
    "authorization",
    "cookie",
    "sessionid",
    "session_id",
    "signature",
    "sig",
    "key_code",
    "public_key",
    "private_key",
    "sn",
];

fn is_value_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'/' | b'+' | b'=' | b':')
}

fn push_char(input: &str, index: &mut usize, out: &mut String) {
    if let Some(ch) = input[*index..].chars().next() {
        out.push(ch);
        *index += ch.len_utf8();
    } else {
        *index += 1;
    }
}

fn is_run_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'/' | b'+' | b'=')
}

/// 11 位手机号：保留前三后四。
fn mask_phones(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte.is_ascii_digit() {
            let start = index;
            while index < bytes.len() && bytes[index].is_ascii_digit() {
                index += 1;
            }
            let run = &input[start..index];
            if run.len() == 11 && run.as_bytes()[0] == b'1' && (b'3'..=b'9').contains(&run.as_bytes()[1]) {
                out.push_str(&run[..3]);
                out.push_str("****");
                out.push_str(&run[7..]);
            } else {
                out.push_str(run);
            }
            continue;
        }
        push_char(input, &mut index, &mut out);
    }
    out
}

/// `token=xxx`、`"accessToken": "xxx"` 这类键值对：键保留，值打码。
fn mask_pairs(input: &str) -> String {
    let bytes = input.as_bytes();
    let lower = input.to_ascii_lowercase();
    let lower = lower.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut index = 0;
    'outer: while index < bytes.len() {
        for key in SECRET_KEYS {
            if !lower[index..].starts_with(key.as_bytes()) {
                continue;
            }
            // 键名前面必须是边界，避免把 `mytoken` 里的 token 也当键名。
            if index > 0 && (bytes[index - 1].is_ascii_alphanumeric() || bytes[index - 1] == b'_') {
                continue;
            }
            let mut cursor = index + key.len();
            // 跳过键名后的分隔符：空白、引号、冒号、等号。
            let mut separators = 0;
            while cursor < bytes.len() && matches!(bytes[cursor], b' ' | b'"' | b'\'' | b':' | b'=' | b'\t') {
                cursor += 1;
                separators += 1;
                if separators > 8 {
                    break;
                }
            }
            if cursor >= bytes.len() || separators == 0 || !is_value_byte(bytes[cursor]) {
                continue;
            }
            let value_start = cursor;
            while cursor < bytes.len() && is_value_byte(bytes[cursor]) {
                cursor += 1;
            }
            if cursor - value_start < 4 {
                continue;
            }
            out.push_str(&input[index..value_start]);
            out.push_str("***");
            index = cursor;
            continue 'outer;
        }
        push_char(input, &mut index, &mut out);
    }
    out
}

/// 24 位以上、字母数字混合的长串（各种云平台的令牌形态）。
fn mask_long_runs(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut index = 0;
    while index < bytes.len() {
        if !is_run_byte(bytes[index]) {
            push_char(input, &mut index, &mut out);
            continue;
        }
        let start = index;
        while index < bytes.len() && is_run_byte(bytes[index]) {
            index += 1;
        }
        let run = &input[start..index];
        let has_digit = run.bytes().any(|b| b.is_ascii_digit());
        let has_alpha = run.bytes().any(|b| b.is_ascii_alphabetic());
        if run.len() >= 24 && has_digit && has_alpha {
            out.push_str("***");
        } else {
            out.push_str(run);
        }
    }
    out
}

/// 对外唯一入口：把一段诊断文本里的手机号、令牌、密码打码。
pub fn scrub(input: &str) -> String {
    mask_long_runs(&mask_pairs(&mask_phones(input)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phone_numbers_are_masked() {
        assert_eq!(scrub("手机号 13812345678 登录失败"), "手机号 138****5678 登录失败");
        // 不是手机号的数字串保持原样。
        assert_eq!(scrub("错误码 10086，时间 1700000000"), "错误码 10086，时间 1700000000");
    }

    #[test]
    fn token_pairs_are_masked() {
        let text = scrub("POST /v3/devices token=abc123def456&did=1");
        assert!(text.contains("token=***"));
        assert!(!text.contains("abc123def456"));
        assert!(text.contains("did=1"));

        let json = scrub(r#"{"accessToken":"Zx81hQAAbbCCddEE","jwtoken": "eyJhbGciOi.xx"}"#);
        assert!(!json.contains("Zx81hQAAbbCCddEE"));
        assert!(json.contains("accessToken"));
    }

    #[test]
    fn long_runs_are_masked_and_plain_text_kept() {
        let text = scrub("sn 9F8E7D6C5B4A39281706F5E4D3C2B1A0 ok");
        assert!(!text.contains("9F8E7D6C5B4A39281706F5E4D3C2B1A0"));
        assert!(text.contains("ok"));
        assert_eq!(scrub("设备客厅摄像头离线"), "设备客厅摄像头离线");
    }
}
