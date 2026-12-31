//! 第三方智能 · 小翼管家 / 天翼看家云账号接入。
//!
//! 协议迁移自开源项目 iptv-compose（ehome.21cn.com 客户端接口）：
//! 新接口使用 XXTEA 加密业务参数 + HmacSHA256 签名，部分老设备走
//! AES-256-CBC 旧接口。账号令牌只保存在本机应用数据目录，摄像头密码/令牌
//! 不会下发到前端。

use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, BlockEncryptMut, KeyIvInit};
use base64::Engine as _;
use rand::Rng;
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::models::{Device, Home, Room};
use std::collections::HashMap;
use sha1::{Digest as _, Sha1};
use std::{
    sync::{Arc, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Mutex;

const API_BASE: &str = "https://ehome.21cn.com";
const APP_KEY: &str = "8135869954";
const SECRET: &str = "nrojDbprTLk0CFE3tiZwWHC1XsQgawf7";
const AES_IV: &str = "tiZwWHC1XsQgawf7";
const API_VERSION: &str = "v1.1";
const CLIENT_TYPE: &str = "3";
const OLD_VERSION: &str = "1.0";
const OLD_CLIENT_TYPE: &str = "2000";
const ACCOUNT_FILE: &str = "xiaoyi-account-v1.json";
const CHANGE_EVENT: &str = "xiaoyi-changed";
const PENDING_TTL_SECONDS: i64 = 300;
pub const WALL_HOME_ID: &str = "xiaoyi-home";
pub const WALL_DID_PREFIX: &str = "xiaoyi:";
pub const WALL_MODEL: &str = "小翼管家";

static INSTANCE: OnceLock<Arc<XiaoyiState>> = OnceLock::new();

pub fn instance() -> Option<Arc<XiaoyiState>> {
    INSTANCE.get().cloned()
}

pub fn is_wall_did(did: &str) -> bool {
    did.starts_with(WALL_DID_PREFIX) && did.len() > WALL_DID_PREFIX.len()
}

pub fn wall_did(device_id: &str) -> String {
    format!("{}{}", WALL_DID_PREFIX, device_id)
}

pub fn wall_device_code(did: &str) -> Option<&str> {
    did.strip_prefix(WALL_DID_PREFIX).filter(|value| !value.is_empty())
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    token: String,
    mobile: String,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XiaoyiDeviceView {
    pub id: String,
    pub name: String,
    pub category_label: String,
    pub model: String,
    pub online: bool,
    pub firmware: String,
    pub ptz: bool,
    pub legacy: bool,
    pub cloud_active: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XiaoyiSnapshot {
    pub logged_in: bool,
    pub account: Option<String>,
    pub connected: bool,
    pub loading: bool,
    pub error: Option<String>,
    pub devices: Vec<XiaoyiDeviceView>,
    pub qr_image: Option<String>,
    pub qr_expired: bool,
    pub sms_sent: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XiaoyiQrPoll {
    pub status: String,
    pub error: Option<String>,
    pub snapshot: XiaoyiSnapshot,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XiaoyiMediaUrl {
    pub url: String,
    pub quality: String,
}

#[derive(Clone)]
struct StoredDevice {
    view: XiaoyiDeviceView,
    raw: Value,
}

#[derive(Clone)]
struct PendingQr {
    uuid: String,
    encry_uuid: String,
    expires_at: i64,
}

struct Inner {
    account: Option<Account>,
    devices: Vec<StoredDevice>,
    connected: bool,
    loading: bool,
    error: Option<String>,
    qr_image: Option<String>,
    qr_expired: bool,
    pending_qr: Option<PendingQr>,
    sms_sent: bool,
}

pub struct XiaoyiState {
    inner: Mutex<Inner>,
}

impl Inner {
    fn snapshot(&self) -> XiaoyiSnapshot {
        let pending_qr = self.pending_qr.as_ref().is_some_and(|qr| qr.expires_at > now());
        XiaoyiSnapshot {
            logged_in: self.account.is_some(),
            account: self.account.as_ref().map(|account| {
                let masked = mask_mobile(&account.mobile);
                match account.name.as_deref().filter(|name| !name.is_empty()) {
                    Some(name) if name != account.mobile => format!("{name}（{masked}）"),
                    _ => masked,
                }
            }),
            connected: self.connected,
            loading: self.loading,
            error: self.error.clone(),
            devices: if self.account.is_some() {
                self.devices.iter().map(|device| device.view.clone()).collect()
            } else {
                Vec::new()
            },
            qr_image: if self.account.is_none() && pending_qr { self.qr_image.clone() } else { None },
            qr_expired: self.account.is_none() && self.qr_expired,
            sms_sent: self.account.is_none() && self.sms_sent,
        }
    }
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(25))
            .build()
            .expect("http client")
    })
}

fn mask_mobile(mobile: &str) -> String {
    let chars: Vec<char> = mobile.chars().collect();
    if chars.len() == 11 && chars.iter().all(|c| c.is_ascii_digit()) {
        format!("{}{}{}", chars[..3].iter().collect::<String>(), "****", chars[7..].iter().collect::<String>())
    } else if chars.len() > 4 {
        format!("{}****{}", chars[..2].iter().collect::<String>(), chars[chars.len() - 2..].iter().collect::<String>())
    } else {
        mobile.to_string()
    }
}

fn account_path() -> Option<std::path::PathBuf> {
    crate::app_settings::directory().ok().map(|dir| dir.join(ACCOUNT_FILE))
}

fn load_account() -> Option<Account> {
    let path = account_path()?;
    crate::secret_store::load_json(&path)
}

fn save_account(account: &Account) {
    if let Some(path) = account_path() {
        let _ = crate::secret_store::save_json(&path, account);
    }
}

/// 删除落盘的账号文件。失败必须让调用方知道：删不掉却显示「已退出」，
/// 重启后凭据还在、又自动登录回来，用户会以为登出没生效。
fn clear_account() -> std::result::Result<(), String> {
    let Some(path) = account_path() else {
        return Ok(());
    };
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

fn emit(app: &AppHandle) {
    let _ = app.emit(CHANGE_EVENT, json!({}));
}

// ---------------------------------------------------------------------------
// 加密工具（与原客户端 / iptv-compose 一致）
// ---------------------------------------------------------------------------

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn hex_decode(input: &str) -> Result<Vec<u8>, String> {
    let text = input.trim();
    if text.len() % 2 != 0 || !text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("无效的十六进制数据。".into());
    }
    let mut out = Vec::with_capacity(text.len() / 2);
    for pair in text.as_bytes().chunks(2) {
        let high = (pair[0] as char).to_digit(16).ok_or_else(|| "无效的十六进制数据。".to_string())?;
        let low = (pair[1] as char).to_digit(16).ok_or_else(|| "无效的十六进制数据。".to_string())?;
        out.push(((high << 4) | low) as u8);
    }
    Ok(out)
}

fn sha1_hex(text: &str) -> String {
    hex_encode(&Sha1::digest(text.as_bytes()))
}

fn hmac_sha256_hex(data: &str, key: &str, upper: bool) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, key.as_bytes());
    let tag = hmac::sign(&key, data.as_bytes());
    let hex = hex_encode(tag.as_ref());
    if upper { hex.to_ascii_uppercase() } else { hex }
}

const DELTA: u32 = 0x9E37_79B9;

fn to_words(data: &[u8], include_length: bool) -> Vec<u32> {
    let n = (data.len() + 3) / 4;
    let mut words = vec![0u32; if include_length { n + 1 } else { n }];
    for (index, byte) in data.iter().enumerate() {
        words[index / 4] |= (*byte as u32) << ((index % 4) * 8);
    }
    if include_length {
        words[n] = data.len() as u32;
    }
    words
}

fn from_words(words: &[u32], include_length: bool) -> Result<Vec<u8>, String> {
    let max_length = words.len() * 4;
    let length = if include_length {
        let raw = *words.last().ok_or_else(|| "XXTEA 数据为空。".to_string())? as usize;
        if raw > max_length {
            return Err("XXTEA 数据长度无效。".into());
        }
        raw
    } else {
        max_length
    };
    let mut out = Vec::with_capacity(length);
    for index in 0..length {
        out.push((words[index / 4] >> ((index % 4) * 8)) as u8);
    }
    Ok(out)
}

fn key_words(key: &[u8]) -> [u32; 4] {
    let words = to_words(key, false);
    let mut out = [0u32; 4];
    for (index, word) in words.into_iter().take(4).enumerate() {
        out[index] = word;
    }
    out
}

fn xxtea_encrypt(data: &[u8], key: &[u8]) -> Vec<u8> {
    if data.is_empty() {
        return Vec::new();
    }
    let mut v = to_words(data, true);
    let k = key_words(key);
    let n = v.len() - 1;
    let mut z = v[n];
    let mut sum: u32 = 0;
    let rounds = 6 + 52 / (n as u32 + 1);
    for _ in 0..rounds {
        sum = sum.wrapping_add(DELTA);
        let e = (sum >> 2) & 3;
        for p in 0..n {
            let y = v[p + 1];
            let mix = ((z >> 5) ^ (y << 2))
                .wrapping_add((y >> 3) ^ (z << 4))
                ^ (sum ^ y).wrapping_add(k[((p as u32) & 3 ^ e) as usize] ^ z);
            v[p] = v[p].wrapping_add(mix);
            z = v[p];
        }
        let y = v[0];
        let mix = ((z >> 5) ^ (y << 2))
            .wrapping_add((y >> 3) ^ (z << 4))
            ^ (sum ^ y).wrapping_add(k[((n as u32) & 3 ^ e) as usize] ^ z);
        v[n] = v[n].wrapping_add(mix);
        z = v[n];
    }
    from_words(&v, false).unwrap_or_default()
}

fn xxtea_decrypt(data: &[u8], key: &[u8]) -> Result<Vec<u8>, String> {
    if data.is_empty() {
        return Ok(Vec::new());
    }
    if data.len() < 8 || data.len() % 4 != 0 {
        return Err("XXTEA 数据过短。".into());
    }
    let mut v = to_words(data, false);
    let k = key_words(key);
    let n = v.len() - 1;
    let mut y = v[0];
    let rounds = 6 + 52 / (n as u32 + 1);
    let mut sum = DELTA.wrapping_mul(rounds);
    while sum != 0 {
        let e = (sum >> 2) & 3;
        for p in (1..=n).rev() {
            let z = v[p - 1];
            let mix = ((z >> 5) ^ (y << 2))
                .wrapping_add((y >> 3) ^ (z << 4))
                ^ (sum ^ y).wrapping_add(k[((p as u32) & 3 ^ e) as usize] ^ z);
            v[p] = v[p].wrapping_sub(mix);
            y = v[p];
        }
        let z = v[n];
        let mix = ((z >> 5) ^ (y << 2))
            .wrapping_add((y >> 3) ^ (z << 4))
            ^ (sum ^ y).wrapping_add(k[e as usize] ^ z);
        v[0] = v[0].wrapping_sub(mix);
        y = v[0];
        sum = sum.wrapping_sub(DELTA);
    }
    from_words(&v, true)
}

fn xxtea_encrypt_string(text: &str) -> String {
    hex_encode(&xxtea_encrypt(text.as_bytes(), SECRET.as_bytes()))
}

fn xxtea_decrypt_string(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    let bytes = if trimmed.len() % 2 == 0 && trimmed.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        hex_decode(trimmed)?
    } else {
        base64::engine::general_purpose::STANDARD
            .decode(trimmed)
            .map_err(|_| "令牌解码失败。".to_string())?
    };
    let plain = xxtea_decrypt(&bytes, SECRET.as_bytes())?;
    String::from_utf8(plain).map_err(|_| "令牌解码失败。".to_string())
}

