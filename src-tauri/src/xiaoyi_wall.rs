//! 小翼管家 RTSP → MPEG-TS 桥接，供九宫格监控复用米家同一套解码播放器。
//!
//! 小翼管家 `getDeviceMediaUrl` 返回的是 RTSP 地址，WebView 无法直接播放。
//! 这里在后台用 TCP 拉取 RTSP/RTP，把 H.264/H.265 访问单元封装成只含视频的
//! MPEG-TS，再通过监控会话的事件队列送进现有 `MonitorTile` 播放链路。

use crate::camera::{queue, ts, Event};
use crate::error::{AppError, Result};
use base64::{engine::general_purpose::{STANDARD, STANDARD_NO_PAD}, Engine as _};
use std::{
    collections::HashMap,
    io::{ErrorKind, Read, Write},
    net::{TcpStream, ToSocketAddrs},
    sync::{
        atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use url::Url;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(12);
const READ_POLL: Duration = Duration::from_millis(400);
const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(25);
const MEDIA_IDLE_TIMEOUT: Duration = Duration::from_secs(15);
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);

fn net_err(message: impl Into<String>) -> AppError {
    AppError::new("videoNetwork", message, true)
}

fn protocol_err(message: impl Into<String>) -> AppError {
    AppError::new("videoProtocolUnsupported", message, false)
}

/// 监控会话线程入口。每次重试都会重新获取一次媒体地址，避免使用过期令牌。
pub fn run_worker(
    did: &str,
    tx: &queue::Sender,
    stop: &Arc<AtomicBool>,
    _poll: &Arc<AtomicU64>,
    last_frame: &Arc<AtomicU64>,
    authenticated: &Arc<AtomicU64>,
    started: Instant,
    listen: &Arc<AtomicBool>,
    quality: &Arc<AtomicU8>,
) -> Result<()> {
    let code = crate::xiaoyi::wall_device_code(did)
        .ok_or_else(|| AppError::new("videoProtocolUnsupported", "小翼管家设备标识无效。", false))?;
    let mut stream_revision = 1u32;
    loop {
        if stop.load(Ordering::Acquire) {
            return Ok(());
        }
        let desired = quality.load(Ordering::Acquire);
        let selected = if desired == 0 { "0" } else { "1" };
        let media = tauri::async_runtime::block_on(crate::xiaoyi::media_url_for(code, Some(selected)))
            .map_err(|message| AppError::new("videoCloudError", message, true))?;
        if stop.load(Ordering::Acquire) {
            return Ok(());
        }
        if play_rtsp(
            &media.url,
            tx,
            stop,
            last_frame,
            authenticated,
            started,
            listen,
            quality,
            desired,
            stream_revision,
        )? {
            stream_revision = stream_revision.saturating_add(1);
            continue;
        }
        return Ok(());
    }
}

fn play_rtsp(
    url: &str,
    tx: &queue::Sender,
    stop: &Arc<AtomicBool>,
    last_frame: &Arc<AtomicU64>,
    authenticated: &Arc<AtomicU64>,
    started: Instant,
    listen: &Arc<AtomicBool>,
    quality: &Arc<AtomicU8>,
    selected_quality: u8,
    stream_revision: u32,
) -> Result<bool> {
    let parsed = Url::parse(url).map_err(|_| protocol_err("视频地址格式无效。"))?;
    if parsed.scheme() != "rtsp" {
        return Err(protocol_err("小翼管家返回了暂不支持的流协议。"));
    }
    let host = parsed.host_str().ok_or_else(|| protocol_err("视频地址缺少主机名。"))?;
    let port = parsed.port().unwrap_or(554);
    let addrs = (host, port)
        .to_socket_addrs()
        .map_err(|_| net_err("无法解析摄像头视频服务器地址。"))?
        .collect::<Vec<_>>();
    let mut stream = None;
    let mut last_error = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT) {
            Ok(connection) => {
                stream = Some(connection);
                break;
            }
            Err(error) => last_error = Some(error),
        }
    }
    let stream = stream.ok_or_else(|| {
        net_err(format!(
            "无法连接摄像头视频服务器：{}",
            last_error.map(|error| error.to_string()).unwrap_or_default()
        ))
    })?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(READ_POLL));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let basic = match (parsed.username(), parsed.password()) {
        ("", _) => None,
        (user, password) => {
            let raw = format!("{}:{}", user, password.unwrap_or(""));
            Some(format!("Basic {}", STANDARD.encode(raw)))
        }
    };
    let mut connection = RtspConnection {
        stream,
        buffer: Vec::new(),
        cseq: 0,
        session: None,
        url: url.to_string(),
        authorization: basic,
    };

    let describe = connection.request("DESCRIBE", url, &[("Accept", "application/sdp")], false)?;
    if describe.status == 401 {
        return Err(AppError::new("videoAuthRejected", "小翼管家视频流认证失败。", false));
    }
    if describe.status != 200 {
        return Err(net_err(format!("摄像头视频服务返回 {}", describe.status)));
    }
    let track = parse_sdp(&describe.body, url)?;
    let video_setup_url = setup_url(url, track.control.as_deref());
    let setup = connection.request(
        "SETUP",
        &video_setup_url,
        &[("Transport", "RTP/AVP/TCP;unicast;interleaved=0-1")],
        false,
    )?;
    if setup.status != 200 {
        return Err(net_err(format!("建立视频会话失败（{}）。", setup.status)));
    }
    connection.session = setup
        .headers
        .get("session")
        .map(|value| value.split(';').next().unwrap_or(value).trim().to_string())
        .filter(|value| !value.is_empty());
    // 天翼看家云端 SRS 网关要求把 SDP 里的音频轨道也 SETUP 后才能 PLAY，
    // 否则 PLAY 会先回 200 再立刻回 461 且没有任何视频包。
    if let Some(audio_control) = track.audio_control.as_deref() {
        let audio_setup_url = setup_url(url, Some(audio_control));
        let audio_setup = connection.request(
            "SETUP",
            &audio_setup_url,
            &[("Transport", "RTP/AVP/TCP;unicast;interleaved=2-3")],
            true,
        )?;
        if audio_setup.status != 200 {
            return Err(net_err(format!("建立音频会话失败（{}）。", audio_setup.status)));
        }
    }
    let play = connection.request("PLAY", url, &[("Range", "npt=0.000-")], true)?;
    if play.status != 200 {
        return Err(net_err(format!("启动视频播放失败（{}）。", play.status)));
    }
    authenticated.store((started.elapsed().as_millis() as u64).max(1), Ordering::Release);
    let _ = tx.try_send(Event::state("authenticated"));

    let mut mux = ts::Mux::default();
    let mut h264 = (track.codec == Codec::H264).then(|| H264Depacketizer::new(track.payload_type, track.parameters.clone()));
    let mut h265 = (track.codec == Codec::H265).then(|| H265Depacketizer::new(track.payload_type, track.parameters.clone()));
    let mut last_data = Instant::now();
    let mut last_keepalive = Instant::now();
    let mut first_frame = false;
    let mut announced = false;
    loop {
        if stop.load(Ordering::Acquire) {
            let _ = connection.send_only("TEARDOWN", url, &[], true);
            return Ok(false);
        }
        if quality.load(Ordering::Acquire) != selected_quality {
            let _ = connection.send_only("TEARDOWN", url, &[], true);
            return Ok(true);
        }
        if last_keepalive.elapsed() >= KEEPALIVE_INTERVAL {
            if let Err(error) = connection.send_only("OPTIONS", url, &[], true) {
                if stop.load(Ordering::Acquire) {
                    return Ok(false);
                }
                return Err(net_err(format!("视频连接保活失败：{}", error.message)));
            }
            last_keepalive = Instant::now();
        }
        let mut progressed = false;
        loop {
            let Some(frame)=connection.next_event()? else { break };
            progressed = true;
            match frame {
                RtspEvent::Interleaved(channel, packet) => {
                    last_data = Instant::now();
                    if channel == 2 {
                        if listen.load(Ordering::Acquire) {
                            if let (Some(audio), Some(rtp)) = (track.audio.as_ref(), parse_rtp(&packet)) {
                                if rtp.payload_type == audio.payload_type && !rtp.payload.is_empty() {
                                    let event = Event {
                                        media_generation: 1,
                                        stream_revision,
                                        codec: Some(audio.codec.name()),
                                        sample_rate: Some(audio.sample_rate),
                                        data: Some(STANDARD.encode(rtp.payload)),
                                        timestamp: Some(started.elapsed().as_millis() as u64),
                                        ..Event::state("audio")
                                    };
                                    match tx.try_send(event) {
                                        Ok(()) | Err(queue::SendError::Full | queue::SendError::PlaybackLimited) => {}
                                        Err(queue::SendError::Disconnected) => return Err(AppError::stale()),
                                    }
                                }
                            }
                        }
                        continue;
                    }
                    if channel != 0 {
                        continue;
                    }
                    let Some(rtp) = parse_rtp(&packet) else { continue };
                    let timestamp = started.elapsed().as_millis() as u64;
                    let decoded = if let Some(depacketizer) = h264.as_mut() {
                        depacketizer.push(&rtp, timestamp)
                    } else if let Some(depacketizer) = h265.as_mut() {
                        depacketizer.push(&rtp, timestamp)
                    } else {
                        None
                    };
                    if let Some(decoded) = decoded {
                        let codec_number = if decoded.codec == Codec::H264 { 4 } else { 5 };
                        let bytes = match mux.video(codec_number, decoded.time_ms, &decoded.payload, decoded.keyframe) {
                            Ok(bytes) => bytes,
                            Err(error) => return Err(error),
                        };
                        if !announced {
                            announced = true;
                        }
                        let event = Event {
                            keyframe: Some(decoded.keyframe),
                            media_generation: 1,
                            stream_revision,
                            codec: Some(if codec_number == 4 { "h264" } else { "hevc" }),
                            data: Some(STANDARD.encode(bytes)),
                            timestamp: Some(decoded.time_ms),
                            ..Event::state("media")
                        };
                        match tx.try_send_video(event, false) {
                            Ok(()) => {
                                first_frame = true;
                                last_frame.store((started.elapsed().as_millis() as u64).max(1), Ordering::Release);
                            }
                            Err(queue::SendError::Disconnected) => return Err(AppError::stale()),
                            Err(queue::SendError::Full) => {
                                mux = ts::Mux::default();
                            }
                            Err(queue::SendError::PlaybackLimited) => {}
                        }
                    }
                }
                RtspEvent::Request(method, cseq) => {
                    last_data = Instant::now();
                    connection.reply_request(&method, cseq)?;
                }
                RtspEvent::Response { .. } => {}
            }
        }
        if progressed {
            continue;
        }
        if first_frame && last_data.elapsed() > MEDIA_IDLE_TIMEOUT {
            return Err(AppError::new("videoFrameTimeout", "摄像头视频长时间没有新画面。", true));
        }
        if !first_frame && last_data.elapsed() > FIRST_FRAME_TIMEOUT {
            return Err(AppError::new("videoFrameTimeout", "已连接摄像头，但没有收到可播放的视频帧。", true));
        }
        if connection.fill_once()? {
            last_data = Instant::now();
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Codec {
    H264,
    H265,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum AudioCodec {
    Pcma,
    Pcmu,
}

impl AudioCodec {
    fn name(self) -> &'static str {
        match self {
            Self::Pcma => "pcma",
            Self::Pcmu => "pcmu",
        }
    }
}

struct AudioTrack {
    payload_type: u8,
    codec: AudioCodec,
    sample_rate: u32,
}

struct MediaTrack {
    codec: Codec,
    payload_type: u8,
    control: Option<String>,
    audio_control: Option<String>,
    audio: Option<AudioTrack>,
    parameters: Vec<Vec<u8>>,
}

fn decode_base64(value: &str) -> Option<Vec<u8>> {
    let value = value.trim();
    STANDARD.decode(value).ok().or_else(|| STANDARD_NO_PAD.decode(value).ok())
}

fn parse_sdp(sdp: &str, base_url: &str) -> Result<MediaTrack> {
    let mut section = "";
    let mut payload_type: Option<u8> = None;
    let mut codec: Option<Codec> = None;
    let mut clock = 90000u32;
    let mut control: Option<String> = None;
    let mut audio_control: Option<String> = None;
    let mut audio_payload_type: Option<u8> = None;
    let mut audio_codec: Option<AudioCodec> = None;
    let mut audio_rate = 8000u32;
    let mut fmtp = String::new();
    for raw in sdp.lines() {
        let line = raw.trim_end_matches('\r');
        if let Some(rest) = line.strip_prefix("m=") {
            if rest.starts_with("video ") {
                section = "video";
                payload_type = rest.split_whitespace().nth(3).and_then(|value| value.parse::<u8>().ok());
                control = None;
                fmtp.clear();
            } else if rest.starts_with("audio ") {
                section = "audio";
                audio_payload_type = rest.split_whitespace().nth(3).and_then(|value| value.parse::<u8>().ok());
                audio_codec = match audio_payload_type {
                    Some(0) => Some(AudioCodec::Pcmu),
                    Some(8) => Some(AudioCodec::Pcma),
                    _ => None,
                };
                audio_rate = 8000;
                audio_control = None;
            } else {
                section = "";
            }
            continue;
        }
        if section == "audio" {
            if let Some(rest) = line.strip_prefix("a=rtpmap:") {
                let mut parts = rest.split_whitespace();
                let pt = parts.next().and_then(|value| value.parse::<u8>().ok());
                if pt.is_some() && pt == audio_payload_type {
                    if let Some(encoding) = parts.next() {
                        let mut pieces = encoding.split('/');
                        let name = pieces.next().unwrap_or("").to_ascii_uppercase();
                        if let Some(value) = pieces.next().and_then(|value| value.parse::<u32>().ok()) {
                            audio_rate = value;
                        }
                        audio_codec = match name.as_str() {
                            "PCMA" => Some(AudioCodec::Pcma),
                            "PCMU" => Some(AudioCodec::Pcmu),
                            _ => None,
                        };
                    }
                }
            } else if let Some(rest) = line.strip_prefix("a=control:") {
                let value = rest.trim();
                if !value.is_empty() && value != "*" {
                    audio_control = Some(value.to_string());
                }
            }
            continue;
        }
        if section != "video" {
            continue;
        }
        if let Some(rest) = line.strip_prefix("a=rtpmap:") {
            let mut parts = rest.split_whitespace();
            let pt = parts.next().and_then(|value| value.parse::<u8>().ok());
            if pt.is_some() && pt == payload_type {
                if let Some(encoding) = parts.next() {
                    let mut pieces = encoding.split('/');
                    let name = pieces.next().unwrap_or("").to_ascii_uppercase();
                    if let Some(value) = pieces.next().and_then(|value| value.parse::<u32>().ok()) {
                        clock = value;
                    }
                    codec = match name.as_str() {
                        "H264" => Some(Codec::H264),
                        "H265" | "HEVC" => Some(Codec::H265),
                        _ => None,
                    };
                }
            }
        } else if let Some(rest) = line.strip_prefix("a=control:") {
            if !rest.trim().is_empty() && rest.trim() != "*" {
                control = Some(rest.trim().to_string());
            }
        } else if let Some(rest) = line.strip_prefix("a=fmtp:") {
            let mut parts = rest.splitn(2, ' ');
            let pt = parts.next().and_then(|value| value.parse::<u8>().ok());
            if pt.is_some() && pt == payload_type {
                fmtp = parts.next().unwrap_or("").to_string();
            }
        }
    }
    let codec = codec.ok_or_else(|| protocol_err("摄像头返回了暂不支持的视频编码（仅支持 H.264 / H.265）。"))?;
    if !matches!(clock, 90000) {
        // 极少数设备不写全时钟；按 RTP 视频默认 90kHz 计时。
    }
    let mut parameters = Vec::new();
    if codec == Codec::H264 {
        for pair in fmtp.split(';') {
            let pair = pair.trim();
            if let Some(value) = pair.strip_prefix("sprop-parameter-sets=") {
                for raw in value.split(',') {
                    if let Some(nal) = decode_base64(raw) {
                        if !nal.is_empty() {
                            parameters.push(nal);
                        }
                    }
                }
            }
        }
    } else {
        for key in ["sprop-vps=", "sprop-sps=", "sprop-pps="] {
            if let Some(value) = fmtp.split(';').filter_map(|pair| pair.trim().strip_prefix(key)).next() {
                if let Some(nal) = decode_base64(value) {
                    if !nal.is_empty() {
                        parameters.push(nal);
                    }
                }
            }
        }
    }
    let _ = base_url;
    let audio = match (audio_codec, audio_payload_type) {
        (Some(codec), Some(payload_type)) => Some(AudioTrack {
            payload_type,
            codec,
            sample_rate: audio_rate,
        }),
        _ => None,
    };
    Ok(MediaTrack {
        codec,
        payload_type: payload_type.unwrap_or(96),
        control,
        audio_control,
        audio,
        parameters,
    })
}

fn resolve_control(base_url: &str, control: Option<&str>) -> String {
    let Some(control) = control.map(str::trim).filter(|value| !value.is_empty() && *value != "*") else {
        return base_url.to_string();
    };
    if control.starts_with("rtsp://") || control.starts_with("rtsps://") {
        return control.to_string();
    }
    let Ok(mut base) = Url::parse(base_url) else {
        return base_url.to_string();
    };
    let path = if control.starts_with('/') {
        control.to_string()
    } else {
        let prefix = base.path().trim_end_matches('/');
        format!("{}/{}", prefix, control)
    };
    base.set_path(&path);
    base.to_string()
}

/// 天翼看家云端媒体网关只在 DESCRIBE/PLAY 上校验 signid 查询串；
/// SETUP 的控制地址必须去掉查询串，否则会返回 404。
fn setup_url(base_url: &str, control: Option<&str>) -> String {
    let resolved = resolve_control(base_url, control);
    resolved.split('?').next().unwrap_or(&resolved).to_string()
}

struct RtspResponse {
    status: u16,
    headers: HashMap<String, String>,
    body: String,
}

enum RtspEvent {
    Interleaved(u8, Vec<u8>),
    Request(String, Option<String>),
    Response { status: u16, cseq: Option<String> },
}

struct RtspConnection {
    stream: TcpStream,
    buffer: Vec<u8>,
    cseq: u32,
    session: Option<String>,
    url: String,
    authorization: Option<String>,
}

impl RtspConnection {
    fn send_only(&mut self, method: &str, uri: &str, headers: &[(&str, &str)], with_session: bool) -> Result<()> {
        self.cseq = self.cseq.saturating_add(1);
        let cseq = self.cseq;
        let mut text = format!("{} {} RTSP/1.0\r\nCSeq: {}\r\nUser-Agent: MiHome-Win\r\n", method, uri, cseq);
        if let Some(auth) = &self.authorization {
            text.push_str(&format!("Authorization: {}\r\n", auth));
        }
        if with_session {
            if let Some(session) = &self.session {
                text.push_str(&format!("Session: {}\r\n", session));
            }
        }
        for (name, value) in headers {
            text.push_str(&format!("{}: {}\r\n", name, value));
        }
        text.push_str("\r\n");
        self.stream
            .write_all(text.as_bytes())
            .map_err(|_| net_err("发送视频请求失败。"))?;
        Ok(())
    }

    fn request(&mut self, method: &str, uri: &str, headers: &[(&str, &str)], with_session: bool) -> Result<RtspResponse> {
        self.send_only(method, uri, headers, with_session)?;
        let deadline = Instant::now() + HANDSHAKE_TIMEOUT;
        loop {
            if let Some(head) = self.take_header_block()? {
                let mut response = parse_response(&head);
                let length = response
                    .headers
                    .get("content-length")
                    .and_then(|value| value.parse::<usize>().ok())
                    .unwrap_or(0);
                if length > 0 {
                    while self.buffer.len() < length {
                        if Instant::now() >= deadline {
                            return Err(net_err("摄像头视频服务响应超时。"));
                        }
                        if !self.fill_once()? {
                            continue;
                        }
                    }
                    response.body = String::from_utf8_lossy(&self.buffer[..length]).to_string();
                    self.buffer.drain(..length);
                }
                if response.status != 0 {
                    return Ok(response);
                }
            }
            if Instant::now() >= deadline {
                return Err(net_err("摄像头视频服务响应超时。"));
            }
            self.fill_once()?;
        }
    }

    fn reply_request(&mut self, method: &str, cseq: Option<String>) -> Result<()> {
        let cseq_value = cseq.unwrap_or_else(|| "0".into());
        let response = format!("RTSP/1.0 200 OK\r\nCSeq: {}\r\n\r\n", cseq_value);
        let _ = method;
        self.stream
            .write_all(response.as_bytes())
            .map_err(|_| net_err("视频连接已断开。"))?;
        Ok(())
    }

    fn fill_once(&mut self) -> Result<bool> {
        let mut scratch = [0u8; 8192];
        match self.stream.read(&mut scratch) {
            Ok(0) => Err(net_err("摄像头视频连接已断开。")),
            Ok(read) => {
                self.buffer.extend_from_slice(&scratch[..read]);
                Ok(true)
            }
            Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => Ok(false),
            Err(error) if error.kind() == ErrorKind::Interrupted => Ok(false),
            Err(_) => Err(net_err("读取摄像头视频流失败。")),
        }
    }

    fn take_header_block(&mut self) -> Result<Option<String>> {
        let Some(end) = find_bytes(&self.buffer, b"\r\n\r\n") else {
            return Ok(None);
        };
        let head = String::from_utf8_lossy(&self.buffer[..end]).to_string();
        self.buffer.drain(..end + 4);
        Ok(Some(head))
    }

    fn next_event(&mut self) -> Result<Option<RtspEvent>> {
        if self.buffer.is_empty() {
            return Ok(None);
        }
        if self.buffer[0] == b'$' {
            if self.buffer.len() < 4 {
                return Ok(None);
            }
            let channel = self.buffer[1];
            let length = u16::from_be_bytes([self.buffer[2], self.buffer[3]]) as usize;
            if self.buffer.len() < 4 + length {
                return Ok(None);
            }
            let packet = self.buffer[4..4 + length].to_vec();
            self.buffer.drain(..4 + length);
            return Ok(Some(RtspEvent::Interleaved(channel, packet)));
        }
        if self.buffer.starts_with(b"RTSP/") {
            let Some(head) = self.take_header_block()? else { return Ok(None) };
            let response = parse_response(&head);
            let cseq = response.headers.get("cseq").cloned();
            return Ok(Some(RtspEvent::Response { status: response.status, cseq }));
        }
        // Server keepalive request (GET_PARAMETER / OPTIONS) arrives as text.
        if let Some(end) = find_bytes(&self.buffer, b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&self.buffer[..end]).to_string();
            let first = head.lines().next().unwrap_or("").trim();
            if first.starts_with("OPTIONS ") || first.starts_with("GET_PARAMETER ") {
                let method = first.split_whitespace().next().unwrap_or("OPTIONS").to_string();
                let cseq = head.lines().find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("cseq").then(|| value.trim().to_string())
                });
                self.buffer.drain(..end + 4);
                return Ok(Some(RtspEvent::Request(method, cseq)));
            }
        }
        // Resync to the next interleaved or RTSP marker.
        let next_dollar = self.buffer.iter().position(|byte| *byte == b'$');
        let next_rtsp = find_bytes(&self.buffer, b"RTSP/");
        match (next_dollar, next_rtsp) {
            (Some(a), Some(b)) => {
                let to = a.min(b);
                if to == 0 { return Ok(None); }
                self.buffer.drain(..to);
            }
            (Some(a), None) => {
                if a > 0 {
                    self.buffer.drain(..a);
                } else {
                    return Ok(None);
                }
            }
            (None, Some(b)) => {
                if b > 0 { self.buffer.drain(..b); } else { return Ok(None); }
            }
            (None, None) => {
                // Keep the last 3 bytes in case a marker is split across reads.
                if self.buffer.len() > 3 {
                    let drop = self.buffer.len() - 3;
                    self.buffer.drain(..drop);
                }
                return Ok(None);
            }
        }
        self.next_event()
    }
}

