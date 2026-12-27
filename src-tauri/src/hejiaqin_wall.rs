//! 和家亲 / 移动爱家 FLV → MPEG-TS 桥接，供九宫格、看板和桌面监控卡片复用现有播放器。
//!
//! 和家亲云返回的是逐设备的 HTTP-FLV（默认 H.265，H.264 也兼容），WebView 不能直接解码。
//! 这里用 reqwest 拉取 FLV，解析视频标签后把 H.265/H.264 访问单元复用成 MPEG-TS，
//! 通过监控会话事件队列送入现有解码播放链路；同时定时调用保活接口维持直播地址有效。

use crate::camera::{queue, ts, Event};
use crate::error::{AppError, Result};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use futures_util::StreamExt;
use std::sync::{
    atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(25);
const MEDIA_IDLE_TIMEOUT: Duration = Duration::from_secs(15);
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(18);
const READ_POLL: Duration = Duration::from_millis(500);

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
    let code = crate::hejiaqin::wall_device_code(did)
        .ok_or_else(|| AppError::new("videoProtocolUnsupported", "和家亲设备标识无效。", false))?;
    let media = tauri::async_runtime::block_on(crate::hejiaqin::live_url_for(code))
        .map_err(|message| AppError::new("videoCloudError", message, true))?;
    if stop.load(Ordering::Acquire) {
        return Ok(());
    }
    play_flv(
        &media.url,
        code,
        tx,
        stop,
        last_frame,
        authenticated,
        started,
    )
}

fn stream_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .build()
            .expect("flv client")
    })
}

fn play_flv(
    url: &str,
    code: &str,
    tx: &queue::Sender,
    stop: &Arc<AtomicBool>,
    last_frame: &Arc<AtomicU64>,
    authenticated: &Arc<AtomicU64>,
    started: Instant,
) -> Result<()> {
    tauri::async_runtime::block_on(async {
        // 和家亲客户端在拉流前会先用 OPTIONS 预请求一次，部分边缘节点依赖这一步。
        let _ = stream_client()
            .request(reqwest::Method::OPTIONS, url)
            .send()
            .await;
        let response = stream_client()
            .get(url)
            .send()
            .await
            .map_err(|_| net_err("无法连接和家亲视频流，请检查网络后重试。"))?;
        if !response.status().is_success() {
            return Err(net_err(format!(
                "和家亲视频服务返回 {}。",
                response.status()
            )));
        }
        authenticated.store(
            (started.elapsed().as_millis() as u64).max(1),
            Ordering::Release,
        );
        let _ = tx.try_send(Event::state("authenticated"));

        let mut stream = response.bytes_stream();
        let mut parser = FlvDemux::default();
        let mut mux = ts::Mux::default();
        let mut last_data = Instant::now();
        let mut last_keepalive = Instant::now();
        let mut first_frame = false;
        let mut frames = Vec::new();
        loop {
            if stop.load(Ordering::Acquire) {
                return Ok(());
            }
            if last_keepalive.elapsed() >= KEEPALIVE_INTERVAL {
                let _ = crate::hejiaqin::keep_live_for(code).await;
                last_keepalive = Instant::now();
            }
            match tokio::time::timeout(READ_POLL, stream.next()).await {
                Ok(Some(Ok(chunk))) => {
                    last_data = Instant::now();
                    parser.feed(&chunk, &mut frames)?;
                    for frame in frames.drain(..) {
                        let bytes = match mux.video(
                            frame.codec,
                            frame.time_ms,
                            &frame.payload,
                            frame.keyframe,
                        ) {
                            Ok(bytes) => bytes,
                            Err(error) => return Err(error),
                        };
                        let event = Event {
                            keyframe: Some(frame.keyframe),
                            media_generation: 1,
                            stream_revision: 1,
                            codec: Some(if frame.codec == 4 { "h264" } else { "hevc" }),
                            data: Some(STANDARD.encode(bytes)),
                            timestamp: Some(frame.time_ms),
                            ..Event::state("media")
                        };
                        match tx.try_send_video(event, false) {
                            Ok(()) => {
                                first_frame = true;
                                last_frame.store(
                                    (started.elapsed().as_millis() as u64).max(1),
                                    Ordering::Release,
                                );
                            }
                            Err(queue::SendError::Disconnected) => return Err(AppError::stale()),
                            Err(queue::SendError::Full) => {
                                mux = ts::Mux::default();
                            }
                            Err(queue::SendError::PlaybackLimited) => {}
                        }
                    }
                }
                Ok(Some(Err(_))) => {
                    return Err(net_err("和家亲实时视频流中断，请稍后重试。"));
                }
                Ok(None) => {
                    return Err(if first_frame {
                        net_err("和家亲实时视频流已断开。")
                    } else {
                        net_err("和家亲视频连接已关闭，没有收到可播放的画面。")
                    });
                }
                Err(_) => {}
            }
            if stop.load(Ordering::Acquire) {
                return Ok(());
            }
            if first_frame && last_data.elapsed() > MEDIA_IDLE_TIMEOUT {
                return Err(AppError::new(
                    "videoFrameTimeout",
                    "和家亲摄像头长时间没有新画面。",
                    true,
                ));
            }
            if !first_frame && started.elapsed() > FIRST_FRAME_TIMEOUT {
                return Err(AppError::new(
                    "videoFrameTimeout",
                    "已连接和家亲摄像头，但没有收到可播放的视频帧。",
                    true,
                ));
            }
        }
    })
}