fn decrypt_token(raw: &str) -> String {
    if raw.trim().is_empty() {
        return raw.to_string();
    }
    match xxtea_decrypt_string(raw) {
        Ok(plain) if !plain.is_empty() && !plain.chars().any(|ch| (ch as u32) < 0x20 || ch == '\u{7f}') => plain,
        _ => raw.to_string(),
    }
}

type Aes256CbcEnc = cbc::Encryptor<aes::Aes256>;
type Aes256CbcDec = cbc::Decryptor<aes::Aes256>;

fn aes_encrypt_hex(text: &str) -> Result<String, String> {
    let encryptor = Aes256CbcEnc::new_from_slices(SECRET.as_bytes(), AES_IV.as_bytes())
        .map_err(|_| "加密初始化失败。".to_string())?;
    let encrypted = encryptor.encrypt_padded_vec_mut::<Pkcs7>(text.as_bytes());
    Ok(hex_encode(&encrypted))
}

fn aes_decrypt_hex(input: &str) -> Result<String, String> {
    let data = hex_decode(input)?;
    let decryptor = Aes256CbcDec::new_from_slices(SECRET.as_bytes(), AES_IV.as_bytes())
        .map_err(|_| "解密初始化失败。".to_string())?;
    let plain = decryptor
        .decrypt_padded_vec_mut::<Pkcs7>(&data)
        .map_err(|_| "解密失败。".to_string())?;
    String::from_utf8(plain).map_err(|_| "解密失败。".to_string())
}