fn parse_response(head: &str) -> RtspResponse {
    let mut lines = head.lines();
    let status_line = lines.next().unwrap_or("");
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(0);
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    RtspResponse {
        status,
        headers,
        body: String::new(),
    }
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|window| window == needle)
}

struct RtpInfo<'a> {
    marker: bool,
    payload_type: u8,
    timestamp: u32,
    payload: &'a [u8],
}

fn parse_rtp(packet: &[u8]) -> Option<RtpInfo<'_>> {
    if packet.len() < 12 || packet[0] >> 6 != 2 {
        return None;
    }
    let csrc = (packet[0] & 0x0f) as usize;
    let extension = packet[0] & 0x10 != 0;
    let mut offset = 12 + csrc * 4;
    if extension {
        if packet.len() < offset + 4 {
            return None;
        }
        let words = u16::from_be_bytes([packet[offset + 2], packet[offset + 3]]) as usize;
        offset += 4 + words * 4;
    }
    if packet.len() < offset {
        return None;
    }
    let padding = if packet[0] & 0x20 != 0 {
        *packet.last()? as usize
    } else {
        0
    };
    let end = packet.len().checked_sub(padding)?;
    if end < offset {
        return None;
    }
    Some(RtpInfo {
        marker: packet[1] & 0x80 != 0,
        payload_type: packet[1] & 0x7f,
        timestamp: u32::from_be_bytes([packet[4], packet[5], packet[6], packet[7]]),
        payload: &packet[offset..end],
    })
}