#[derive(Debug)]
struct DecodedFrame {
    codec: u32,
    time_ms: u64,
    keyframe: bool,
    payload: Vec<u8>,
}

#[derive(Default)]
struct FlvDemux {
    buffer: Vec<u8>,
    header_done: bool,
    codec: Option<u32>,
    nalu_length_size: usize,
    parameter_sets: Vec<Vec<u8>>,
    got_keyframe: bool,
}

impl FlvDemux {
    fn feed(&mut self, data: &[u8], out: &mut Vec<DecodedFrame>) -> Result<()> {
        self.buffer.extend_from_slice(data);
        if !self.header_done {
            if self.buffer.len() < 9 {
                return Ok(());
            }
            if &self.buffer[..3] != b"FLV" {
                return Err(protocol_err("和家亲返回的视频流不是 FLV 格式。"));
            }
            let data_offset = u32::from_be_bytes([
                self.buffer[5],
                self.buffer[6],
                self.buffer[7],
                self.buffer[8],
            ]) as usize;
            if !(9..=4096).contains(&data_offset) {
                return Err(protocol_err("和家亲 FLV 文件头无效。"));
            }
            if self.buffer.len() < data_offset + 4 {
                return Ok(());
            }
            self.buffer.drain(..data_offset + 4);
            self.header_done = true;
        }
        loop {
            if self.buffer.len() < 11 {
                break;
            }
            let tag_type = self.buffer[0];
            let data_size = ((self.buffer[1] as usize) << 16)
                | ((self.buffer[2] as usize) << 8)
                | self.buffer[3] as usize;
            if data_size > 8 * 1024 * 1024 {
                return Err(protocol_err("和家亲 FLV 数据块过大。"));
            }
            let total = 11 + data_size + 4;
            if self.buffer.len() < total {
                break;
            }
            let timestamp = ((self.buffer[4] as u64) << 16)
                | ((self.buffer[5] as u64) << 8)
                | (self.buffer[6] as u64)
                | ((self.buffer[7] as u64) << 24);
            let payload = self.buffer[11..11 + data_size].to_vec();
            self.buffer.drain(..total);
            if tag_type == 9 {
                self.video(&payload, timestamp, out)?;
            }
        }
        Ok(())
    }

    fn video(&mut self, data: &[u8], timestamp: u64, out: &mut Vec<DecodedFrame>) -> Result<()> {
        if data.len() < 2 {
            return Ok(());
        }
        let spec = data[0];
        if spec & 0x80 != 0 {
            // Enhanced RTMP FLV：低 4 位是 PacketType，随后是 FourCC。
            if data.len() < 5 {
                return Ok(());
            }
            let frame_type = (spec >> 4) & 0x07;
            let packet_type = spec & 0x0f;
            let fourcc = &data[1..5];
            let codec = match fourcc {
                b"hvc1" | b"hev1" => 5,
                b"avc1" => 4,
                _ => return Ok(()),
            };
            let payload = &data[5..];
            match packet_type {
                0 => self.config(codec, payload),
                1 => {
                    if payload.len() < 3 {
                        return Ok(());
                    }
                    return self.nalus(codec, frame_type, timestamp, &payload[3..], out);
                }
                3 => return self.nalus(codec, frame_type, timestamp, payload, out),
                _ => {}
            }
            return Ok(());
        }
        let frame_type = (spec >> 4) & 0x07;
        let codec_id = spec & 0x0f;
        let codec = match codec_id {
            7 => 4,
            12 => 5,
            _ => return Ok(()),
        };
        if data.len() < 5 {
            return Ok(());
        }
        let packet_type = data[1];
        match packet_type {
            0 => self.config(codec, &data[5..]),
            1 => return self.nalus(codec, frame_type, timestamp, &data[5..], out),
            _ => {}
        }
        Ok(())
    }