// ---------------------------------------------------------------------------
// API 请求
// ---------------------------------------------------------------------------

fn json_int(value: &Value, key: &str) -> Option<i64> {
    let raw = value.get(key)?;
    raw.as_i64().or_else(|| raw.as_str().and_then(|text| text.trim().parse().ok()))
}

fn json_str(value: &Value, key: &str) -> Option<String> {
    let raw = value.get(key)?;
    let text = raw.as_str()?.trim();
    if text.is_empty() || text == "null" { None } else { Some(text.to_string()) }
}

/// 天翼看家批量状态接口返回的 `status` 是数字（1 在线 / 0 离线），
/// 旧接口也可能返回数字字符串，这两种形式都要识别。
fn device_status_online(value: &Value) -> Option<bool> {
    match json_int(value, "status")? {
        1 => Some(true),
        0 => Some(false),
        _ => None,
    }
}

fn response_code(value: &Value) -> i64 {
    json_int(value, "result").or_else(|| json_int(value, "code")).unwrap_or(-1)
}

fn response_message(value: &Value) -> String {
    json_str(value, "msg")
        .or_else(|| json_str(value, "MSG"))
        .or_else(|| json_str(value, "message"))
        .unwrap_or_default()
}

fn new_form(params: &[(&str, String)]) -> Vec<(String, String)> {
    let mut map: Vec<(String, String)> = vec![
        ("appVersion".into(), String::new()),
        ("osVersion".into(), "33".into()),
        ("mobileBrand".into(), "Xiaomi".into()),
        ("mobileModel".into(), "2211133C".into()),
        ("timestamp".into(), SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0).to_string()),
    ];
    for (key, value) in params {
        map.push(((*key).to_string(), value.clone()));
    }
    let plain = map.iter().map(|(key, value)| format!("{key}={value}")).collect::<Vec<_>>().join("&");
    let encrypted = xxtea_encrypt_string(&plain);
    let signature = hmac_sha256_hex(
        &format!("{encrypted}{APP_KEY}{API_VERSION}{CLIENT_TYPE}"),
        SECRET,
        true,
    );
    vec![
        ("signature".into(), signature),
        ("params".into(), encrypted),
        ("appId".into(), APP_KEY.into()),
        ("version".into(), API_VERSION.into()),
        ("clientType".into(), CLIENT_TYPE.into()),
    ]
}