struct DecodedFrame {
    codec: Codec,
    payload: Vec<u8>,
    keyframe: bool,
    time_ms: u64,
}

fn annexb(out: &mut Vec<u8>, nal: &[u8]) {
    out.extend_from_slice(&[0, 0, 0, 1]);
    out.extend_from_slice(nal);
}

struct H264Depacketizer {
    payload_type: u8,
    parameters: Vec<Vec<u8>>,
    frame: Vec<u8>,
    has_idr: bool,
    has_sps: bool,
    has_pps: bool,
    started: bool,
    fu: Option<(u8, Vec<u8>)>,
}

impl H264Depacketizer {
    fn new(payload_type: u8, parameters: Vec<Vec<u8>>) -> Self {
        Self {
            payload_type,
            parameters,
            frame: Vec::new(),
            has_idr: false,
            has_sps: false,
            has_pps: false,
            started: false,
            fu: None,
        }
    }
    fn add_nal(&mut self, nal: &[u8]) {
        if nal.is_empty() {
            return;
        }
        let kind = nal[0] & 0x1f;
        if kind == 7 {
            self.has_sps = true;
            self.parameters.retain(|item| item.first().map(|b| b & 0x1f) != Some(7));
            self.parameters.push(nal.to_vec());
        } else if kind == 8 {
            self.has_pps = true;
            self.parameters.retain(|item| item.first().map(|b| b & 0x1f) != Some(8));
            self.parameters.push(nal.to_vec());
        }
        if kind == 5 {
            self.has_idr = true;
        }
        annexb(&mut self.frame, nal);
    }
    fn push(&mut self, rtp: &RtpInfo, time_ms: u64) -> Option<DecodedFrame> {
        if rtp.payload_type != self.payload_type || rtp.payload.is_empty() {
            return None;
        }
        let payload = rtp.payload;
        let kind = payload[0] & 0x1f;
        match kind {
            1..=23 => self.add_nal(payload),
            24 => {
                let mut offset = 1;
                while offset + 2 <= payload.len() {
                    let size = u16::from_be_bytes([payload[offset], payload[offset + 1]]) as usize;
                    offset += 2;
                    if size == 0 || offset + size > payload.len() {
                        break;
                    }
                    self.add_nal(&payload[offset..offset + size]);
                    offset += size;
                }
            }
            28 => {
                if payload.len() < 3 {
                    return None;
                }
                let header = payload[0];
                let fu = payload[1];
                let start = fu & 0x80 != 0;
                let end = fu & 0x40 != 0;
                let nal_type = fu & 0x1f;
                if start {
                    let mut nal = Vec::with_capacity(payload.len() + 1);
                    nal.push((header & 0xe0) | nal_type);
                    nal.extend_from_slice(&payload[2..]);
                    if end {
                        self.add_nal(&nal);
                        self.fu = None;
                    } else {
                        self.fu = Some((nal_type, nal));
                    }
                } else if let Some((typ, mut nal)) = self.fu.take() {
                    if typ != nal_type {
                        return None;
                    }
                    nal.extend_from_slice(&payload[2..]);
                    if end {
                        self.add_nal(&nal);
                    } else {
                        self.fu = Some((typ, nal));
                    }
                }
            }
            _ => {}
        }
        if !rtp.marker {
            return None;
        }
        if self.frame.is_empty() {
            return None;
        }
        let mut payload_out = Vec::new();
        if self.has_idr {
            if !self.has_sps || !self.has_pps {
                for parameter in &self.parameters {
                    let kind = parameter.first().map(|b| b & 0x1f);
                    if (kind == Some(7) && !self.has_sps) || (kind == Some(8) && !self.has_pps) {
                        annexb(&mut payload_out, parameter);
                    }
                }
            }
        }
        payload_out.extend_from_slice(&self.frame);
        let keyframe = self.has_idr;
        self.frame.clear();
        self.has_idr = false;
        self.has_sps = false;
        self.has_pps = false;
        if !keyframe && !self.started {
            return None;
        }
        if keyframe {
            self.started = true;
        }
        Some(DecodedFrame {
            codec: Codec::H264,
            payload: payload_out,
            keyframe,
            time_ms,
        })
    }
}

