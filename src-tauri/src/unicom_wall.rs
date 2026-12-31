//! 联通看家 WebSocket → MPEG-TS 桥接，供九宫格、看板、桌面监控卡片复用现有播放器。
//!
//! 联通视频云的 h5player 通道是 WebSocket：连上后先发一条 `_paramStr_=...` 的鉴权消息，
//! 之后服务器推的每条消息前半截是 URL 编码的 JSON 头，后半截跟着一段 Annex-B 的裸流
//! （sync=1 表示视频帧，videoSPS 表示参数集）。WebView 不能直接解裸流，这里把 NAL
//! 按访问单元重新打包成 MPEG-TS，走监控会话队列进现有解码链路。

use crate::camera::{queue, ts, Event};
use crate::error::{AppError, Result};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use std::sync::{
    atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(30);
const MEDIA_IDLE_TIMEOUT: Duration = Duration::from_secs(18);
const READ_POLL: Duration = Duration::from_millis(400);
/// 联通看家推的多半是固定帧率，缺时间戳时按 25fps 估。
const FRAME_STEP_MS: u64 = 40;

fn net_err(message: impl Into<String>) -> AppError {
    AppError::new("videoNetwork", message, true)
}

fn protocol_err(message: impl Into<String>) -> AppError {
    AppError::new("videoProtocolUnsupported", message, false)
}

pub fn run_worker(
    did: &str,
    tx: &queue::Sender,
    stop: &Arc<AtomicBool>,
    _poll: &Arc<AtomicU64>,
    last_frame: &Arc<AtomicU64>,
    authenticated: &Arc<AtomicU64>,
    started: Instant,
    _listen: &Arc<AtomicBool>,
    _quality: &Arc<AtomicU8>,
) -> Result<()> {
    let code = crate::unicom::wall_device_code(did).ok_or_else(|| {
        AppError::new("videoProtocolUnsupported", "联通看家设备标识无效。", false)
    })?;
    let (account, camera) = crate::unicom::live_context(code)
        .map_err(|message| AppError::new("videoCloudError", message, true))?;
    if stop.load(Ordering::Acquire) {
        return Ok(());
    }
    if !camera.online {
        return Err(AppError::new(
            "videoDeviceOffline",
            "这台联通看家摄像头当前离线。",
            true,
        ));
    }
    let host = if camera.ws_host.is_empty() {
        return Err(AppError::new(
            "videoCloudError",
            "联通看家没有返回拉流地址，请刷新设备列表后重试。",
            true,
        ));
    } else {
        camera.ws_host.clone()
    };
    let url = format!("wss://{host}/h5player/live");
    let param = crate::unicom::watch_param(&account, &camera);
    tauri::async_runtime::block_on(async {
        play_websocket(
            &url,
            &param,
            tx,
            stop,
            last_frame,
            authenticated,
            started,
        )
        .await
    })
}

async fn play_websocket(
    url: &str,
    param: &str,
    tx: &queue::Sender,
    stop: &Arc<AtomicBool>,
    last_frame: &Arc<AtomicU64>,
    authenticated: &Arc<AtomicU64>,
    started: Instant,
) -> Result<()> {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::http::HeaderValue;
    use tokio_tungstenite::tungstenite::Message;

    let mut request = url
        .into_client_request()
        .map_err(|_| net_err("联通看家拉流地址无效。"))?;
    request.headers_mut().insert(
        "Origin",
        HeaderValue::from_static("https://vd-file.wojiazongguan.cn"),
    );
    request.headers_mut().insert(
        "User-Agent",
        HeaderValue::from_static("ChinaUnicom/12.1200 (Android 16)"),
    );
    let (mut ws, _) = tokio::time::timeout(
        Duration::from_secs(15),
        tokio_tungstenite::connect_async(request),
    )
    .await
    .map_err(|_| net_err("连接联通看家视频流超时，请检查网络后重试。"))?
    .map_err(|error| net_err(format!("无法连接联通看家视频流：{error}")))?;
    if stop.load(Ordering::Acquire) {
        return Ok(());
    }
    ws.send(Message::Text(format!("_paramStr_={param}").into()))
        .await
        .map_err(|_| net_err("联通看家视频流通道已断开。"))?;

    let mut parser = AnnexBParser::default();
    let mut mux = ts::Mux::default();
    let mut last_data = Instant::now();
    let mut first_frame = false;
    let mut clock = 0u64;
    while !stop.load(Ordering::Acquire) {
        let next = tokio::time::timeout(READ_POLL, ws.next()).await;
        let data = match next {
            // 超时：只要还在持续出帧就继续等，太久没数据就判超时。
            Err(_) => {
                if !first_frame && started.elapsed() > FIRST_FRAME_TIMEOUT {
                    return Err(net_err("联通看家一直没有画面，请稍后重试。"));
                }
                if first_frame && last_data.elapsed() > MEDIA_IDLE_TIMEOUT {
                    return Err(net_err("联通看家画面中断，正在重连。"));
                }
                continue;
            }
            Ok(None) => return Err(net_err("联通看家视频流已关闭，正在重连。")),
            Ok(Some(Err(error))) => return Err(net_err(format!("联通看家视频流出错：{error}"))),
            Ok(Some(Ok(message))) => message,
        };
        match data {
            Message::Binary(bytes) => {
                if feed(&bytes, &mut parser, &mut mux, tx, &mut clock, &mut first_frame, started, last_frame, authenticated, &mut last_data)? {
                    continue;
                }
            }
            Message::Text(text) => {
                if feed(text.as_bytes(), &mut parser, &mut mux, tx, &mut clock, &mut first_frame, started, last_frame, authenticated, &mut last_data)? {
                    continue;
                }
            }
            Message::Ping(payload) => {
                let _ = ws.send(Message::Pong(payload)).await;
            }
            Message::Close(_) => return Err(net_err("联通看家视频流已关闭，正在重连。")),
            _ => {}
        }
    }
    let _ = ws.close(None).await;
    Ok(())
}

/// 处理一条消息：前半截是 JSON 头，后面跟着 Annex-B 裸流。返回是否已经出过画面。
#[allow(clippy::too_many_arguments)]
fn feed(
    data: &[u8],
    parser: &mut AnnexBParser,
    mux: &mut ts::Mux,
    tx: &queue::Sender,
    clock: &mut u64,
    first_frame: &mut bool,
    started: Instant,
    last_frame: &Arc<AtomicU64>,
    authenticated: &Arc<AtomicU64>,
    last_data: &mut Instant,
) -> Result<bool> {
    let Some(offset) = find_start_code(data) else {
        return Ok(false);
    };
    let stream = &data[offset..];
    let Some(unit) = parser.push(stream) else {
        return Ok(false);
    };
    *clock = clock.saturating_add(FRAME_STEP_MS);
    let timestamp = *clock;
    let bytes = match mux.video(5, timestamp, &unit.data, unit.keyframe) {
        Ok(bytes) => bytes,
        Err(error) => return Err(error),
    };
    if !*first_frame {
        *first_frame = true;
        authenticated.store(
            (started.elapsed().as_millis() as u64).max(1),
            Ordering::Release,
        );
        let _ = tx.try_send(Event::state("authenticated"));
    }
    let event = Event {
        keyframe: Some(unit.keyframe),
        media_generation: 1,
        stream_revision: 1,
        codec: Some("hevc"),
        data: Some(STANDARD.encode(bytes)),
        timestamp: Some(timestamp),
        ..Event::state("media")
    };
    match tx.try_send_video(event, false) {
        Ok(()) => {
            last_frame.store(
                (started.elapsed().as_millis() as u64).max(1),
                Ordering::Release,
            );
            *last_data = Instant::now();
        }
        Err(queue::SendError::Disconnected) => return Err(AppError::stale()),
        Err(queue::SendError::Full) => {
            *mux = ts::Mux::default();
        }
        Err(queue::SendError::PlaybackLimited) => {}
    }
    Ok(true)
}

fn find_start_code(data: &[u8]) -> Option<usize> {
    let mut index = 0;
    while index + 3 <= data.len() {
        // 4 字节起始码 00 00 00 01 必须从第一个 0 算起，否则偏移多 1。
        if data[index..].starts_with(&[0, 0, 0, 1]) || data[index..].starts_with(&[0, 0, 1]) {
            return Some(index);
        }
        index += 1;
    }
    None
}

struct AccessUnit {
    data: Vec<u8>,
    keyframe: bool,
}

#[derive(Default)]
struct AnnexBParser {
    vps: Option<Vec<u8>>,
    sps: Option<Vec<u8>>,
    pps: Option<Vec<u8>>,
    pending: Vec<u8>,
    needs_params: bool,
}

impl AnnexBParser {
    /// 喂一段 Annex-B 数据，攒够一个访问单元就返回。
    fn push(&mut self, data: &[u8]) -> Option<AccessUnit> {
        let mut current: Vec<u8> = std::mem::take(&mut self.pending);
        let mut has_slice = false;
        let mut keyframe = false;
        for nalu in split_nals(data) {
            if nalu.len() < 2 {
                continue;
            }
            let kind = (nalu[0] >> 1) & 0x3f;
            match kind {
                32 => self.vps = Some(nalu.to_vec()),
                33 => self.sps = Some(nalu.to_vec()),
                34 => self.pps = Some(nalu.to_vec()),
                39 | 40 => {
                    // SEI 跟在前面的参数集后面一起发。
                    push_nalu(&mut current, nalu);
                }
                0..=31 => {
                    if matches!(kind, 16..=23) {
                        keyframe = true;
                        self.needs_params = true;
                    }
                    push_nalu(&mut current, nalu);
                    has_slice = true;
                }
                _ => {}
            }
        }
        if !has_slice {
            // 只有参数集/SEI，先攒着，等切片一起发。
            self.pending = current;
            return None;
        }
        let mut data = Vec::with_capacity(current.len() + 128);
        if keyframe || self.needs_params || self.pending.is_empty() {
            if let Some(vps) = &self.vps {
                push_nalu(&mut data, vps);
            }
            if let Some(sps) = &self.sps {
                push_nalu(&mut data, sps);
            }
            if let Some(pps) = &self.pps {
                push_nalu(&mut data, pps);
            }
            self.needs_params = false;
        }
        data.extend_from_slice(&current);
        // 丢弃退化/垃圾帧：真实访问单元带参数集，远大于 8 字节。
        if data.len() < 8 {
            return None;
        }
        Some(AccessUnit { data, keyframe })
    }
}

fn push_nalu(out: &mut Vec<u8>, nalu: &[u8]) {
    out.extend_from_slice(&[0, 0, 0, 1]);
    out.extend_from_slice(nalu);
}

fn split_nals(data: &[u8]) -> Vec<&[u8]> {
    let mut nalus = Vec::new();
    let mut index = 0;
    let mut start: Option<usize> = None;
    while index + 3 <= data.len() {
        let four = index + 4 <= data.len() && data[index..].starts_with(&[0, 0, 0, 1]);
        let three = data[index..].starts_with(&[0, 0, 1]);
        if four || three {
            if let Some(begin) = start {
                let mut end = index;
                // 去掉 Annex-B 允许的尾部 0 填充。
                while end > begin && data[end - 1] == 0 {
                    end -= 1;
                }
                if end > begin {
                    nalus.push(&data[begin..end]);
                }
            }
            index += if four { 4 } else { 3 };
            start = Some(index);
        } else {
            index += 1;
        }
    }
    if let Some(begin) = start {
        let mut end = data.len();
        while end > begin && data[end - 1] == 0 {
            end -= 1;
        }
        if end > begin {
            nalus.push(&data[begin..end]);
        }
    }
    nalus
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_annex_b_nals() {
        let mut data = Vec::new();
        push_nalu(&mut data, &[0x40, 0x01, 0x0c]);
        push_nalu(&mut data, &[0x42, 0x01, 0x01]);
        push_nalu(&mut data, &[0x44, 0x01, 0xc0]);
        push_nalu(&mut data, &[0x26, 0x01, 0xaf]);
        let nalus = split_nals(&data);
        assert_eq!(nalus.len(), 4);
        assert_eq!(nalus[0], &[0x40, 0x01, 0x0c]);
        assert_eq!(nalus[3], &[0x26, 0x01, 0xaf]);
    }

    #[test]
    fn parser_collects_params_before_keyframe() {
        let mut parser = AnnexBParser::default();
        let mut header = Vec::new();
        push_nalu(&mut header, &[0x40, 0x01, 0x0c]); // VPS
        push_nalu(&mut header, &[0x42, 0x01, 0x01]); // SPS
        push_nalu(&mut header, &[0x44, 0x01, 0xc0]); // PPS
        assert!(parser.push(&header).is_none());

        let mut frame = Vec::new();
        push_nalu(&mut frame, &[0x26, 0x01, 0xaf, 0x00, 0x11]); // IDR
        let unit = parser.push(&frame).expect("keyframe unit");
        assert!(unit.keyframe);
        // 参数集必须排在 IDR 前面。
        assert!(unit.data.starts_with(&[0, 0, 0, 1, 0x40, 0x01]));
        assert!(unit.data.windows(2).any(|w| w == [0x26, 0x01]));
    }

    #[test]
    fn parser_skips_trailing_zero_padding() {
        let mut frame = Vec::new();
        push_nalu(&mut frame, &[0x26, 0x01, 0xaf, 0x11, 0x22]);
        frame.extend_from_slice(&[0, 0, 0]);
        let mut parser = AnnexBParser::default();
        let unit = parser.push(&frame).expect("unit");
        assert!(unit.data.ends_with(&[0x26, 0x01, 0xaf, 0x11, 0x22]));
    }

    #[test]
    fn finds_first_start_code_after_json_header() {
        let mut data = b"%7B%22sync%22%3A1%7D".to_vec();
        data.extend_from_slice(&[0, 0, 0, 1, 0x26, 0x01]);
        assert_eq!(find_start_code(&data), Some(20));
    }
}
