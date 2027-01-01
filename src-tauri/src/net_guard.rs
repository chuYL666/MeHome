//! 服务端下发地址的主机白名单。
//!
//! 和家亲、海尔这两条通道的后续请求都带着账号令牌（jwtoken / accessToken），
//! 而请求基地址是登录后由服务端下发的（和家亲的 `baseUrl`、海尔的 `agAddr`）。
//! 如果下发地址不受限，一次被篡改或被劫持的响应就能把令牌引到任意主机，
//! 甚至降到明文 http（审查报告：中等「和家亲/海尔服务端下发地址无主机白名单」）。
//!
//! 因此所有下发地址在真正拼成请求地址之前都要先过这里：只接受 https/wss，
//! 并且主机必须落在该通道自己的域名之下，否则直接不用（回退到内置地址或报错）。

use url::Url;

/// 和家亲（移动看家）：base.hjq / video / h5player / file-cs2-node-media 等都在这个域下。
pub const KOMECT: &[&str] = &["komect.com"];
/// 海尔智家：登录 zj.haier.net、uws.haier.net，网关 agAddr 也在同一域下。
pub const HAIER: &[&str] = &["haier.net"];

fn host_allowed(host: &str, suffixes: &[&str]) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    suffixes.iter().any(|suffix| {
        let suffix = suffix.to_ascii_lowercase();
        host == suffix || host.ends_with(&format!(".{suffix}"))
    })
}

fn normalize(input: &str, suffixes: &[&str], scheme: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else if scheme == "wss" {
        // 海尔下发的是 `ip:port` 或 `http://...`，两种都要能识别。
        format!("ws://{trimmed}")
    } else {
        format!("https://{trimmed}")
    };
    let mut parsed = Url::parse(&candidate).ok()?;
    let host = parsed.host_str()?;
    if !host_allowed(host, suffixes) {
        eprintln!("[net-guard] 拒绝非授信主机的下发地址：{host}（原文 {trimmed}）");
        return None;
    }
    parsed.set_scheme(scheme).ok()?;
    Some(parsed.to_string().trim_end_matches('/').to_string())
}

/// 校验并规范化成 https 地址；不在白名单、或无法解析时返回 `None`。
pub fn https(input: &str, suffixes: &[&str]) -> Option<String> {
    normalize(input, suffixes, "https")
}

/// 校验并规范化成 wss 地址（海尔网关）；明文 http/ws 一律抬成 wss。
pub fn wss(input: &str, suffixes: &[&str]) -> Option<String> {
    normalize(input, suffixes, "wss")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn komect_hosts_are_accepted_and_normalized_to_https() {
        assert_eq!(
            https("video.komect.com", KOMECT).as_deref(),
            Some("https://video.komect.com")
        );
        assert_eq!(
            https("file-cs2-node-media.camera.komect.com:50443/cds", KOMECT).as_deref(),
            Some("https://file-cs2-node-media.camera.komect.com:50443/cds")
        );
        // 明文 http 被抬成 https。
        assert_eq!(
            https("http://base.hjq.komect.com/", KOMECT).as_deref(),
            Some("https://base.hjq.komect.com")
        );
    }

    #[test]
    fn foreign_hosts_are_rejected() {
        assert!(https("evil.example.com", KOMECT).is_none());
        assert!(https("https://komect.com.evil.example/", KOMECT).is_none());
        assert!(https("https://evil.example/?x=komect.com", KOMECT).is_none());
        assert!(https("komect.com@evil.example", KOMECT).is_none());
        assert!(https("", KOMECT).is_none());
    }

    #[test]
    fn haier_gateway_is_upgraded_to_wss() {
        assert_eq!(
            wss("http://uws.haier.net:8080/gw", HAIER).as_deref(),
            Some("wss://uws.haier.net:8080/gw")
        );
        assert_eq!(
            wss("ws://gw.haier.net/ws", HAIER).as_deref(),
            Some("wss://gw.haier.net/ws")
        );
        assert!(wss("http://uws.haier.net.evil.example/gw", HAIER).is_none());
    }
}