struct H265Depacketizer {
    payload_type: u8,
    parameters: Vec<Vec<u8>>,
    frame: Vec<u8>,
    has_key: bool,
    has_vps: bool,
    has_sps: bool,
    has_pps: bool,
    started: bool,
    fu: Option<(u8, Vec<u8>)>,
}

impl H265Depacketizer {
    fn new(payload_type: u8, parameters: Vec<Vec<u8>>) -> Self {
        Self {
            payload_type,
            parameters,
            frame: Vec::new(),
            has_key: false,
            has_vps: false,
            has_sps: false,
            has_pps: false,
            started: false,
            fu: None,
        }
    }
    fn add_nal(&mut self, nal: &[u8]) {
        if nal.len() < 2 {
            return;
        }
        let kind = (nal[0] >> 1) & 0x3f;
        match kind {
            32 => {
                self.has_vps = true;
                self.parameters.retain(|item| (item[0] >> 1) & 0x3f != 32);
                self.parameters.push(nal.to_vec());
            }
            33 => {
                self.has_sps = true;
                self.parameters.retain(|item| (item[0] >> 1) & 0x3f != 33);
                self.parameters.push(nal.to_vec());
            }
            34 => {
                self.has_pps = true;
                self.parameters.retain(|item| (item[0] >> 1) & 0x3f != 34);
                self.parameters.push(nal.to_vec());
            }
            _ => {}
        }
        if matches!(kind, 16..=21) {
            self.has_key = true;
        }
        annexb(&mut self.frame, nal);
    }
    fn push(&mut self, rtp: &RtpInfo, time_ms: u64) -> Option<DecodedFrame> {
        if rtp.payload_type != self.payload_type || rtp.payload.len() < 2 {
            return None;
        }
        let payload = rtp.payload;
        let kind = (payload[0] >> 1) & 0x3f;
        match kind {
            0..=47 => self.add_nal(payload),
            48 => {
                let mut offset = 2;
                while offset + 2 <= payload.len() {
                    let size = u16::from_be_bytes([payload[offset], payload[offset + 1]]) as usize;
                    offset += 2;
                    if size < 2 || offset + size > payload.len() {
                        break;
                    }
                    self.add_nal(&payload[offset..offset + size]);
                    offset += size;
                }
            }
            49 => {
                if payload.len() < 4 {
                    return None;
                }
                let fu = payload[2];
                let start = fu & 0x80 != 0;
                let end = fu & 0x40 != 0;
                let nal_type = fu & 0x3f;
                if start {
                    let mut nal = Vec::with_capacity(payload.len());
                    nal.push((payload[0] & 0x81) | (nal_type << 1));
                    nal.push(payload[1]);
                    nal.extend_from_slice(&payload[3..]);
                    if end {
                        self.add_nal(&nal);
                        self.fu = None;
                    } else {
                        self.fu = Some((nal_type, nal));
                    }
                } else if let Some((typ, mut nal)) = self.fu.take() {
                    if typ != nal_type {
                        return None;
                    }
                    nal.extend_from_slice(&payload[3..]);
                    if end {
                        self.add_nal(&nal);
                    } else {
                        self.fu = Some((typ, nal));
                    }
                }
            }
            _ => {}
        }
        if !rtp.marker || self.frame.len() < 4 {
            return None;
        }
        let mut out = Vec::new();
        if self.has_key {
            for parameter in &self.parameters {
                let parameter_kind = (parameter[0] >> 1) & 0x3f;
                let missing = match parameter_kind {
                    32 => !self.has_vps,
                    33 => !self.has_sps,
                    34 => !self.has_pps,
                    _ => false,
                };
                if missing {
                    annexb(&mut out, parameter);
                }
            }
        }
        out.extend_from_slice(&self.frame);
        let keyframe = self.has_key;
        self.frame.clear();
        self.has_key = false;
        self.has_vps = false;
        self.has_sps = false;
        self.has_pps = false;
        if !keyframe && !self.started {
            return None;
        }
        if keyframe {
            self.started = true;
        }
        Some(DecodedFrame {
            codec: Codec::H265,
            payload: out,
            keyframe,
            time_ms,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rtp(payload_type: u8, marker: bool, timestamp: u32, payload: &[u8]) -> Vec<u8> {
        let bytes = timestamp.to_be_bytes();
        let mut packet = vec![0x80, payload_type | if marker { 0x80 } else { 0 }, 0, 1, bytes[0], bytes[1], bytes[2], bytes[3], 0, 0, 0, 0];
        packet.extend_from_slice(payload);
        packet
    }

    #[test]
    fn sdp_parses_h264_parameter_sets_and_audio_control() {
        let sdp = "v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\na=fmtp:96 packetization-mode=1; sprop-parameter-sets=Z0IAH5WoFAFuQA==,aM4G4g==\r\na=control:trackID=0\r\nm=audio 0 RTP/AVP 8\r\na=rtpmap:8 PCMA/8000/1\r\na=control:audio\r\n";
        let track = parse_sdp(sdp, "rtsp://host:554/live/0?token=x").unwrap();
        assert_eq!(track.codec, Codec::H264);
        assert_eq!(track.payload_type, 96);
        assert_eq!(track.parameters.len(), 2);
        assert_eq!(track.audio_control.as_deref(), Some("audio"));
        let audio = track.audio.expect("audio track");
        assert_eq!(audio.payload_type, 8);
        assert_eq!(audio.codec, AudioCodec::Pcma);
        assert_eq!(audio.sample_rate, 8000);
        assert_eq!(resolve_control("rtsp://host:554/live/0?token=x", track.control.as_deref()), "rtsp://host:554/live/0/trackID=0?token=x");
        assert_eq!(setup_url("rtsp://host:554/live/0?token=x", track.control.as_deref()), "rtsp://host:554/live/0/trackID=0");
        assert_eq!(setup_url("rtsp://host:8754/hash/0_1?signid=abc", Some("video")), "rtsp://host:8754/hash/0_1/video");
    }

    #[test]
    fn h264_fu_a_builds_keyframe() {
        let mut depacketizer = H264Depacketizer::new(96, vec![vec![0x67, 1], vec![0x68, 2]]);
        let mut out = Vec::new();
        for (index, piece) in [[0x7c, 0x05], [0x7c, 0x45], [0x7c, 0x85], [0x7c, 0xc5]].iter().enumerate() {
            let mut payload = piece.to_vec();
            payload.extend_from_slice(&[0xaa, 0xbb]);
            let packet = rtp(96, index == 3, 90000, &payload);
            let info = parse_rtp(&packet).unwrap();
            if let Some(frame) = depacketizer.push(&info, 10) {
                out = frame.payload;
            }
        }
        assert!(out.starts_with(&[0, 0, 0, 1, 0x67]));
        assert_eq!(out.windows(2).filter(|window| **window == [0, 0]).count() > 0, true);
    }

    #[test]
    fn h265_ap_builds_keyframe() {
        let mut depacketizer = H265Depacketizer::new(96, vec![vec![0x40, 1], vec![0x42, 2], vec![0x44, 3]]);
        let mut payload = vec![0x60, 0x01];
        let nals: [&[u8]; 2] = [&[0x26, 0x01, 7, 8], &[0x02, 0x01, 9]];
        for nal in nals {
            payload.extend_from_slice(&(nal.len() as u16).to_be_bytes());
            payload.extend_from_slice(&nal);
        }
        let packet = rtp(96, true, 90000, &payload);
        let info = parse_rtp(&packet).unwrap();
        let frame = depacketizer.push(&info, 10).unwrap();
        assert!(frame.keyframe);
        assert!(frame.payload.starts_with(&[0, 0, 0, 1, 0x40]));
    }
}