fn legacy_form(method: &str, data: &str, token: &str) -> Result<Vec<(String, String)>, String> {
    let ts = now();
    let nonce = rand::thread_rng().gen_range(1_000_000_000_000_000u64..10_000_000_000_000_000u64).to_string();
    let encrypted = aes_encrypt_hex(&format!("accessToken={token}&data={data}"))?;
    let to_sign = format!(
        "appKey{APP_KEY}clientType{OLD_CLIENT_TYPE}method{method}nonce{nonce}params{encrypted}timestamp{ts}version{OLD_VERSION}"
    );
    let signature = hmac_sha256_hex(&to_sign, SECRET, false);
    Ok(vec![
        ("method".into(), method.into()),
        ("appKey".into(), APP_KEY.into()),
        ("clientType".into(), OLD_CLIENT_TYPE.into()),
        ("version".into(), OLD_VERSION.into()),
        ("timestamp".into(), ts.to_string()),
        ("nonce".into(), nonce),
        ("signature".into(), signature),
        ("params".into(), encrypted),
    ])
}

async fn post_form(path: &str, fields: Vec<(String, String)>) -> Result<Value, String> {
    let response = http()
        .post(format!("{API_BASE}{path}"))
        .header("User-Agent", "okhttp/4.12.0")
        .form(&fields)
        .send()
        .await
        .map_err(|_| "连接天翼看家服务失败，请检查网络后重试。".to_string())?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("天翼看家服务返回异常（HTTP {}）。", status.as_u16()));
    }
    serde_json::from_str::<Value>(&body).map_err(|_| "天翼看家服务返回数据格式异常。".to_string())
}

async fn post_new(path: &str, params: &[(&str, String)]) -> Result<Value, String> {
    post_form(path, new_form(params)).await
}

async fn post_legacy(path: &str, token: &str, data: &str) -> Result<Value, String> {
    let method = path.rsplit('/').next().unwrap_or(path);
    post_form(path, legacy_form(method, data, token)?).await
}

// ---------------------------------------------------------------------------
// 业务接口
// ---------------------------------------------------------------------------

fn token_from(root: &Value) -> Option<String> {
    let raw = root
        .get("data")
        .and_then(|data| json_str(data, "accessToken").or_else(|| json_str(data, "token")))
        .or_else(|| json_str(root, "accessToken"))
        .or_else(|| json_str(root, "token"))?;
    let token = decrypt_token(&raw);
    if token.is_empty() { None } else { Some(token) }
}

async fn get_qr_code() -> Result<(String, String, String), String> {
    let root = post_new("/gw/accountservice/getQrCodeImage", &[("size", "370".into())]).await?;
    let uuid = json_str(&root, "uuid").ok_or_else(|| {
        let message = response_message(&root);
        if message.is_empty() { "获取登录二维码失败。".to_string() } else { message }
    })?;
    let encry_uuid = json_str(&root, "encryuuid").ok_or_else(|| "获取登录二维码失败。".to_string())?;
    let image = json_str(&root, "qrCodeImage").ok_or_else(|| "获取登录二维码失败。".to_string())?;
    let image = if image.starts_with("data:") {
        image
    } else {
        format!("data:image/png;base64,{image}")
    };
    Ok((uuid, encry_uuid, image))
}

async fn send_login_code(mobile: &str) -> Result<(), String> {
    let root = post_new("/gw/accountservice/sendLoginCode", &[("mobile", mobile.to_string())]).await?;
    let code = response_code(&root);
    if code == 0 {
        return Ok(());
    }
    let message = response_message(&root);
    let text = if message.is_empty() { "发送验证码失败，请稍后重试。".to_string() } else { format!("{message}（{code}）") };
    Err(text)
}

async fn sms_login(mobile: &str, sms_code: &str) -> Result<String, String> {
    let root = post_new(
        "/gw/accountservice/smsLoginSubmit",
        &[("mobile", mobile.to_string()), ("smsCode", sms_code.to_string())],
    )
    .await?;
    let code = response_code(&root);
    if let Some(token) = token_from(&root) {
        if code == 0 {
            return Ok(token);
        }
    }
    let message = response_message(&root);
    if code == 50051 {
        return Err("验证码不正确或已过期，请重新获取后重试。".into());
    }
    let text = if message.is_empty() { format!("登录失败（{code}），请稍后重试。") } else { format!("{message}（{code}）") };
    Err(text)
}

async fn get_user_info(token: &str) -> Option<String> {
    let root = post_new("/gw/accountservice/getUserInfo", &[("accessToken", token.to_string())]).await.ok()?;
    if response_code(&root) != 0 {
        return None;
    }
    json_str(&root, "mobileName")
        .or_else(|| root.get("data").and_then(|data| json_str(data, "mobileName")))
        .filter(|name| !name.is_empty())
}

async fn device_list(token: &str, legacy: bool) -> Result<Vec<Value>, String> {
    let root = if legacy {
        post_legacy("/app2/ehome/device/e_getDeviceList", token, "").await?
    } else {
        post_new("/app/share/device/getDeviceList", &[("accessToken", token.to_string())]).await?
    };
    let code = response_code(&root);
    let devices = root
        .get("data")
        .and_then(|data| data.as_array())
        .cloned()
        .unwrap_or_default();
    crate::third_party_log(
        "xiaoyi",
        &format!(
            "deviceList legacy={legacy} code={code} msg={} count={} top=[{}] item=[{}]",
            response_message(&root),
            devices.len(),
            root.as_object()
                .map(|map| map.keys().cloned().collect::<Vec<_>>().join(","))
                .unwrap_or_default(),
            devices
                .first()
                .and_then(|item| item.as_object())
                .map(|map| map.keys().cloned().collect::<Vec<_>>().join(","))
                .unwrap_or_default(),
        ),
    );
    if devices.is_empty() && code != 0 {
        let message = response_message(&root);
        return Err(if message.is_empty() { format!("读取设备列表失败（{code}）。") } else { message });
    }
    Ok(devices)
}