    fn config(&mut self, codec: u32, record: &[u8]) {
        self.codec = Some(codec);
        self.parameter_sets.clear();
        if codec == 5 {
            if record.len() < 23 {
                return;
            }
            self.nalu_length_size = ((record[21] & 0x03) as usize) + 1;
            let arrays = record[22] as usize;
            let mut offset = 23;
            for _ in 0..arrays {
                if offset + 3 > record.len() {
                    break;
                }
                let nal_type = record[offset] & 0x3f;
                let count = u16::from_be_bytes([record[offset + 1], record[offset + 2]]) as usize;
                offset += 3;
                for _ in 0..count {
                    if offset + 2 > record.len() {
                        break;
                    }
                    let len = u16::from_be_bytes([record[offset], record[offset + 1]]) as usize;
                    offset += 2;
                    if offset + len > record.len() {
                        break;
                    }
                    if matches!(nal_type, 32 | 33 | 34) && len > 0 {
                        self.parameter_sets
                            .push(record[offset..offset + len].to_vec());
                    }
                    offset += len;
                }
            }
        } else if codec == 4 {
            if record.len() < 7 {
                return;
            }
            self.nalu_length_size = ((record[4] & 0x03) as usize) + 1;
            let mut offset = 5;
            let sps_count = (record[offset] & 0x1f) as usize;
            offset += 1;
            for _ in 0..sps_count {
                if offset + 2 > record.len() {
                    return;
                }
                let len = u16::from_be_bytes([record[offset], record[offset + 1]]) as usize;
                offset += 2;
                if offset + len > record.len() {
                    return;
                }
                if len > 0 {
                    self.parameter_sets
                        .push(record[offset..offset + len].to_vec());
                }
                offset += len;
            }
            if offset >= record.len() {
                return;
            }
            let pps_count = record[offset] as usize;
            offset += 1;
            for _ in 0..pps_count {
                if offset + 2 > record.len() {
                    return;
                }
                let len = u16::from_be_bytes([record[offset], record[offset + 1]]) as usize;
                offset += 2;
                if offset + len > record.len() {
                    return;
                }
                if len > 0 {
                    self.parameter_sets
                        .push(record[offset..offset + len].to_vec());
                }
                offset += len;
            }
        }
    }

    fn nalus(
        &mut self,
        codec: u32,
        frame_type: u8,
        timestamp: u64,
        payload: &[u8],
        out: &mut Vec<DecodedFrame>,
    ) -> Result<()> {
        let length_size = if matches!(self.nalu_length_size, 3 | 4) {
            self.nalu_length_size
        } else {
            4
        };
        let mut nalus: Vec<&[u8]> = Vec::new();
        let mut offset = 0;
        let mut keyframe = frame_type == 1;
        while offset + length_size < payload.len() {
            let len = match length_size {
                4 => u32::from_be_bytes([
                    payload[offset],
                    payload[offset + 1],
                    payload[offset + 2],
                    payload[offset + 3],
                ]) as usize,
                3 => {
                    ((payload[offset] as usize) << 16)
                        | ((payload[offset + 1] as usize) << 8)
                        | payload[offset + 2] as usize
                }
                _ => 0,
            };
            offset += length_size;
            if len == 0 || offset + len > payload.len() {
                break;
            }
            let nal = &payload[offset..offset + len];
            let nal_type = if codec == 5 {
                (nal[0] >> 1) & 0x3f
            } else {
                nal[0] & 0x1f
            };
            if codec == 5 {
                if matches!(nal_type, 16..=21) {
                    keyframe = true;
                }
                if matches!(nal_type, 32 | 33 | 34) {
                    if !self.parameter_sets.iter().any(|item| item == nal) {
                        self.parameter_sets.push(nal.to_vec());
                    }
                }
            } else if nal_type == 5 {
                keyframe = true;
            }
            nalus.push(nal);
            offset += len;
        }
        if nalus.is_empty() {
            return Ok(());
        }
        if !self.got_keyframe {
            if !keyframe {
                return Ok(());
            }
            self.got_keyframe = true;
        }
        let mut annexb = Vec::new();
        if keyframe {
            for parameter in &self.parameter_sets {
                annexb.extend_from_slice(&[0, 0, 0, 1]);
                annexb.extend_from_slice(parameter);
            }
        }
        for nal in nalus {
            annexb.extend_from_slice(&[0, 0, 0, 1]);
            annexb.extend_from_slice(nal);
        }
        out.push(DecodedFrame {
            codec,
            time_ms: timestamp,
            keyframe,
            payload: annexb,
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flv_tag(tag_type: u8, timestamp: u32, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.push(tag_type);
        out.push(((data.len() >> 16) & 0xff) as u8);
        out.push(((data.len() >> 8) & 0xff) as u8);
        out.push((data.len() & 0xff) as u8);
        out.push(((timestamp >> 16) & 0xff) as u8);
        out.push(((timestamp >> 8) & 0xff) as u8);
        out.push((timestamp & 0xff) as u8);
        out.push(((timestamp >> 24) & 0xff) as u8);
        out.extend_from_slice(&[0, 0, 0]);
        out.extend_from_slice(data);
        out.extend_from_slice(&[0, 0, 0, 0]);
        out
    }

    #[test]
    fn parses_hevc_config_and_keyframe_into_annexb() {
        let vps = vec![0x40, 0x01, 0x0c, 0x01];
        let mut record = vec![1, 1, 0, 0, 0];
        record.extend_from_slice(&[0; 16]);
        record.push(0x03); // lengthSizeMinusOne = 3 → 4 字节
        record.push(1); // numOfArrays
        record.push(0x20 | 32); // VPS
        record.extend_from_slice(&[0, 1]);
        record.extend_from_slice(&(vps.len() as u16).to_be_bytes());
        record.extend_from_slice(&vps);

        let mut config_tag = vec![0x1c, 0, 0, 0, 0];
        config_tag.extend_from_slice(&record);

        let idr = vec![0x26, 0x01, 0xaf, 0x08];
        let mut frame_tag = vec![0x1c, 1, 0, 0, 0];
        frame_tag.extend_from_slice(&(idr.len() as u32).to_be_bytes());
        frame_tag.extend_from_slice(&idr);

        let mut flv = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00".to_vec();
        flv.extend_from_slice(&flv_tag(9, 0, &config_tag));
        flv.extend_from_slice(&flv_tag(9, 40, &frame_tag));

        let mut demux = FlvDemux::default();
        let mut frames = Vec::new();
        demux.feed(&flv, &mut frames).unwrap();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].codec, 5);
        assert_eq!(frames[0].time_ms, 40);
        assert!(frames[0].keyframe);
        assert!(frames[0]
            .payload
            .starts_with(&[0, 0, 0, 1, 0x40, 0x01, 0x0c, 0x01]));
        assert!(frames[0]
            .payload
            .windows(4)
            .any(|window| window == &[0x26, 0x01, 0xaf, 0x08]));
    }

    #[test]
    fn drops_leading_non_keyframe_until_first_idr() {
        let mut demux = FlvDemux::default();
        demux.header_done = true;
        demux.codec = Some(5);
        demux.nalu_length_size = 4;
        let mut frame_tag = vec![0x2c, 1, 0, 0, 0]; // inter frame
        let nalu = vec![0x02, 0x01, 0xaa];
        frame_tag.extend_from_slice(&(nalu.len() as u32).to_be_bytes());
        frame_tag.extend_from_slice(&nalu);
        let mut flv = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00".to_vec();
        flv.extend_from_slice(&flv_tag(9, 10, &frame_tag));
        let mut frames = Vec::new();
        demux.feed(&flv, &mut frames).unwrap();
        assert!(frames.is_empty());
    }
}