async fn device_statuses(token: &str, codes: &[String]) -> Vec<(String, bool)> {
    if codes.is_empty() {
        return Vec::new();
    }
    let data = json!({ "uid": codes.join(",") }).to_string();
    let Ok(root) = post_legacy("/app2/ehome/device/batchGetDeviceStatus", token, &data).await else {
        return Vec::new();
    };
    root.get("data")
        .and_then(|data| data.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let uid = json_str(item, "uid")?;
                    Some((uid, device_status_online(item)?))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn device_view(raw: &Value, legacy: bool) -> Option<XiaoyiDeviceView> {
    let id = json_str(raw, "deviceCode")?;
    let name = json_str(raw, "cameraNickName")
        .or_else(|| json_str(raw, "cameraTypeName"))
        .unwrap_or_else(|| id.clone());
    let category_label = json_str(raw, "cameraTypeName").unwrap_or_else(|| "天翼看家摄像头".into());
    let model = json_str(raw, "cameraType")
        .or_else(|| json_str(raw, "unitCameraType"))
        .or_else(|| raw.get("featureSet").and_then(|feature| json_str(feature, "deviceModel")))
        .unwrap_or_else(|| "天翼看家摄像头".into());
    let status = json_int(raw, "deviceStatus").or_else(|| json_int(raw, "status"));
    let ptz = raw
        .get("featureSet")
        .and_then(|feature| json_int(feature, "ptzFlag"))
        .map(|flag| flag == 1)
        .unwrap_or_else(|| json_str(raw, "unitCameraType").is_some());
    let firmware = raw
        .get("featureSet")
        .and_then(|feature| json_str(feature, "deviceVersion"))
        .or_else(|| json_str(raw, "isNewFwver"))
        .unwrap_or_default();
    Some(XiaoyiDeviceView {
        id,
        name,
        category_label,
        model,
        online: status == Some(1),
        firmware,
        ptz,
        legacy,
        cloud_active: json_int(raw, "cloudActiveStatus").unwrap_or(0) == 1,
    })
}

async fn fetch_devices(token: &str) -> Result<Vec<StoredDevice>, String> {
    let (new_result, old_result) = tokio::join!(device_list(token, false), device_list(token, true));
    let mut devices: Vec<StoredDevice> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut errors = Vec::new();
    for (legacy, result) in [(false, new_result), (true, old_result)] {
        match result {
            Ok(list) => {
                for raw in list {
                    let Some(view) = device_view(&raw, legacy) else { continue };
                    if !seen.insert(view.id.clone()) {
                        continue;
                    }
                    devices.push(StoredDevice { view, raw });
                }
            }
            Err(message) => errors.push(message),
        }
    }
    if devices.is_empty() && errors.len() == 2 {
        return Err(errors.into_iter().next().unwrap_or_else(|| "读取设备列表失败。".into()));
    }
    let codes: Vec<String> = devices.iter().map(|device| device.view.id.clone()).collect();
    let statuses = device_statuses(token, &codes).await;
    if !statuses.is_empty() {
        let map: std::collections::HashMap<String, bool> = statuses.into_iter().collect();
        for device in &mut devices {
            if let Some(online) = map.get(&device.view.id) {
                device.view.online = *online;
            }
        }
    }
    Ok(devices)
}

async fn reload_devices(app: &AppHandle, state: &Arc<XiaoyiState>) {
    let token = match state.inner.lock().await.account.clone() {
        Some(account) => account.token,
        None => return,
    };
    {
        let mut inner = state.inner.lock().await;
        if inner.account.is_none() {
            return;
        }
        inner.loading = true;
        inner.error = None;
    }
    emit(app);
    let result = fetch_devices(&token).await;
    {
        let mut inner = state.inner.lock().await;
        inner.loading = false;
        if inner.account.is_none() {
            return;
        }
        match result {
            Ok(devices) => {
                inner.devices = devices;
                inner.connected = true;
                inner.error = None;
            }
            Err(message) => {
                inner.connected = false;
                inner.error = Some(message);
            }
        }
    }
    emit(app);
}

async fn finish_login(app: &AppHandle, state: &Arc<XiaoyiState>, token: String, mobile_hint: Option<String>) {
    let stored_mobile = state.inner.lock().await.account.as_ref().map(|account| account.mobile.clone());
    let mobile = mobile_hint
        .filter(|value| !value.is_empty())
        .or(stored_mobile)
        .unwrap_or_default();
    let name = get_user_info(&token).await;
    let account = Account { token: token.clone(), mobile: mobile.clone(), name };
    save_account(&account);
    {
        let mut inner = state.inner.lock().await;
        inner.account = Some(account);
        inner.devices.clear();
        inner.connected = false;
        inner.loading = false;
        inner.error = None;
        inner.qr_image = None;
        inner.qr_expired = false;
        inner.pending_qr = None;
        inner.sms_sent = false;
    }
    reload_devices(app, state).await;
}

// ---------------------------------------------------------------------------
// Tauri 命令
// ---------------------------------------------------------------------------

pub fn install(app: &AppHandle) {
    let state = Arc::new(XiaoyiState {
        inner: Mutex::new(Inner {
            account: load_account(),
            devices: Vec::new(),
            connected: false,
            loading: false,
            error: None,
            qr_image: None,
            qr_expired: false,
            pending_qr: None,
            sms_sent: false,
        }),
    });
    let _ = INSTANCE.set(state.clone());
    app.manage(state);
}

/// 将已登录的小翼管家摄像头映射为九宫格/看板可用的虚拟摄像头。
pub async fn wall_household() -> Option<crate::monitor_catalog::Household> {
    let state = instance()?;
    let inner = state.inner.lock().await;
    if inner.account.is_none() || inner.devices.is_empty() {
        return None;
    }
    let devices = inner
        .devices
        .iter()
        .map(|entry| {
            let view = &entry.view;
            Device {
                did: wall_did(&view.id),
                name: view.name.clone(),
                model: WALL_MODEL.into(),
                online: view.online,
                partner_id: None,
                firmware_version: Some(view.firmware.clone()),
                plugin_version: None,
                hidden_on_home: false,
                split_display_available: false,
                shared_read_only: false,
                room_id: "xiaoyi".into(),
                room_name: "天翼看家".into(),
                icon: None,
                custom_icon: None,
                product_icon: None,
                spec_type: Some("urn:miot-spec-v2:device:camera:0000A01C:xiaoyi:1".into()),
                unsupported_reason: None,
                control_group: None,
                control_group_name: None,
                control_service_id: None,
                group_members: None,
                split_route: None,
            }
        })
        .collect::<Vec<_>>();
    if devices.is_empty() {
        return None;
    }
    Some(crate::monitor_catalog::Household {
        home: Home {
            id: WALL_HOME_ID.into(),
            name: "小翼管家".into(),
            owner_id: "xiaoyi".into(),
            rooms: vec![Room { id: "xiaoyi".into(), name: "天翼看家".into() }],
            shared: false,
            room_devices: HashMap::new(),
        },
        devices,
        excluded_device_ids: Vec::new(),
        error: None,
    })
}

#[tauri::command]
pub async fn xiaoyi_snapshot(state: tauri::State<'_, Arc<XiaoyiState>>) -> Result<XiaoyiSnapshot, String> {
    let state: Arc<XiaoyiState> = state.inner().clone();
    let snapshot = state.inner.lock().await.snapshot();
    Ok(snapshot)
}

#[tauri::command]
pub async fn xiaoyi_refresh(app: AppHandle, state: tauri::State<'_, Arc<XiaoyiState>>) -> Result<XiaoyiSnapshot, String> {
    let state: Arc<XiaoyiState> = state.inner().clone();
    if state.inner.lock().await.account.is_none() {
        return Err("请先登录小翼管家账号。".into());
    }
    reload_devices(&app, &state).await;
    {
        let snapshot = state.inner.lock().await.snapshot();
        Ok(snapshot)
    }
}

#[tauri::command]
pub async fn xiaoyi_send_code(
    app: AppHandle,
    state: tauri::State<'_, Arc<XiaoyiState>>,
    mobile: String,
) -> Result<XiaoyiSnapshot, String> {
    let state: Arc<XiaoyiState> = state.inner().clone();
    let mobile = mobile.trim().to_string();
    if mobile.len() != 11 || !mobile.chars().all(|ch| ch.is_ascii_digit()) {
        return Err("请输入正确的 11 位手机号。".into());
    }
    send_login_code(&mobile).await?;
    {
        let mut inner = state.inner.lock().await;
        inner.sms_sent = true;
        inner.error = None;
    }
    emit(&app);
    {
        let snapshot = state.inner.lock().await.snapshot();
        Ok(snapshot)
    }
}

#[tauri::command]
pub async fn xiaoyi_login(
    app: AppHandle,
    state: tauri::State<'_, Arc<XiaoyiState>>,
    mobile: String,
    code: String,
) -> Result<XiaoyiSnapshot, String> {
    let state: Arc<XiaoyiState> = state.inner().clone();
    let mobile = mobile.trim().to_string();
    let code = code.trim().to_string();
    if mobile.len() != 11 || !mobile.chars().all(|ch| ch.is_ascii_digit()) {
        return Err("请输入正确的 11 位手机号。".into());
    }
    if code.is_empty() {
        return Err("请输入短信验证码。".into());
    }
    let token = sms_login(&mobile, &code).await?;
    finish_login(&app, &state, token, Some(mobile)).await;
    {
        let snapshot = state.inner.lock().await.snapshot();
        Ok(snapshot)
    }
}

#[tauri::command]
pub async fn xiaoyi_qr_start(app: AppHandle, state: tauri::State<'_, Arc<XiaoyiState>>) -> Result<XiaoyiSnapshot, String> {
    let state: Arc<XiaoyiState> = state.inner().clone();
    let (uuid, encry_uuid, image) = get_qr_code().await?;
    {
        let mut inner = state.inner.lock().await;
        inner.qr_image = Some(image);
        inner.qr_expired = false;
        inner.pending_qr = Some(PendingQr { uuid, encry_uuid, expires_at: now() + PENDING_TTL_SECONDS });
        inner.error = None;
    }
    emit(&app);
    {
        let snapshot = state.inner.lock().await.snapshot();
        Ok(snapshot)
    }
}

#[tauri::command]
pub async fn xiaoyi_qr_poll(app: AppHandle, state: tauri::State<'_, Arc<XiaoyiState>>) -> Result<XiaoyiQrPoll, String> {
    let state: Arc<XiaoyiState> = state.inner().clone();
    if state.inner.lock().await.account.is_some() {
        let snapshot = state.inner.lock().await.snapshot();
        return Ok(XiaoyiQrPoll { status: "success".into(), error: None, snapshot });
    }
    let pending = state.inner.lock().await.pending_qr.clone();
    let Some(pending) = pending else {
        let mut inner = state.inner.lock().await;
        inner.qr_expired = true;
        return Ok(XiaoyiQrPoll {
            status: "expired".into(),
            error: Some("二维码已失效，请刷新。".into()),
            snapshot: inner.snapshot(),
        });
    };
    if pending.expires_at <= now() {
        let mut inner = state.inner.lock().await;
        inner.qr_expired = true;
        inner.pending_qr = None;
        return Ok(XiaoyiQrPoll {
            status: "expired".into(),
            error: Some("二维码已失效，请刷新。".into()),
            snapshot: inner.snapshot(),
        });
    }
    let root = post_new(
        "/gw/accountservice/qrLoginSubmit",
        &[("uuid", pending.uuid.clone()), ("encryuuid", pending.encry_uuid.clone())],
    )
    .await?;
    let code = response_code(&root);
    if let Some(token) = token_from(&root) {
        if code == 0 {
            finish_login(&app, &state, token, None).await;
            return Ok(XiaoyiQrPoll {
                status: "success".into(),
                error: None,
                snapshot: state.inner.lock().await.snapshot(),
            });
        }
    }
    if code == 50021 || code == 50022 {
        let mut inner = state.inner.lock().await;
        inner.qr_expired = true;
        inner.pending_qr = None;
        return Ok(XiaoyiQrPoll {
            status: "expired".into(),
            error: Some("二维码已失效，请刷新。".into()),
            snapshot: inner.snapshot(),
        });
    }
    let snapshot = state.inner.lock().await.snapshot();
    Ok(XiaoyiQrPoll { status: "waiting".into(), error: None, snapshot })
}

#[tauri::command]
pub async fn xiaoyi_logout(app: AppHandle, state: tauri::State<'_, Arc<XiaoyiState>>) -> Result<XiaoyiSnapshot, String> {
    let state: Arc<XiaoyiState> = state.inner().clone();
    // 先删落盘凭据：删不掉就直接报错，避免清完内存后留个会自己复活的账号文件。
    clear_account().map_err(|error| format!("退出登录失败：{error}"))?;
    {
        let mut inner = state.inner.lock().await;
        inner.account = None;
        inner.devices.clear();
        inner.connected = false;
        inner.loading = false;
        inner.error = None;
        inner.qr_image = None;
        inner.qr_expired = false;
        inner.pending_qr = None;
        inner.sms_sent = false;
    }
    emit(&app);
    {
        let snapshot = state.inner.lock().await.snapshot();
        Ok(snapshot)
    }
}

#[tauri::command]
pub async fn xiaoyi_media_url(
    state: tauri::State<'_, Arc<XiaoyiState>>,
    device_id: String,
    quality: Option<String>,
) -> Result<XiaoyiMediaUrl, String> {
    let state: Arc<XiaoyiState> = state.inner().clone();
    media_url_for_state(&state, &device_id, quality.as_deref()).await
}

pub async fn media_url_for(device_id: &str, quality: Option<&str>) -> Result<XiaoyiMediaUrl, String> {
    let state = instance().ok_or_else(|| "请先登录小翼管家账号。".to_string())?;
    media_url_for_state(&state, device_id, quality).await
}

/// 对外约定：quality "1" = 高清，quality "0" = 标清/流畅。
/// 小翼云端 getDeviceMediaUrl 的 mediaType 语义相反：0 = 高清主码流，1 = 标清/流畅子码流。
fn media_type_for_quality(quality: Option<&str>) -> (&'static str, &'static str) {
    let preferred: &'static str = match quality {
        Some("0") => "0",
        Some("1") => "1",
        _ => "1",
    };
    let primary = if preferred == "0" { "1" } else { "0" };
    (preferred, primary)
}

fn quality_for_media_type(media_type: &str) -> &'static str {
    if media_type == "0" { "1" } else { "0" }
}

async fn media_url_for_state(
    state: &Arc<XiaoyiState>,
    device_id: &str,
    quality: Option<&str>,
) -> Result<XiaoyiMediaUrl, String> {
    let (token, device) = {
        let inner = state.inner.lock().await;
        let account = inner.account.clone().ok_or_else(|| "请先登录小翼管家账号。".to_string())?;
        let device = inner
            .devices
            .iter()
            .find(|entry| entry.view.id == device_id)
            .cloned()
            .ok_or_else(|| "没有找到这台小翼管家设备，请刷新设备列表。".to_string())?;
        (account.token, device)
    };
    let (preferred, primary) = media_type_for_quality(quality);
    let alternate = if primary == "0" { "1" } else { "0" };
    let mut last_error: Option<String> = None;
    for media_type in [primary, alternate] {
        let root = match post_new(
            "/gw/accountservice/getDeviceMediaUrl",
            &[
                ("accessToken", token.clone()),
                ("deviceCode", device.view.id.clone()),
                ("mediaType", media_type.to_string()),
            ],
        )
        .await
        {
            Ok(root) => root,
            Err(message) => {
                last_error = Some(message);
                continue;
            }
        };
        let url = json_str(&root, "url")
            .or_else(|| root.get("data").and_then(|data| json_str(data, "url")));
        if let Some(url) = url.filter(|url| !url.is_empty()) {
            return Ok(XiaoyiMediaUrl { url, quality: quality_for_media_type(media_type).to_string() });
        }
        let code = response_code(&root);
        last_error = Some(match code {
            50082 => "设备流媒体服务暂不可用，请稍后重试。".into(),
            50021 => "小翼管家登录已失效，请重新登录。".into(),
            _ => {
                let message = response_message(&root);
                if message.is_empty() { format!("获取视频地址失败（{code}）。") } else { message }
            }
        });
    }
    if let Some(fallback) = device
        .raw
        .get("mediaUrl")
        .and_then(|media| json_str(media, "url"))
        .filter(|url| !url.is_empty())
    {
        return Ok(XiaoyiMediaUrl { url: fallback, quality: preferred.to_string() });
    }
    Err(last_error.unwrap_or_else(|| "获取视频地址失败。".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_type_quality_labels_match_xiaoyi_semantics() {
        // 高清（对外 "1"）走小翼 mediaType=0；流畅/标清（对外 "0"）走 mediaType=1。
        assert_eq!(media_type_for_quality(Some("1")), ("1", "0"));
        assert_eq!(media_type_for_quality(Some("0")), ("0", "1"));
        assert_eq!(media_type_for_quality(None), ("1", "0"));
        assert_eq!(quality_for_media_type("0"), "1");
        assert_eq!(quality_for_media_type("1"), "0");
    }

    #[test]
    fn xxtea_roundtrip_matches_reference_algorithm() {
        let samples = [
            "appVersion=&osVersion=33&mobileBrand=Xiaomi&timestamp=1",
            "accessToken=abc&deviceCode=123456&mediaType=1",
            "中文参数=测试",
        ];
        for sample in samples {
            let encrypted = xxtea_encrypt_string(sample);
            assert_eq!(xxtea_decrypt_string(&encrypted).unwrap(), sample);
        }
    }

    #[test]
    fn aes_256_cbc_roundtrip_and_signature_helpers() {
        let encrypted = aes_encrypt_hex("accessToken=token&data={}").unwrap();
        assert_eq!(aes_decrypt_hex(&encrypted).unwrap(), "accessToken=token&data={}");
        let signature = hmac_sha256_hex("hello", "key", true);
        assert_eq!(signature.len(), 64);
        assert!(signature.chars().all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_lowercase()));
        assert_eq!(sha1_hex("abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
    }

    #[test]
    fn new_form_contains_required_fields_and_verifiable_signature() {
        let fields = new_form(&[("mobile", "13800000000".into())]);
        let map: std::collections::HashMap<_, _> = fields.into_iter().collect();
        assert_eq!(map.get("appId").map(String::as_str), Some(APP_KEY));
        assert_eq!(map.get("version").map(String::as_str), Some(API_VERSION));
        assert_eq!(map.get("clientType").map(String::as_str), Some(CLIENT_TYPE));
        let params = map.get("params").unwrap();
        let expected = hmac_sha256_hex(&format!("{params}{APP_KEY}{API_VERSION}{CLIENT_TYPE}"), SECRET, true);
        assert_eq!(map.get("signature"), Some(&expected));
        let plain = xxtea_decrypt_string(params).unwrap();
        assert!(plain.contains("mobile=13800000000"));
        assert!(plain.contains("timestamp="));
    }

    #[test]
    fn mask_mobile_hides_middle_digits() {
        assert_eq!(mask_mobile("13812345678"), "138****5678");
        assert_eq!(mask_mobile("123"), "123");
    }

    #[test]
    fn device_view_parses_new_and_legacy_payloads() {
        let raw = json!({
            "deviceCode": "abc123",
            "cameraNickName": "客厅摄像头",
            "cameraTypeName": "天翼看家摄像头",
            "cameraType": "TP7",
            "deviceStatus": 1,
            "unitCameraType": "1",
            "cloudActiveStatus": 1,
            "featureSet": { "ptzFlag": 1, "deviceVersion": "1.2.3" }
        });
        let view = device_view(&raw, false).unwrap();
        assert_eq!(view.id, "abc123");
        assert_eq!(view.name, "客厅摄像头");
        assert_eq!(view.model, "TP7");
        assert!(view.online);
        assert!(view.ptz);
        assert!(view.cloud_active);
        let legacy = device_view(&json!({ "deviceCode": "old", "status": 0 }), true).unwrap();
        assert!(legacy.legacy);
        assert!(!legacy.online);
    }

    #[test]
    fn batch_status_accepts_numeric_and_string_flags() {
        assert_eq!(device_status_online(&json!({ "uid": "a", "status": 1 })), Some(true));
        assert_eq!(device_status_online(&json!({ "uid": "b", "status": 0 })), Some(false));
        assert_eq!(device_status_online(&json!({ "uid": "c", "status": "1" })), Some(true));
        assert_eq!(device_status_online(&json!({ "uid": "d", "status": "0" })), Some(false));
        assert_eq!(device_status_online(&json!({ "uid": "e" })), None);
    }

    #[test]
    fn decrypt_token_falls_back_to_raw_when_not_encrypted() {
        assert_eq!(decrypt_token("plain-token"), "plain-token");
        let encrypted = xxtea_encrypt_string("real-token");
        assert_eq!(decrypt_token(&encrypted), "real-token");
    }
}
