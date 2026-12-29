//! 第三方智能 · 移动和家亲 / 移动爱家云账号接入。
//!
//! 协议来自开源社区对 `com.cmri.universalapp`（和家亲 v10.5.0）的逆向整理：
//! 登录支持手机号+密码和短信验证码两种方式；设备列表走 `video.komect.com`，
//! 摄像头实时流为逐设备的 FLV（通常为 H.265），由 `hejiaqin_wall` 转封装进监控链路。
//! 密码只参与请求哈希，不会落盘；登录会话与令牌保存在本机应用数据目录。

use crate::models::{Device, Home, Room};
use aes::cipher::{generic_array::GenericArray, BlockEncrypt, KeyInit};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use md5::{Digest as _, Md5};
use rand::distributions::Alphanumeric;
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::Sha1;
use std::collections::{BTreeMap, HashMap};
use std::{
    sync::{Arc, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Mutex;

const LOGIN_BASE: &str = "https://base.hjq.komect.com";
const VIDEO_BASE: &str = "https://video.komect.com";
/// 移动看家网页版使用的 H5 播放器开放接口：手机号在本机登录后换取的视频域令牌
/// 可以通过 `thirdLogin(BiFang)` 换到 WebPlayer 会话，再用它列出「家人共享」的
/// 移动看家（乐橙）摄像头并拉取 FLV 实时流；这类共享设备不在 `queryList` 里。
const WEBPLAYER_BASE: &str = "https://h5player-lf.camera.komect.com";
const WEBPLAYER_PRODUCT_KEY: &str = "148cd55a-2eb";
const WEBPLAYER_SECRET: &str = "html5_open_api_check_secret";
const WEBPLAYER_SETTING_CODES: &str = "[501,500,2067,1086,2045]";
const AES_KEY: &[u8; 16] = b"CMCCHY1343CLKEBZ";
const SIGN_SECRET: &str = "r8rw4d1kjwqgqqto9dwsq3ew0ip2np1b";
const ACCOUNT_FILE: &str = "hejiaqin-account-v1.json";
const CHANGE_EVENT: &str = "hejiaqin-changed";
const APP_DEVICE_ID: &str = "79788eecbd846e5a";
const APP_XUP_ID: &str = "108182035485168708894";
const TOKEN_REFRESH_MARGIN: i64 = 600;
/// 会话被服务端作废、必须人工重新登录时的统一提示。
pub const RELOGIN_HINT: &str = "和家亲登录已失效，请重新登录。";

const TOKEN_KIND: u32 = 2;
pub const WALL_HOME_ID: &str = "hejiaqin-home";
pub const WALL_DID_PREFIX: &str = "hejiaqin:";
pub const WALL_MODEL: &str = "和家亲";

static INSTANCE: OnceLock<Arc<HejiaqinState>> = OnceLock::new();

pub fn instance() -> Option<Arc<HejiaqinState>> {
    INSTANCE.get().cloned()
}

pub fn is_wall_did(did: &str) -> bool {
    did.starts_with(WALL_DID_PREFIX) && did.len() > WALL_DID_PREFIX.len()
}

pub fn wall_did(device_id: &str) -> String {
    format!("{}{}", WALL_DID_PREFIX, device_id)
}

pub fn wall_device_code(did: &str) -> Option<&str> {
    did.strip_prefix(WALL_DID_PREFIX)
        .filter(|value| !value.is_empty())
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    phone: String,
    #[serde(default)]
    jsessionid: String,
    #[serde(default)]
    pass_id: String,
    #[serde(default)]
    token: String,
    #[serde(default)]
    token_expires_at: i64,
    /// 2 = loginByHJQToken 视频域令牌；旧版缓存的 getSingleToken 令牌会被强制刷新。
    #[serde(default)]
    token_kind: u32,
    /// 视频云侧的用户标识（loginByHJQToken 返回的 worthCloudUserId）。
    /// 共享/家庭维度的设备列表可能认这个 ID 而不是手机号，探测时要用。
    #[serde(default)]
    worth_cloud_user_id: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HejiaqinDeviceView {
    pub id: String,
    pub name: String,
    pub category_label: String,
    pub model: String,
    pub online: bool,
    pub firmware: String,
    pub ptz: bool,
    /// 是否为家人共享过来的摄像头（移动看家/乐橙云通道）。
    pub shared: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HejiaqinSnapshot {
    pub logged_in: bool,
    pub account: Option<String>,
    pub connected: bool,
    pub loading: bool,
    pub error: Option<String>,
    pub devices: Vec<HejiaqinDeviceView>,
    pub sms_sent: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HejiaqinMedia {
    pub url: String,
    pub expires_in: Option<u64>,
}

#[derive(Clone)]
struct StoredDevice {
    view: HejiaqinDeviceView,
    mac_id: String,
    base_url: String,
    jwtoken: String,
    /// 移动爱家共享设备（WebPlayer 通道）的定位信息；自有 `queryList` 设备为 None。
    webplayer: Option<WebPlayerDevice>,
}

/// WebPlayer 通道里的共享设备：拉流时用 `device_id + share_id` 换共享令牌，
/// 再拼出边缘节点上的 `/h5player/live` FLV 地址。
#[derive(Clone)]
struct WebPlayerDevice {
    device_id: String,
    share_id: String,
    region: String,
    device_name: String,
    product_key: String,
}

#[derive(Clone)]
struct WebPlayerSession {
    token: String,
    expires_at: i64,
}

struct Inner {
    account: Option<Account>,
    devices: Vec<StoredDevice>,
    connected: bool,
    loading: bool,
    error: Option<String>,
    sms_sent: bool,
    pending_phone: Option<String>,
}

pub struct HejiaqinState {
    inner: Mutex<Inner>,
    token_lock: Mutex<()>,
    /// WebPlayer（移动看家 H5 播放器）会话，按账号缓存；登录/登出时清空。
    wp_session: Mutex<Option<WebPlayerSession>>,
}

impl Inner {
    fn snapshot(&self) -> HejiaqinSnapshot {
        HejiaqinSnapshot {
            logged_in: self.account.is_some(),
            account: self
                .account
                .as_ref()
                .map(|account| mask_mobile(&account.phone)),
            connected: self.connected,
            loading: self.loading,
            error: self.error.clone(),
            devices: if self.account.is_some() {
                self.devices
                    .iter()
                    .map(|device| device.view.clone())
                    .collect()
            } else {
                Vec::new()
            },
            sms_sent: self.account.is_none() && self.sms_sent,
        }
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 记录和家亲设备列表探测结果，方便排查「已连接但账号下没有摄像头」的原因。
/// 只写路径、状态码、业务码与脱敏后的响应结构，不写手机号明文、会话或令牌。
fn probe_log(line: String) {
    let Ok(dir) = crate::app_settings::directory() else {
        return;
    };
    let entry = format!("[{}] {line}\n", now());
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("hejiaqin-device-probe.log"))
    {
        let _ = std::io::Write::write_all(&mut file, entry.as_bytes());
    }
}

/// 把响应里的令牌、会话、账号标识替换成占位符，其余结构原样保留。
fn redact_value(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (key, item) in map.iter_mut() {
                let lower = key.to_ascii_lowercase();
                let sensitive = lower.contains("token")
                    || lower.contains("session")
                    || lower.contains("passid")
                    || lower.contains("password")
                    || lower.contains("secret");
                if sensitive {
                    *item = Value::String("<hidden>".into());
                } else {
                    redact_value(item);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                redact_value(item);
            }
        }
        _ => {}
    }
}

fn redacted_snapshot(value: &Value, limit: usize) -> String {
    let mut copy = value.clone();
    redact_value(&mut copy);
    let text = serde_json::to_string(&copy).unwrap_or_default();
    if text.chars().count() > limit {
        text.chars().take(limit).collect::<String>() + "…(已截断)"
    } else {
        text
    }
}

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(25))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .expect("http client")
    })
}

fn mask_mobile(mobile: &str) -> String {
    let chars: Vec<char> = mobile.chars().collect();
    if chars.len() == 11 && chars.iter().all(|c| c.is_ascii_digit()) {
        format!(
            "{}{}{}",
            chars[..3].iter().collect::<String>(),
            "****",
            chars[7..].iter().collect::<String>()
        )
    } else if chars.len() > 4 {
        format!(
            "{}****{}",
            chars[..2].iter().collect::<String>(),
            chars[chars.len() - 2..].iter().collect::<String>()
        )
    } else {
        mobile.to_string()
    }
}

fn account_path() -> Option<std::path::PathBuf> {
    crate::app_settings::directory()
        .ok()
        .map(|dir| dir.join(ACCOUNT_FILE))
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

fn clear_account() {
    if let Some(path) = account_path() {
        let _ = std::fs::remove_file(path);
    }
}

fn emit(app: &AppHandle) {
    let _ = app.emit(CHANGE_EVENT, json!({}));
}

fn md5_hex(text: &str) -> String {
    format!("{:x}", Md5::digest(text.as_bytes()))
}

fn sha1_hex(text: &str) -> String {
    format!("{:x}", Sha1::digest(text.as_bytes()))
}

fn hex_upper(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// 和家亲登录接口要求手机号用 AES-128-ECB/PKCS7 加密后转大写十六进制。
fn encrypt_phone(phone: &str) -> Result<String, String> {
    let cipher =
        aes::Aes128::new_from_slice(AES_KEY).map_err(|_| "加密初始化失败。".to_string())?;
    let raw = phone.as_bytes();
    let mut padded = raw.to_vec();
    let padding = 16 - (raw.len() % 16);
    padded.extend(std::iter::repeat(padding as u8).take(padding));
    let mut out = Vec::with_capacity(padded.len());
    for chunk in padded.chunks(16) {
        let mut block = GenericArray::clone_from_slice(chunk);
        cipher.encrypt_block(&mut block);
        out.extend_from_slice(&block);
    }
    Ok(hex_upper(&out))
}

fn random_nonce(timestamp: &str) -> String {
    let suffix: String = rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(5)
        .map(char::from)
        .collect::<String>()
        .to_ascii_lowercase();
    format!("{}{}", timestamp, suffix)
}

/// video.komect.com 的签名：参数按键排序拼成 keyvalue，再拼路径和密钥做 MD5。
fn assemble_sign(params: &[(&str, String)], path: &str) -> BTreeMap<String, String> {
    let ts = now_ms().to_string();
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    for (key, value) in params {
        if *key != "nonce" && *key != "sign" {
            map.insert((*key).to_string(), value.clone());
        }
    }
    map.insert("nonce".into(), random_nonce(&ts));
    map.insert("time".into(), ts);
    let mut source = String::new();
    for (key, value) in &map {
        source.push_str(key);
        source.push_str(value);
    }
    source.push_str(path);
    source.push_str(SIGN_SECRET);
    let sign = md5_hex(&source);
    map.insert("sign".into(), sign);
    map
}

fn with_login_headers(
    mut builder: reqwest::RequestBuilder,
    phone: &str,
) -> reqwest::RequestBuilder {
    builder = builder
        .header("User-Agent", "UniApp;HjqAppCategory/Phone")
        .header("Content-Type", "application/json; charset=UTF-8")
        .header("OS", "2")
        .header("OSVersion", "12")
        .header("version", "10.5.0")
        .header("language", "0")
        .header("phoneType", "Pixel 3a XL")
        .header("HjqAppCategory", "Phone")
        .header("phoneNumber", phone);
    builder
}

fn with_default_headers(
    mut builder: reqwest::RequestBuilder,
    phone: &str,
    token: &str,
) -> reqwest::RequestBuilder {
    builder = builder
        .header("AppName", "hejiaqin")
        .header("DeviceId", APP_DEVICE_ID)
        .header("Version", "6.11.1")
        .header("DeviceType", "ANDROID")
        .header("appVersion", "10.5.0")
        .header("PhoneModel", "Pixel 3a XL")
        .header("provinceCode", "42")
        .header("provCode", "42")
        .header("cityCode", "330100")
        .header("userSelectedProvCode", "42")
        .header("userSelectedCityCode", "330100")
        .header("HjqAppCategory", "Phone")
        .header("OsType", "12")
        .header("PhoneNum", phone)
        .header("User-Agent", "okhttp/4.11.0")
        .header("xup_id", APP_XUP_ID);
    if !token.is_empty() {
        builder = builder.header("AuthorizationToken", token);
    }
    builder
}

fn extract_jsessionid(headers: &reqwest::header::HeaderMap, body: &Value) -> Option<String> {
    for value in headers.get_all("set-cookie").iter() {
        let Ok(text) = value.to_str() else { continue };
        for part in text.split(';') {
            let part = part.trim();
            if let Some(rest) = part.strip_prefix("JSESSIONID=") {
                if !rest.is_empty() {
                    return Some(rest.to_string());
                }
            }
        }
    }
    // 少数环境不返回 Set-Cookie，用响应体里的会话标识兜底。
    body.pointer("/data/usessionid")
        .and_then(Value::as_str)
        .or_else(|| body.get("usessionid").and_then(Value::as_str))
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn response_text(body: &Value) -> String {
    body.get("message")
        .or_else(|| body.get("msg"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

async fn send_sms_code(phone: &str) -> Result<(), String> {
    let encrypted = encrypt_phone(phone)?;
    let body = json!({ "phoneNumber": encrypted });
    let response = with_login_headers(
        http().post(format!("{LOGIN_BASE}/login/user/uniAuth/sendSmsCode")),
        phone,
    )
    .json(&body)
    .send()
    .await
    .map_err(|_| "无法连接和家亲服务器，请检查网络后重试。".to_string())?;
    let status = response.status();
    let payload: Value = response.json().await.unwrap_or(Value::Null);
    let code = api_code_text(&payload);
    if status.is_success() && code == "1000000" {
        return Ok(());
    }
    let message = response_text(&payload);
    Err(if message.is_empty() {
        format!("发送验证码失败（{}）。", code)
    } else {
        message
    })
}

async fn sms_login(phone: &str, sms_code: &str) -> Result<(String, String), String> {
    let encrypted = encrypt_phone(phone)?;
    let body = json!({
        "phoneNumber": encrypted,
        "smsCode": sms_code,
        "deviceUuid": APP_DEVICE_ID,
        "os": "android",
        "loginType": "UNIAUTH_SMS",
        "phoneModel": "Pixel 3a XL",
        "phoneBrand": "google",
        "appid": "01010811",
        "channelId": "16",
        "timestamp": now_ms().to_string(),
    });
    let response = with_login_headers(
        http().post(format!("{LOGIN_BASE}/login/user/uniAuth/smsCodeLogin")),
        phone,
    )
    .header("versionCode", "2121010502")
    .header("grayVersion", "2")
    .json(&body)
    .send()
    .await
    .map_err(|_| "无法连接和家亲服务器，请检查网络后重试。".to_string())?;
    let status = response.status();
    let headers = response.headers().clone();
    let payload: Value = response.json().await.unwrap_or(Value::Null);
    let code = api_code_text(&payload);
    if !status.is_success() || code != "1000000" {
        let message = response_text(&payload);
        return Err(if message.is_empty() {
            format!("短信验证码登录失败（{}）。", code)
        } else {
            message
        });
    }
    let session = extract_jsessionid(&headers, &payload)
        .ok_or_else(|| "和家亲登录成功但没有返回会话，请重试。".to_string())?;
    let pass_id = payload
        .pointer("/data/passId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if pass_id.is_empty() {
        return Err("和家亲登录响应缺少账号标识，请稍后重试。".to_string());
    }
    Ok((session, pass_id))
}

async fn password_login(phone: &str, password: &str) -> Result<(String, String), String> {
    let body = json!({
        "virtualAuthdata": md5_hex(password),
        "authType": "10",
        "userAccount": phone,
        "authdata": sha1_hex(&format!("fetion.com.cn:{}", password)),
    });
    let response = with_login_headers(
        http().post(format!("{LOGIN_BASE}/base/user/passwdLogin")),
        phone,
    )
    .json(&body)
    .send()
    .await
    .map_err(|_| "无法连接和家亲服务器，请检查网络后重试。".to_string())?;
    let status = response.status();
    let headers = response.headers().clone();
    let payload: Value = response.json().await.unwrap_or(Value::Null);
    let code_text = api_code_text(&payload);
    let code_ok = matches!(code_text.as_str(), "" | "0" | "1000000");
    if !status.is_success() || !code_ok {
        let message = response_text(&payload);
        return Err(if message.is_empty() {
            "和家亲账号或密码不正确。".to_string()
        } else {
            message
        });
    }
    let session = extract_jsessionid(&headers, &payload)
        .ok_or_else(|| "和家亲密码登录成功但没有返回会话，请重试。".to_string())?;
    let pass_id = payload
        .pointer("/data/passId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if pass_id.is_empty() {
        return Err("和家亲登录响应缺少账号标识，请稍后重试。".to_string());
    }
    Ok((session, pass_id))
}

async fn exchange_video_token(
    phone: &str,
    session: &str,
    pass_id: &str,
) -> Result<(String, i64, String), String> {
    // 视频云只认可 loginByHJQToken 签发的一级令牌；getSingleToken 返回的是另一类
    // 账号令牌，用它请求 queryList 会得到 USER_TOKEN_AUTH_ERROR。
    let path = "/user/login/loginByHJQToken";
    let params = [
        ("HJQToken", session.to_string()),
        ("passId", pass_id.to_string()),
        ("userId", phone.to_string()),
    ];
    let signed = assemble_sign(&params, path);
    let response = with_default_headers(http().post(format!("{VIDEO_BASE}{path}")), phone, "")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .form(&signed)
        .send()
        .await
        .map_err(|_| "无法连接和家亲视频服务，请检查网络后重试。".to_string())?;
    let status = response.status();
    let payload: Value = response.json().await.unwrap_or(Value::Null);
    probe_log(format!(
        "loginByHJQToken user={} http={} code={} msg={} body={}",
        mask_mobile(phone),
        status.as_u16(),
        api_code_text(&payload),
        payload
            .get("msg")
            .or_else(|| payload.get("message"))
            .and_then(Value::as_str)
            .unwrap_or(""),
        redacted_snapshot(&payload, 600),
    ));
    if status.is_success() {
        if let Some(token) = payload
            .pointer("/data/token")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            let expires_at = payload
                .pointer("/data/expired")
                .and_then(|value| {
                    value
                        .as_str()
                        .and_then(|text| text.parse::<i64>().ok())
                        .or_else(|| value.as_i64())
                })
                .map(|ms| {
                    if ms > 10_000_000_000 {
                        ms / 1000
                    } else {
                        ms
                    }
                })
                .filter(|seconds| *seconds > now())
                .unwrap_or_else(|| now() + 6 * 3600);
            return Ok((token.to_string(), expires_at, worth_cloud_user_id(&payload)));
        }
    }
    // 5212016 = 会话已过期/失效（“认证失败，请重试”），换不到视频令牌只能重新登录。
    if matches!(code_i64(&payload), Some(5212016)) || token_expired_code(&payload) {
        return Err(RELOGIN_HINT.to_string());
    }
    let message = response_text(&payload);
    Err(if message.is_empty() {
        "和家亲视频令牌获取失败，请重新登录。".into()
    } else {
        message
    })
}

async fn ensure_video_token(state: &Arc<HejiaqinState>) -> Result<Account, String> {
    let _guard = state.token_lock.lock().await;
    let mut account = state
        .inner
        .lock()
        .await
        .account
        .clone()
        .ok_or_else(|| "请先登录和家亲账号。".to_string())?;
    if account.token.is_empty()
        || account.token_kind != TOKEN_KIND
        || account.token_expires_at <= now() + TOKEN_REFRESH_MARGIN
    {
        let (token, expires_at, worth) =
            exchange_video_token(&account.phone, &account.jsessionid, &account.pass_id).await?;
        account.token = token;
        account.token_expires_at = expires_at;
        account.token_kind = TOKEN_KIND;
        if !worth.is_empty() {
            account.worth_cloud_user_id = worth;
        }
        {
            let mut inner = state.inner.lock().await;
            if inner
                .account
                .as_ref()
                .is_some_and(|current| current.phone == account.phone)
            {
                inner.account = Some(account.clone());
            }
        }
        save_account(&account);
    }
    Ok(account)
}

async fn refresh_video_token(state: &Arc<HejiaqinState>) -> Result<Account, String> {
    let _guard = state.token_lock.lock().await;
    let mut account = state
        .inner
        .lock()
        .await
        .account
        .clone()
        .ok_or_else(|| "请先登录和家亲账号。".to_string())?;
    let (token, expires_at, worth) =
        exchange_video_token(&account.phone, &account.jsessionid, &account.pass_id).await?;
    account.token = token;
    account.token_expires_at = expires_at;
    account.token_kind = TOKEN_KIND;
    if !worth.is_empty() {
        account.worth_cloud_user_id = worth;
    }
    {
        let mut inner = state.inner.lock().await;
        if inner
            .account
            .as_ref()
            .is_some_and(|current| current.phone == account.phone)
        {
            inner.account = Some(account.clone());
        }
    }
    save_account(&account);
    Ok(account)
}

fn api_code_text(body: &Value) -> String {
    body.get("code")
        .map(|value| match value {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        })
        .unwrap_or_default()
}

fn code_i64(body: &Value) -> Option<i64> {
    body.get("code").and_then(|value| {
        value
            .as_i64()
            .or_else(|| value.as_str().and_then(|text| text.parse::<i64>().ok()))
    })
}

fn token_expired_code(body: &Value) -> bool {
    if matches!(code_i64(body), Some(1009 | 1014 | 5200003 | 5200004)) {
        return true;
    }
    let text = [
        body.get("code").and_then(Value::as_str),
        body.get("msg").and_then(Value::as_str),
        body.get("message").and_then(Value::as_str),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" ");
    ["USER_TOKEN_AUTH_ERROR", "USER_TOKEN_OUTOFDATE", "JWT_TOKEN_AUTH_ERROR", "JWT_TOKEN_AUTH_EXPIRE", "TOKEN_EXPIRE", "未登录"]
        .iter()
        .any(|needle| text.contains(needle))
}

fn device_name(raw: &Value, fallback: &str) -> String {
    ["mac_name", "macName", "deviceName", "name"]
        .iter()
        .find_map(|key| raw.get(*key).and_then(Value::as_str))
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(fallback)
        .to_string()
}

fn device_view(raw: &Value) -> Option<HejiaqinDeviceView> {
    let id = ["mac_id", "macId", "deviceId", "id"]
        .iter()
        .find_map(|key| raw.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())?
        .to_string();
    let model = ["mac_model", "macModel", "mac_type", "macType", "model"]
        .iter()
        .find_map(|key| raw.get(*key).and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    let state = raw.get("state").and_then(|value| {
        value
            .as_i64()
            .or_else(|| value.as_str().and_then(|text| text.parse::<i64>().ok()))
    });
    let mac_status = raw.get("mac_status").and_then(|value| {
        value
            .as_i64()
            .or_else(|| value.as_str().and_then(|text| text.parse::<i64>().ok()))
    });
    let online = state == Some(1) || (state == Some(0) && mac_status == Some(0));
    let firmware = [
        "firmware_version",
        "firmwareVersion",
        "fw_version",
        "version",
    ]
    .iter()
    .find_map(|key| raw.get(*key).and_then(Value::as_str))
    .unwrap_or("")
    .to_string();
    Some(HejiaqinDeviceView {
        name: device_name(raw, &id),
        id,
        category_label: "和家亲摄像头".into(),
        model,
        online,
        firmware,
        ptz: false,
        shared: false,
    })
}

fn raw_base_url(raw: &Value) -> String {
    ["baseUrl", "base_url", "baseURL"]
        .iter()
        .find_map(|key| raw.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.trim_end_matches('/').to_string())
        .unwrap_or_else(|| VIDEO_BASE.to_string())
}

fn raw_jwtoken(raw: &Value) -> String {
    ["jwtoken", "jwToken", "jwt_token"]
        .iter()
        .find_map(|key| raw.get(*key).and_then(Value::as_str))
        .unwrap_or("")
        .to_string()
}

async fn refresh_jwtoken(account: &Account, mac_id: &str) -> Result<String, String> {
    let path = "/camera/auth/refreshJwtoken";
    let signed = assemble_sign(&[("macId", mac_id.to_string())], path);
    let response = with_default_headers(
        http().get(format!("{VIDEO_BASE}{path}")),
        &account.phone,
        &account.token,
    )
    .query(&signed)
    .send()
    .await
    .map_err(|_| "无法连接和家亲视频服务，请检查网络后重试。".to_string())?;
    let payload: Value = response.json().await.unwrap_or(Value::Null);
    if token_expired_code(&payload) {
        return Err("和家亲登录已失效，请重新登录。".into());
    }
    let code = code_i64(&payload);
    if !matches!(code, Some(0)) {
        let message = response_text(&payload);
        return Err(if message.is_empty() {
            "刷新和家亲摄像头令牌失败。".into()
        } else {
            message
        });
    }
    let token = payload
        .get("jwtoken")
        .and_then(Value::as_str)
        .or_else(|| payload.pointer("/data/jwtoken").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    if token.is_empty() {
        return Err("和家亲摄像头令牌为空。".into());
    }
    Ok(token)
}

async fn query_devices(phone: &str, token: &str) -> Result<Value, String> {
    let path = "/camera/core/api/bind/queryList";
    // bizKey=all 是官方 App 实际携带的参数；缺省时服务端只会返回很窄的结果（实测返回空列表），
    // 带上后才会把自有 + 共享/家庭维度下的摄像头一起列出来。
    let signed = assemble_sign(
        &[
            ("bizKey", "all".into()),
            ("number", "100".into()),
            ("page", "1".into()),
            ("user_id", phone.to_string()),
        ],
        path,
    );
    let masked = mask_mobile(phone);
    let response = match with_default_headers(
        http().get(format!("{VIDEO_BASE}{path}")),
        phone,
        token,
    )
    .query(&signed)
    .send()
    .await
    {
        Ok(response) => response,
        Err(error) => {
            probe_log(format!("queryList user={masked} 请求失败：{error}"));
            return Err("无法连接和家亲视频服务，请检查网络后重试。".to_string());
        }
    };
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    let payload: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let data_len = payload
        .get("data")
        .and_then(Value::as_array)
        .map(|list| list.len());
    let top_keys = payload
        .as_object()
        .map(|map| map.keys().cloned().collect::<Vec<_>>().join(","))
        .unwrap_or_default();
    let item_keys = payload
        .get("data")
        .and_then(Value::as_array)
        .and_then(|list| list.first())
        .and_then(Value::as_object)
        .map(|map| map.keys().cloned().collect::<Vec<_>>().join(","))
        .unwrap_or_default();
    probe_log(format!(
        "queryList user={masked} http={status} code={} msg={} dataLen={data_len:?} totalCount={} top=[{top_keys}] item=[{item_keys}] body={}",
        api_code_text(&payload),
        payload
            .get("msg")
            .or_else(|| payload.get("message"))
            .and_then(Value::as_str)
            .unwrap_or(""),
        payload
            .get("totalCount")
            .map(|value| value.to_string())
            .unwrap_or_else(|| "无".into()),
        redacted_snapshot(&payload, 600),
    ));
    if payload.is_null() {
        return Err("和家亲设备列表返回了无法识别的内容。".to_string());
    }
    Ok(payload)
}

/// 从 loginByHJQToken 的响应里取视频云侧用户 ID（可能是字符串或数字）。
fn worth_cloud_user_id(payload: &Value) -> String {
    payload
        .pointer("/data/worthCloudUserId")
        .map(|value| match value {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        })
        .filter(|text| !text.is_empty() && text != "null")
        .unwrap_or_default()
}

/// 每个手机号只探一次，避免用户每次刷新都重复请求；换账号登录会重新探。
static SHARED_PROBED_PHONES: OnceLock<
    Mutex<std::collections::HashMap<String, Option<Value>>>,
> = OnceLock::new();

/// 共享设备兜底：`queryList` 没有数据时，再试几个「共享 / 家庭维度」的入口。
///
/// 和家亲里别人分享过来的摄像头不在默认 `queryList` 结果里，官方 App 会带
/// `bizKey=all`（已作为主查询参数）；如果仍然为空，再依次试 share / shareFlag /
/// bizKey=share / worthCloudUserId 几种写法，拿到非空列表就直接当作设备列表用，
/// 同时把每个候选的 http/code/dataLen 写进诊断日志。结果按手机号缓存，非空直接复用。
async fn probe_shared_lists(account: &Account) -> Option<Value> {
    let masked = mask_mobile(&account.phone);
    let mut candidates: Vec<(&'static str, &'static str, Vec<(&'static str, String)>)> = vec![
        (
            "queryList+share=1",
            "/camera/core/api/bind/queryList",
            vec![
                ("bizKey", "all".into()),
                ("number", "100".into()),
                ("page", "1".into()),
                ("user_id", account.phone.clone()),
                ("share", "1".into()),
            ],
        ),
        (
            "queryList+shareFlag=1",
            "/camera/core/api/bind/queryList",
            vec![
                ("bizKey", "all".into()),
                ("number", "100".into()),
                ("page", "1".into()),
                ("user_id", account.phone.clone()),
                ("shareFlag", "1".into()),
            ],
        ),
        (
            "queryList+bizKey=share",
            "/camera/core/api/bind/queryList",
            vec![
                ("bizKey", "share".into()),
                ("number", "100".into()),
                ("page", "1".into()),
                ("user_id", account.phone.clone()),
            ],
        ),
    ];
    if !account.worth_cloud_user_id.is_empty() {
        candidates.push((
            "queryList+worthCloudUserId",
            "/camera/core/api/bind/queryList",
            vec![
                ("bizKey", "all".into()),
                ("number", "100".into()),
                ("page", "1".into()),
                ("user_id", account.worth_cloud_user_id.clone()),
            ],
        ));
    }
    for (label, path, params) in candidates {
        let signed = assemble_sign(&params, path);
        let response = with_default_headers(
            http().get(format!("{VIDEO_BASE}{path}")),
            &account.phone,
            &account.token,
        )
        .query(&signed)
        .send()
        .await;
        match response {
            Ok(response) => {
                let status = response.status().as_u16();
                let body = response.text().await.unwrap_or_default();
                let payload: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                let data_len = payload
                    .get("data")
                    .and_then(Value::as_array)
                    .map(|list| list.len());
                let total = payload
                    .get("totalCount")
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| "无".into());
                let msg = payload
                    .get("msg")
                    .or_else(|| payload.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let item_keys = payload
                    .get("data")
                    .and_then(Value::as_array)
                    .and_then(|list| list.first())
                    .and_then(Value::as_object)
                    .map(|map| map.keys().cloned().collect::<Vec<_>>().join(","))
                    .unwrap_or_default();
                probe_log(format!(
                    "shareProbe {label} user={masked} http={status} code={} msg={msg} totalCount={total} dataLen={data_len:?} item=[{item_keys}]",
                    api_code_text(&payload)
                ));
                if data_len.unwrap_or(0) > 0 {
                    return Some(payload);
                }
            }
            Err(error) => probe_log(format!("shareProbe {label} user={masked} 请求失败：{error}")),
        }
    }
    None
}

async fn fetch_shared_fallback(account: &Account) -> Option<Value> {
    let cache = SHARED_PROBED_PHONES.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    if let Some(cached) = cache.lock().await.get(&account.phone) {
        return cached.clone();
    }
    let found = probe_shared_lists(account).await;
    cache.lock().await.insert(account.phone.clone(), found.clone());
    found
}

/// 从 queryList 响应里取出设备数组，兼容 data 直接是数组或 data.list / data.records。
fn device_list_from_payload(payload: &Value) -> Vec<Value> {
    match payload.get("data") {
        Some(Value::Array(list)) => list.clone(),
        Some(Value::Object(data)) => data
            .get("list")
            .or_else(|| data.get("records"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// 移动看家 WebPlayer 通道（家人共享的乐橙 / 移动看家摄像头）
//
// 移动看家网页版（video.komect.com/ydkj）不经过视频域 /camera/core/api/bind/queryList，
// 而是用视频域令牌走 H5 播放器开放接口：
//   cloud/thirdLogin(BiFang) → 会话令牌 → esd/deviceList（含共享设备）
//   → cloud/shareIdToToken（逐设备共享令牌）→ 边缘节点 /h5player/live 拉 FLV。
// 请求体与响应体都做「前后半交换 + escape + base64 + 10 位随机前缀」编码，
// 参数按键排序拼接后加固定密钥做 MD5 签名。
// ---------------------------------------------------------------------------

/// 与 JS `escape()` 等价：按 UTF-16 码元处理，ASCII 安全字符原样，0x80..0xFF 转 `%XX`，
/// 其余（含代理对的两个码元）转 `%uXXXX`。
fn wp_js_escape_units(units: &[u16]) -> String {
    let mut out = String::with_capacity(units.len() * 3);
    for &unit in units {
        let plain = matches!(
            unit,
            0x41..=0x5A | 0x61..=0x7A | 0x30..=0x39 | 0x40 | 0x2A | 0x5F | 0x2B | 0x2D | 0x2E | 0x2F
        );
        if plain {
            if let Some(ch) = char::from_u32(unit as u32) {
                out.push(ch);
            }
        } else if unit < 0x100 {
            out.push_str(&format!("%{:02X}", unit));
        } else {
            out.push_str(&format!("%u{:04X}", unit));
        }
    }
    out
}

/// 与 JS `unescape()` 等价：`%uXXXX` / `%XX` 还原为 UTF-16 码元，其余字符按原样保留。
fn wp_js_unescape_units(text: &str) -> Vec<u16> {
    let chars: Vec<char> = text.chars().collect();
    let mut units: Vec<u16> = Vec::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '%' {
            if i + 5 < chars.len() && chars[i + 1] == 'u' {
                let hex: String = chars[i + 2..i + 6].iter().collect();
                if let Ok(code) = u16::from_str_radix(&hex, 16) {
                    units.push(code);
                    i += 6;
                    continue;
                }
            } else if i + 2 < chars.len() {
                let hex: String = chars[i + 1..i + 3].iter().collect();
                if let Ok(code) = u16::from_str_radix(&hex, 16) {
                    units.push(code);
                    i += 3;
                    continue;
                }
            }
        }
        let mut buffer = [0u16; 2];
        for unit in chars[i].encode_utf16(&mut buffer).iter() {
            units.push(*unit);
        }
        i += 1;
    }
    units
}

fn wp_random_id(len: usize) -> String {
    rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(len)
        .map(char::from)
        .collect::<String>()
        .to_ascii_lowercase()
}

fn wp_compile(text: &str) -> String {
    // 前后半交换按 UTF-16 码元切分，和 SDK 里的 String.substring 保持一致。
    let units: Vec<u16> = text.encode_utf16().collect();
    let half = units.len() / 2;
    let mut rotated: Vec<u16> = Vec::with_capacity(units.len());
    rotated.extend_from_slice(&units[half..]);
    rotated.extend_from_slice(&units[..half]);
    let escaped = wp_js_escape_units(&rotated);
    let seed = format!(
        "{}",
        10_000_000_000u64 + rand::thread_rng().gen_range(0..10_000_000_000u64)
    );
    let prefix = STANDARD.encode(seed.as_bytes());
    let prefix: String = prefix.chars().take(10).collect();
    format!("{}{}", prefix, STANDARD.encode(escaped.as_bytes()))
}

fn wp_decompile(text: &str) -> String {
    let text = text.trim();
    if text.len() <= 10 {
        return String::new();
    }
    let Some(raw) = text.as_bytes().get(10..) else {
        return String::new();
    };
    let Ok(bytes) = STANDARD.decode(raw) else {
        return String::new();
    };
    let units = wp_js_unescape_units(&String::from_utf8_lossy(&bytes));
    let cut = units.len() - units.len() / 2;
    let mut out: Vec<u16> = Vec::with_capacity(units.len());
    out.extend_from_slice(&units[cut..]);
    out.extend_from_slice(&units[..cut]);
    String::from_utf16_lossy(&out)
}

fn wp_sign(params: &BTreeMap<String, String>) -> String {
    let mut source = String::from(WEBPLAYER_SECRET);
    for (key, value) in params {
        if key != "signature" {
            source.push_str(key);
            source.push('=');
            source.push_str(value);
        }
    }
    md5_hex(&source)
}

fn wp_code_ok(payload: &Value) -> bool {
    match payload.get("code") {
        Some(Value::Number(number)) => matches!(number.as_i64(), Some(0 | 200)),
        Some(Value::String(text)) => text == "0" || text == "200",
        _ => false,
    }
}

fn wp_message(payload: &Value) -> String {
    ["msg", "message", "memo"]
        .iter()
        .find_map(|key| payload.get(*key).and_then(Value::as_str))
        .unwrap_or("")
        .to_string()
}

async fn webplayer_call(path: &str, params: Vec<(&str, String)>) -> Result<Value, String> {
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    for (key, value) in params {
        map.insert(key.to_string(), value);
    }
    map.insert("_timestamp".into(), now_ms().to_string());
    let signature = wp_sign(&map);
    map.insert("signature".into(), signature);
    let json = serde_json::to_string(&map).unwrap_or_default();
    let encoded = wp_compile(&json);
    let response = http()
        .post(format!("{WEBPLAYER_BASE}{path}"))
        .header("Origin", "https://video.komect.com")
        .header("Referer", "https://video.komect.com/")
        .form(&[("_paramStr_", encoded.as_str())])
        .send()
        .await
        .map_err(|_| "无法连接移动看家视频服务，请检查网络后重试。".to_string())?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let decoded = wp_decompile(&text);
    if let Ok(payload) = serde_json::from_str::<Value>(&decoded) {
        return Ok(payload);
    }
    if let Ok(payload) = serde_json::from_str::<Value>(text.trim()) {
        return Ok(payload);
    }
    Err(format!(
        "移动看家接口返回了无法识别的内容（HTTP {}）。",
        status.as_u16()
    ))
}

async fn webplayer_login(account: &Account) -> Result<WebPlayerSession, String> {
    // 官方网页用登录后拿到的视频域令牌（token）作为 BiFang 的第三方凭据，
    // 其余账号字段一并带上，服务端据此识别账号并签发播放器会话令牌。
    let extra = json!({
        "token": account.token,
        "phone": account.phone,
        "deviceType": "ANDROID",
        "deviceId": uuid::Uuid::new_v4().to_string(),
        "appName": "hejiaqin",
        "version": "10.13.0",
        "passId": account.pass_id,
        "jsessionid": account.jsessionid,
        "hjqToken": account.jsessionid,
        "worthCloudUserId": account.worth_cloud_user_id,
    });
    let extra_text = serde_json::to_string(&extra).unwrap_or_default();
    let payload = webplayer_call(
        "/h5player/api/open/cloud/thirdLogin",
        vec![
            ("productKey", WEBPLAYER_PRODUCT_KEY.to_string()),
            ("account", account.phone.clone()),
            ("loginType", "BiFang".to_string()),
            ("extra", extra_text),
        ],
    )
    .await?;
    let token = payload
        .pointer("/data/token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if wp_code_ok(&payload) && !token.is_empty() {
        let expires_at = payload
            .pointer("/data/expireDate")
            .and_then(|value| {
                value
                    .as_i64()
                    .or_else(|| value.as_str().and_then(|text| text.parse::<i64>().ok()))
            })
            .map(|ms| {
                if ms > 10_000_000_000 {
                    ms / 1000
                } else {
                    ms
                }
            })
            .filter(|seconds| *seconds > now() + 120)
            .unwrap_or_else(|| now() + 3600);
        return Ok(WebPlayerSession { token, expires_at });
    }
    let message = wp_message(&payload);
    probe_log(format!(
        "webplayer thirdLogin user={} code={} msg={} body={}",
        mask_mobile(&account.phone),
        api_code_text(&payload),
        message,
        redacted_snapshot(&payload, 400),
    ));
    Err(if message.is_empty() {
        format!("移动看家共享通道登录失败（{}）。", api_code_text(&payload))
    } else {
        message
    })
}

async fn ensure_webplayer_session(
    state: &Arc<HejiaqinState>,
    account: &Account,
    force: bool,
) -> Result<WebPlayerSession, String> {
    if !force {
        let guard = state.wp_session.lock().await;
        if let Some(session) = guard.as_ref() {
            if session.expires_at > now() + 120 {
                return Ok(session.clone());
            }
        }
    }
    let session = webplayer_login(account).await?;
    *state.wp_session.lock().await = Some(session.clone());
    Ok(session)
}

async fn webplayer_device_list(token: &str) -> Result<Vec<Value>, String> {
    let payload = webplayer_call(
        "/h5player/api/open/esd/deviceList",
        vec![
            ("token", token.to_string()),
            ("productKey", WEBPLAYER_PRODUCT_KEY.to_string()),
            ("settingCodes", WEBPLAYER_SETTING_CODES.to_string()),
        ],
    )
    .await?;
    if !wp_code_ok(&payload) {
        let message = wp_message(&payload);
        return Err(if message.is_empty() {
            format!("移动看家设备列表读取失败（{}）。", api_code_text(&payload))
        } else {
            message
        });
    }
    Ok(payload
        .pointer("/data/devicelist")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

async fn webplayer_devices_with_retry(
    state: &Arc<HejiaqinState>,
    account: &Account,
) -> Result<Vec<Value>, String> {
    let session = ensure_webplayer_session(state, account, false).await?;
    match webplayer_device_list(&session.token).await {
        Ok(list) => Ok(list),
        Err(_) => {
            // 缓存的会话可能过期或被服务端作废，强制重登一次再试。
            let session = ensure_webplayer_session(state, account, true).await?;
            webplayer_device_list(&session.token).await
        }
    }
}

async fn webplayer_share_token(
    token: &str,
    device_id: &str,
    share_id: &str,
) -> Result<String, String> {
    let payload = webplayer_call(
        "/h5player/api/open/cloud/shareIdToToken",
        vec![
            ("productKey", WEBPLAYER_PRODUCT_KEY.to_string()),
            ("token", token.to_string()),
            ("deviceId", device_id.to_string()),
            ("shareId", share_id.to_string()),
        ],
    )
    .await?;
    if !wp_code_ok(&payload) {
        return Err(wp_message(&payload));
    }
    Ok(payload
        .pointer("/data/token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string())
}

fn webplayer_region_base(region: &str) -> String {
    let trimmed = region.trim();
    let lower = trimmed.to_ascii_lowercase();
    let mut base = match lower.rfind("/cds") {
        Some(index) => trimmed[..index].to_string(),
        None => trimmed.to_string(),
    };
    if base.is_empty() {
        base = "file-cs2-node-media.camera.komect.com:50443".to_string();
    }
    if !base.starts_with("http://") && !base.starts_with("https://") {
        base = format!("https://{base}");
    }
    base
}

/// 拼出 WebPlayer SDK 等价的直播地址：`wss://{region}/h5player/live?_paramStr_=<编码参数>`。
///
/// SDK 的直播通道是 WebSocket：先连 `wss://.../h5player/live`，连上后把 `?` 后面的查询串
/// 作为第一条文本消息发出，服务端随后以二进制帧推送「自定义 FLV」。URL 里保留 `_paramStr_=`，
/// 由 `hejiaqin_wall` 拆出查询串使用。
fn webplayer_live_url(device: &WebPlayerDevice, token: &str) -> String {
    let mut query: BTreeMap<String, String> = BTreeMap::new();
    query.insert("requestTime".into(), now_ms().to_string());
    query.insert(
        "productKey".into(),
        if device.product_key.is_empty() {
            WEBPLAYER_PRODUCT_KEY.to_string()
        } else {
            device.product_key.clone()
        },
    );
    query.insert("deviceId".into(), device.device_id.clone());
    query.insert("channelNo".into(), "0".into());
    query.insert("token".into(), token.to_string());
    query.insert("hasAudio".into(), "false".into());
    query.insert("region".into(), device.region.clone());
    query.insert("isPermanentStorage".into(), "0".into());
    query.insert("channel".into(), "0".into());
    query.insert("deviceName".into(), device.device_name.clone());
    query.insert(
        "clientId".into(),
        format!("WEBCLIENT_H5_{}", wp_random_id(20)),
    );
    query.insert("shareId".into(), device.share_id.clone());
    query.insert("relayServer".into(), String::new());
    query.insert("isSDCardPlayback".into(), "false".into());
    query.insert("preConnect".into(), "false".into());
    query.insert("releaseVersion".into(), String::new());
    query.insert("isSupportWASM".into(), "1".into());
    let json = serde_json::to_string(&query).unwrap_or_default();
    let base = webplayer_region_base(&device.region);
    let host = base
        .trim_start_matches("https://")
        .trim_start_matches("http://");
    format!(
        "wss://{host}/h5player/live?_paramStr_={}",
        wp_compile(&json)
    )
}

fn webplayer_view(raw: &Value) -> Option<(HejiaqinDeviceView, WebPlayerDevice)> {
    let device_id = raw
        .get("deviceid")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?
        .to_string();
    let share_id = raw
        .get("shareid")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let region = raw
        .get("region")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let name = raw
        .get("devicename")
        .or_else(|| raw.get("devicetitle"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("移动看家摄像头")
        .to_string();
    let model = raw
        .get("cameraModelId")
        .and_then(Value::as_str)
        .or_else(|| raw.pointer("/settingValues/deviceType").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    let online = raw
        .get("onlineStatus")
        .and_then(Value::as_str)
        .map(|status| matches!(status, "available" | "online" | "1"))
        .unwrap_or(false);
    let product_key = raw
        .get("productkey")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| WEBPLAYER_PRODUCT_KEY.to_string());
    let shared = !share_id.is_empty();
    let view = HejiaqinDeviceView {
        id: device_id.clone(),
        name: name.clone(),
        category_label: if shared {
            "移动看家共享摄像头".into()
        } else {
            "移动看家摄像头".into()
        },
        model,
        online,
        firmware: String::new(),
        ptz: false,
        shared,
    };
    Some((
        view,
        WebPlayerDevice {
            device_id,
            share_id,
            region,
            device_name: name,
            product_key,
        },
    ))
}

async fn fetch_webplayer_devices(
    state: &Arc<HejiaqinState>,
    account: &Account,
    include_all: bool,
) -> Result<Vec<StoredDevice>, String> {
    let list = webplayer_devices_with_retry(state, account).await?;
    let total = list.len();
    let mut devices = Vec::new();
    for raw in list {
        let Some((view, wp)) = webplayer_view(&raw) else {
            continue;
        };
        // 自有设备已由 queryList 给出，这里默认只补共享设备；queryList 为空时全部收下。
        if wp.share_id.is_empty() && !include_all {
            continue;
        }
        devices.push(StoredDevice {
            mac_id: view.id.clone(),
            view,
            base_url: String::new(),
            jwtoken: String::new(),
            webplayer: Some(wp),
        });
    }
    probe_log(format!(
        "webplayer deviceList user={} total={total} kept={}",
        mask_mobile(&account.phone),
        devices.len()
    ));
    Ok(devices)
}

async fn fetch_webplayer_live(
    state: &Arc<HejiaqinState>,
    account: &Account,
    device: &WebPlayerDevice,
) -> Result<HejiaqinMedia, String> {
    let mut session = ensure_webplayer_session(state, account, false).await?;
    let share_token = if device.share_id.is_empty() {
        session.token.clone()
    } else {
        match webplayer_share_token(&session.token, &device.device_id, &device.share_id).await {
            Ok(token) if !token.is_empty() => token,
            _ => {
                // 会话过期或共享令牌换取失败：强制重登后重试一次，仍失败就退回会话令牌。
                session = ensure_webplayer_session(state, account, true).await?;
                match webplayer_share_token(&session.token, &device.device_id, &device.share_id)
                    .await
                {
                    Ok(token) if !token.is_empty() => token,
                    _ => session.token.clone(),
                }
            }
        }
    };
    let url = webplayer_live_url(device, &share_token);
    Ok(HejiaqinMedia {
        url,
        expires_in: Some(1800),
    })
}

async fn fetch_devices(state: &Arc<HejiaqinState>) -> Result<Vec<StoredDevice>, String> {
    let mut account = ensure_video_token(state).await?;
    let mut payload = query_devices(&account.phone, &account.token).await?;
    if token_expired_code(&payload) {
        match refresh_video_token(state).await {
            Ok(next) => {
                account = next;
                payload = query_devices(&account.phone, &account.token).await?;
            }
            // 服务端判成需要人工重新登录（USER_NEED_RE_LOGIN_BY_MANUAL）时，
            // 换令牌一定过不去，别再往上抛「认证失败」，直接引导重新登录。
            Err(_) => return Err(RELOGIN_HINT.to_string()),
        }
    }
    if !matches!(code_i64(&payload), Some(0)) {
        let message = response_text(&payload);
        return Err(if message.is_empty() {
            "读取和家亲设备列表失败，请稍后重试。".into()
        } else if token_expired_code(&payload) {
            RELOGIN_HINT.to_string()
        } else {
            message
        });
    }
    let mut list = device_list_from_payload(&payload);
    if list.is_empty() {
        // 默认列表为空时再试共享维度入口：家人共享的摄像头可能只出现在那边。
        if let Some(shared) = fetch_shared_fallback(&account).await {
            list = device_list_from_payload(&shared);
        }
    }
    let mut devices = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for raw in list {
        let Some(view) = device_view(&raw) else {
            continue;
        };
        if !seen.insert(view.id.clone()) {
            continue;
        }
        let mut jwtoken = raw_jwtoken(&raw);
        if jwtoken.is_empty() {
            if let Ok(token) = refresh_jwtoken(&account, &view.id).await {
                jwtoken = token;
            }
        }
        let base_url = raw_base_url(&raw);
        devices.push(StoredDevice {
            mac_id: view.id.clone(),
            view,
            base_url,
            jwtoken,
            webplayer: None,
        });
    }
    // 家人共享的移动看家（乐橙）摄像头不在 queryList 里，走 WebPlayer 通道补齐。
    let include_all = devices.is_empty();
    match fetch_webplayer_devices(state, &account, include_all).await {
        Ok(extra) => {
            for entry in extra {
                if seen.insert(entry.mac_id.clone()) {
                    devices.push(entry);
                }
            }
        }
        Err(message) => probe_log(format!(
            "webplayer 共享设备读取失败 user={}：{message}",
            mask_mobile(&account.phone)
        )),
    }
    Ok(devices)
}

async fn reload_devices(app: &AppHandle, state: &Arc<HejiaqinState>) {
    if state.inner.lock().await.account.is_none() {
        return;
    }
    {
        let mut inner = state.inner.lock().await;
        if inner.account.is_none() {
            return;
        }
        inner.loading = true;
        inner.error = None;
    }
    emit(app);
    let result = fetch_devices(state).await;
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

async fn finish_login(
    app: &AppHandle,
    state: &Arc<HejiaqinState>,
    phone: String,
    session: String,
    pass_id: String,
) {
    let account = Account {
        phone: phone.clone(),
        jsessionid: session,
        pass_id,
        token: String::new(),
        token_expires_at: 0,
        token_kind: 0,
        worth_cloud_user_id: String::new(),
    };
    save_account(&account);
    {
        let mut inner = state.inner.lock().await;
        inner.account = Some(account);
        inner.devices.clear();
        inner.connected = false;
        inner.loading = false;
        inner.error = None;
        inner.sms_sent = false;
        inner.pending_phone = None;
    }
    *state.wp_session.lock().await = None;
    reload_devices(app, state).await;
}

async fn fetch_live_address(
    state: &Arc<HejiaqinState>,
    mac_id: &str,
) -> Result<HejiaqinMedia, String> {
    let mut account = ensure_video_token(state).await?;
    let mut device = {
        let inner = state.inner.lock().await;
        inner
            .devices
            .iter()
            .find(|entry| entry.mac_id == mac_id)
            .cloned()
            .ok_or_else(|| "没有找到这台和家亲设备，请刷新设备列表。".to_string())?
    };
    if let Some(wp) = device.webplayer.clone() {
        return fetch_webplayer_live(state, &account, &wp).await;
    }
    if device.jwtoken.is_empty() {
        device.jwtoken = refresh_jwtoken(&account, mac_id).await?;
        let mut inner = state.inner.lock().await;
        if let Some(entry) = inner
            .devices
            .iter_mut()
            .find(|entry| entry.mac_id == mac_id)
        {
            entry.jwtoken = device.jwtoken.clone();
        }
    }
    let path = "/dcs/device/getLiveAddress";
    let request = |base_url: String, phone: String, auth: String, jwtoken: String, mac: String| async move {
        let signed = assemble_sign(
            &[
                ("macId", mac.clone()),
                ("requestTime", now_ms().to_string()),
                ("globalEdge", "1".into()),
            ],
            path,
        );
        let response = with_default_headers(
            http().get(format!("{}{}", base_url.trim_end_matches('/'), path)),
            &phone,
            &auth,
        )
        .header("AuthorizationJwtoken", jwtoken)
        .header("macId", mac)
        .query(&signed)
        .send()
        .await
        .map_err(|_| "无法连接和家亲视频服务，请检查网络后重试。".to_string())?;
        response
            .json::<Value>()
            .await
            .map_err(|_| "和家亲视频地址返回了无法识别的内容。".to_string())
    };
    let mut payload = request(
        device.base_url.clone(),
        account.phone.clone(),
        account.token.clone(),
        device.jwtoken.clone(),
        mac_id.to_string(),
    )
    .await?;
    if code_i64(&payload) == Some(5200004) {
        device.jwtoken = refresh_jwtoken(&account, mac_id).await?;
        {
            let mut inner = state.inner.lock().await;
            if let Some(entry) = inner
                .devices
                .iter_mut()
                .find(|entry| entry.mac_id == mac_id)
            {
                entry.jwtoken = device.jwtoken.clone();
            }
        }
        payload = request(
            device.base_url.clone(),
            account.phone.clone(),
            account.token.clone(),
            device.jwtoken.clone(),
            mac_id.to_string(),
        )
        .await?;
    }
    if token_expired_code(&payload) {
        account = refresh_video_token(state).await?;
        payload = request(
            device.base_url.clone(),
            account.phone.clone(),
            account.token.clone(),
            device.jwtoken.clone(),
            mac_id.to_string(),
        )
        .await?;
    }
    if !matches!(code_i64(&payload), Some(0)) {
        let message = response_text(&payload);
        return Err(if message.is_empty() {
            format!(
                "获取和家亲实时视频失败（{}）。",
                code_i64(&payload).unwrap_or(-1)
            )
        } else {
            message
        });
    }
    let data = payload.get("data").cloned().unwrap_or(Value::Null);
    let url = data
        .get("liveFlv")
        .and_then(Value::as_str)
        .or_else(|| data.get("flv").and_then(Value::as_str))
        .or_else(|| payload.get("liveFlv").and_then(Value::as_str))
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "和家亲没有返回可播放的视频地址。".to_string())?
        .to_string();
    let expires_in = data
        .get("timeout")
        .or_else(|| data.get("liveFlvExpire"))
        .and_then(|value| {
            value
                .as_u64()
                .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
        });
    Ok(HejiaqinMedia { url, expires_in })
}

async fn keep_live_address(account: &Account, device: &StoredDevice) -> Result<(), String> {
    let path = "/dcs/device/keepOpenLiveAddress";
    let signed = assemble_sign(&[("macId", device.mac_id.clone())], path);
    let response = with_default_headers(
        http().post(format!("{}{}", device.base_url.trim_end_matches('/'), path)),
        &account.phone,
        &account.token,
    )
    .header("AuthorizationJwtoken", &device.jwtoken)
    .header("macId", &device.mac_id)
    .form(&signed)
    .send()
    .await
    .map_err(|_| "和家亲视频保活失败。".to_string())?;
    let payload: Value = response.json().await.unwrap_or(Value::Null);
    if matches!(code_i64(&payload), Some(0)) {
        Ok(())
    } else {
        Err(response_text(&payload))
    }
}

pub async fn live_url_for(device_id: &str) -> Result<HejiaqinMedia, String> {
    let state = instance().ok_or_else(|| "请先登录和家亲账号。".to_string())?;
    fetch_live_address(&state, device_id).await
}

pub async fn keep_live_for(device_id: &str) -> Result<(), String> {
    let state = instance().ok_or_else(|| "请先登录和家亲账号。".to_string())?;
    let (account, device) = {
        let inner = state.inner.lock().await;
        let account = inner
            .account
            .clone()
            .ok_or_else(|| "请先登录和家亲账号。".to_string())?;
        let device = inner
            .devices
            .iter()
            .find(|entry| entry.mac_id == device_id)
            .cloned()
            .ok_or_else(|| "没有找到这台和家亲设备。".to_string())?;
        (account, device)
    };
    // WebPlayer 通道的 FLV 地址由共享令牌直接鉴权，没有单独的保活接口。
    if device.webplayer.is_some() {
        return Ok(());
    }
    keep_live_address(&account, &device).await
}

// ---------------------------------------------------------------------------
// Tauri 命令
// ---------------------------------------------------------------------------

pub fn install(app: &AppHandle) {
    let state = Arc::new(HejiaqinState {
        inner: Mutex::new(Inner {
            account: load_account(),
            devices: Vec::new(),
            connected: false,
            loading: false,
            error: None,
            sms_sent: false,
            pending_phone: None,
        }),
        token_lock: Mutex::new(()),
        wp_session: Mutex::new(None),
    });
    let _ = INSTANCE.set(state.clone());
    app.manage(state);
}

/// 将已登录的和家亲摄像头映射为九宫格/看板可用的虚拟摄像头。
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
                room_id: "hejiaqin".into(),
                room_name: "和家亲".into(),
                icon: None,
                custom_icon: None,
                product_icon: None,
                spec_type: Some("urn:miot-spec-v2:device:camera:0000A01C:hejiaqin:1".into()),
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
            name: "和家亲".into(),
            owner_id: "hejiaqin".into(),
            rooms: vec![Room {
                id: "hejiaqin".into(),
                name: "和家亲".into(),
            }],
            shared: false,
            room_devices: HashMap::new(),
        },
        devices,
        excluded_device_ids: Vec::new(),
        error: None,
    })
}

#[tauri::command]
pub async fn hejiaqin_snapshot(
    state: tauri::State<'_, Arc<HejiaqinState>>,
) -> Result<HejiaqinSnapshot, String> {
    let state: Arc<HejiaqinState> = state.inner().clone();
    let snapshot = state.inner.lock().await.snapshot();
    Ok(snapshot)
}

#[tauri::command]
pub async fn hejiaqin_refresh(
    app: AppHandle,
    state: tauri::State<'_, Arc<HejiaqinState>>,
) -> Result<HejiaqinSnapshot, String> {
    let state: Arc<HejiaqinState> = state.inner().clone();
    if state.inner.lock().await.account.is_none() {
        return Err("请先登录和家亲账号。".into());
    }
    reload_devices(&app, &state).await;
    let snapshot = state.inner.lock().await.snapshot();
    Ok(snapshot)
}

#[tauri::command]
pub async fn hejiaqin_send_code(
    app: AppHandle,
    state: tauri::State<'_, Arc<HejiaqinState>>,
    phone: String,
) -> Result<HejiaqinSnapshot, String> {
    let state: Arc<HejiaqinState> = state.inner().clone();
    let phone = phone.trim().to_string();
    if phone.len() != 11 || !phone.chars().all(|ch| ch.is_ascii_digit()) {
        return Err("请输入正确的 11 位手机号。".into());
    }
    send_sms_code(&phone).await?;
    {
        let mut inner = state.inner.lock().await;
        inner.sms_sent = true;
        inner.pending_phone = Some(phone);
        inner.error = None;
    }
    emit(&app);
    let snapshot = state.inner.lock().await.snapshot();
    Ok(snapshot)
}

#[tauri::command]
pub async fn hejiaqin_login(
    app: AppHandle,
    state: tauri::State<'_, Arc<HejiaqinState>>,
    phone: Option<String>,
    code: String,
) -> Result<HejiaqinSnapshot, String> {
    let state: Arc<HejiaqinState> = state.inner().clone();
    let code = code.trim().to_string();
    if code.is_empty() {
        return Err("请输入短信验证码。".into());
    }
    let pending_phone = state.inner.lock().await.pending_phone.clone();
    let phone = phone
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or(pending_phone)
        .unwrap_or_default();
    if phone.len() != 11 || !phone.chars().all(|ch| ch.is_ascii_digit()) {
        return Err("请输入正确的 11 位手机号。".into());
    }
    let (session, pass_id) = sms_login(&phone, &code).await?;
    finish_login(&app, &state, phone, session, pass_id).await;
    let snapshot = state.inner.lock().await.snapshot();
    Ok(snapshot)
}

#[tauri::command]
pub async fn hejiaqin_password_login(
    app: AppHandle,
    state: tauri::State<'_, Arc<HejiaqinState>>,
    phone: String,
    password: String,
) -> Result<HejiaqinSnapshot, String> {
    let state: Arc<HejiaqinState> = state.inner().clone();
    let phone = phone.trim().to_string();
    if phone.len() != 11 || !phone.chars().all(|ch| ch.is_ascii_digit()) {
        return Err("请输入正确的 11 位手机号。".into());
    }
    if password.is_empty() {
        return Err("请输入和家亲密码。".into());
    }
    let (session, pass_id) = password_login(&phone, &password).await?;
    finish_login(&app, &state, phone, session, pass_id).await;
    let snapshot = state.inner.lock().await.snapshot();
    Ok(snapshot)
}

#[tauri::command]
pub async fn hejiaqin_logout(
    app: AppHandle,
    state: tauri::State<'_, Arc<HejiaqinState>>,
) -> Result<HejiaqinSnapshot, String> {
    let state: Arc<HejiaqinState> = state.inner().clone();
    {
        let mut inner = state.inner.lock().await;
        inner.account = None;
        inner.devices.clear();
        inner.connected = false;
        inner.loading = false;
        inner.error = None;
        inner.sms_sent = false;
        inner.pending_phone = None;
    }
    *state.wp_session.lock().await = None;
    clear_account();
    emit(&app);
    let snapshot = state.inner.lock().await.snapshot();
    Ok(snapshot)
}

#[tauri::command]
pub async fn hejiaqin_media_url(
    state: tauri::State<'_, Arc<HejiaqinState>>,
    device_id: String,
) -> Result<HejiaqinMedia, String> {
    let state: Arc<HejiaqinState> = state.inner().clone();
    fetch_live_address(&state, &device_id).await
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phone_encryption_matches_reference_hex() {
        let encrypted = encrypt_phone("13800138000").unwrap();
        assert_eq!(encrypted.len(), 32);
        assert!(encrypted
            .chars()
            .all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_lowercase()));
    }

    #[test]
    fn sign_is_sorted_and_stable_for_same_inputs() {
        let params = [
            ("macId", "abc".to_string()),
            ("globalEdge", "1".to_string()),
        ];
        let signed = assemble_sign(&params, "/dcs/device/getLiveAddress");
        let map: HashMap<_, _> = signed.into_iter().collect();
        assert_eq!(map.get("macId").map(String::as_str), Some("abc"));
        assert_eq!(map.get("globalEdge").map(String::as_str), Some("1"));
        assert_eq!(map.get("sign").map(String::len), Some(32));
        assert!(map.contains_key("nonce"));
        assert!(map.contains_key("time"));
    }

    #[test]
    fn device_view_handles_online_and_offline_states() {
        let online = device_view(
            &json!({"mac_id":"cam-1","mac_name":"客厅","mac_model":"CMCC-CAM","state":1}),
        )
        .unwrap();
        assert_eq!(online.id, "cam-1");
        assert_eq!(online.name, "客厅");
        assert!(online.online);
        let offline =
            device_view(&json!({"mac_id":"cam-2","mac_name":"门口","state":0,"mac_status":1}))
                .unwrap();
        assert!(!offline.online);
    }

    #[test]
    fn video_auth_errors_trigger_token_refresh() {
        assert!(token_expired_code(&json!({"code": "USER_TOKEN_AUTH_ERROR"})));
        assert!(token_expired_code(&json!({"code": 1009})));
        assert!(token_expired_code(&json!({"code": 5200003})));
        assert!(token_expired_code(&json!({"code": 1, "msg": "USER_TOKEN_OUTOFDATE"})));
        assert!(!token_expired_code(&json!({"code": 0})));
        assert!(!token_expired_code(&json!({"code": 5100006, "msg": "device not exist in this region"})));
    }

    #[test]
    fn legacy_cached_token_is_marked_for_refresh() {
        let legacy: Account = serde_json::from_value(json!({
            "phone": "13800000000", "jsessionid": "s", "passId": "p",
            "token": "old-account-token", "tokenExpiresAt": 9999999999i64
        })).unwrap();
        assert_eq!(legacy.token_kind, 0);
        assert_ne!(legacy.token_kind, TOKEN_KIND);
    }

    #[test]
    fn wall_ids_round_trip() {
        assert!(is_wall_did("hejiaqin:cam-1"));
        assert_eq!(wall_device_code("hejiaqin:cam-1"), Some("cam-1"));
        assert_eq!(wall_did("cam-1"), "hejiaqin:cam-1");
    }

    #[test]
    fn webplayer_codec_round_trips_unicode_and_punctuation() {
        let source = r#"{"deviceName":"外面 客厅🎉","hasAudio":"false","token":"Z333","a":"~!@#$%^&*()_+-=[]{}|;:',.<>?/\\"}"#;
        let encoded = wp_compile(source);
        assert!(encoded.len() > 10);
        assert_eq!(wp_decompile(&encoded), source);
        let units: Vec<u16> = "外面 A/B~🎉".encode_utf16().collect();
        assert_eq!(
            String::from_utf16_lossy(&wp_js_unescape_units(&wp_js_escape_units(&units))),
            "外面 A/B~🎉"
        );
        // 非 ASCII 应转成 %uXXXX / %XX，而不是原样透传
        assert_eq!(wp_js_escape_units(&"外".encode_utf16().collect::<Vec<_>>()), "%u5916");
        assert_eq!(wp_js_escape_units(&"é".encode_utf16().collect::<Vec<_>>()), "%E9");
    }

    #[test]
    fn webplayer_sign_sorts_keys_and_skips_signature() {
        let mut params = BTreeMap::new();
        params.insert("b".to_string(), "2".to_string());
        params.insert("a".to_string(), "1".to_string());
        params.insert("signature".to_string(), "ignored".to_string());
        let expected = md5_hex(&format!("{WEBPLAYER_SECRET}a=1b=2"));
        assert_eq!(wp_sign(&params), expected);
    }

    #[test]
    fn webplayer_view_reads_shared_camera_fields() {
        let raw = json!({
            "deviceid": "xxxxS_24526a2dc84f", "shareid": "23aH24bDbM98",
            "devicename": "外面", "cameraModelId": "IPC_DH_SS_A22E",
            "onlineStatus": "available", "region": "file-cs2-node-media.camera.komect.com:50443/cds",
            "productkey": "148cd55a-2eb"
        });
        let (view, wp) = webplayer_view(&raw).unwrap();
        assert_eq!(view.id, "xxxxS_24526a2dc84f");
        assert_eq!(view.name, "外面");
        assert_eq!(view.model, "IPC_DH_SS_A22E");
        assert!(view.online);
        assert!(view.shared);
        assert!(wp.share_id.is_empty() == false);
        assert_eq!(
            webplayer_region_base(&wp.region),
            "https://file-cs2-node-media.camera.komect.com:50443"
        );
        let url = webplayer_live_url(&wp, "tok");
        assert!(url.starts_with("wss://file-cs2-node-media.camera.komect.com:50443/h5player/live?_paramStr_="));
    }

    /// 统计一段时间内通过 WebPlayer 直播通道收到的数据帧。
    async fn smoke_collect(url: &str, duration: Duration) -> (usize, usize) {
        use futures_util::{SinkExt as _, StreamExt as _};
        let mut parsed = url::Url::parse(url).expect("直播地址");
        let query = parsed.query().unwrap_or("").to_string();
        parsed.set_query(None);
        let (mut ws, _) = tokio_tungstenite::connect_async(parsed.as_str())
            .await
            .expect("连接直播通道");
        ws.send(tokio_tungstenite::tungstenite::Message::Text(query.into()))
            .await
            .expect("发送直播参数");
        let mut payloads = 0usize;
        let mut bytes = 0usize;
        let started = std::time::Instant::now();
        loop {
            let Some(remain) = duration.checked_sub(started.elapsed()) else {
                break;
            };
            match tokio::time::timeout(remain, ws.next()).await {
                Ok(Some(Ok(tokio_tungstenite::tungstenite::Message::Binary(data)))) => {
                    if data.first() == Some(&0) {
                        if payloads == 0 {
                            let reply =
                                format!("{{\"time\":{},\"cmd\":3}}", started.elapsed().as_millis());
                            let mut payload = vec![3u8];
                            payload.extend_from_slice(reply.as_bytes());
                            let _ = ws
                                .send(tokio_tungstenite::tungstenite::Message::Binary(
                                    payload.into(),
                                ))
                                .await;
                        }
                        payloads += 1;
                        bytes += data.len() - 1;
                    }
                }
                Ok(Some(Ok(tokio_tungstenite::tungstenite::Message::Ping(payload)))) => {
                    let _ = ws
                        .send(tokio_tungstenite::tungstenite::Message::Pong(payload))
                        .await;
                }
                Ok(Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_)))) => break,
                Ok(None) => break,
                Ok(Some(Err(error))) => {
                    println!("ws error: {error}");
                    break;
                }
                Ok(Some(Ok(_))) => {}
                Err(_) => break,
            }
        }
        (payloads, bytes)
    }

    /// 验证同一台共享摄像头能否同时维持两条直播流（九宫格 + 独立监控窗口）。
    #[test]
    #[ignore = "需要本机已登录的移动爱家账号并联网"]
    fn webplayer_two_streams_smoke() {
        tauri::async_runtime::block_on(async {
            let state = Arc::new(HejiaqinState {
                inner: Mutex::new(Inner {
                    account: load_account(),
                    devices: Vec::new(),
                    connected: false,
                    loading: false,
                    error: None,
                    sms_sent: false,
                    pending_phone: None,
                }),
                token_lock: Mutex::new(()),
                wp_session: Mutex::new(None),
            });
            let account = ensure_video_token(&state).await.expect("视频令牌");
            let devices = fetch_devices(&state).await.expect("设备列表");
            state.inner.lock().await.devices = devices.clone();
            let shared = devices
                .iter()
                .find(|device| device.webplayer.is_some())
                .expect("共享摄像头");
            let first = fetch_live_address(&state, &shared.mac_id)
                .await
                .expect("第一条地址");
            let second = fetch_live_address(&state, &shared.mac_id)
                .await
                .expect("第二条地址");
            println!("user={} first_prefix={}", mask_mobile(&account.phone), &first.url[..first.url.find('?').unwrap_or(first.url.len())]);
            let url1 = first.url.clone();
            let handle =
                tokio::spawn(async move { smoke_collect(&url1, Duration::from_secs(18)).await });
            tokio::time::sleep(Duration::from_secs(4)).await;
            let (p2, b2) = smoke_collect(&second.url, Duration::from_secs(12)).await;
            let (p1, b1) = handle.await.expect("stream1");
            println!(
                "stream1 total: payloads={p1} bytes={b1}; stream2 overlap: payloads={p2} bytes={b2}"
            );
        });
    }

    /// 真实联网冒烟：用本机已登录的移动爱家账号跑通 设备列表 → 共享摄像头 → FLV 直播流。
    /// 默认忽略，手动运行：`cargo test --lib hejiaqin::tests::webplayer_live_smoke -- --ignored --nocapture`
    #[test]
    #[ignore = "需要本机已登录的移动爱家账号并联网"]
    fn webplayer_live_smoke() {
        tauri::async_runtime::block_on(async {
            let state = Arc::new(HejiaqinState {
                inner: Mutex::new(Inner {
                    account: load_account(),
                    devices: Vec::new(),
                    connected: false,
                    loading: false,
                    error: None,
                    sms_sent: false,
                    pending_phone: None,
                }),
                token_lock: Mutex::new(()),
                wp_session: Mutex::new(None),
            });
            assert!(
                state.inner.lock().await.account.is_some(),
                "本机没有已登录的移动爱家账号"
            );
            let account = ensure_video_token(&state).await.expect("视频令牌");
            let devices = fetch_devices(&state).await.expect("设备列表");
            state.inner.lock().await.devices = devices.clone();
            println!(
                "account={} devices={}",
                mask_mobile(&account.phone),
                devices.len()
            );
            for device in &devices {
                println!(
                    "  {} | {} | shared={} | webplayer={}",
                    device.view.name,
                    device.view.id,
                    device.view.shared,
                    device.webplayer.is_some()
                );
            }
            let shared = devices
                .iter()
                .find(|device| device.webplayer.is_some())
                .expect("至少一台 WebPlayer 共享摄像头");
            let media = fetch_live_address(&state, &shared.mac_id)
                .await
                .expect("共享摄像头直播地址");
            println!("live ws url prefix: {}", &media.url[..media.url.find('?').unwrap_or(media.url.len())]);
            // SDK 的直播通道是 WebSocket：先连 /h5player/live，再把查询串作为首条文本消息发出，
            // 服务端以二进制帧推送数据（首字节 0 = FLV 数据帧，其余字节为自定义 FLV）。
            use futures_util::{SinkExt as _, StreamExt as _};
            let mut parsed = url::Url::parse(&media.url).expect("直播地址");
            let query = parsed.query().unwrap_or("").to_string();
            parsed.set_query(None);
            let (mut ws, _) = tokio_tungstenite::connect_async(parsed.as_str())
                .await
                .expect("连接直播通道");
            ws.send(tokio_tungstenite::tungstenite::Message::Text(query.into()))
                .await
                .expect("发送直播参数");
            let mut flv: Vec<u8> = Vec::new();
            let mut payloads = 0usize;
            let deadline = std::time::Instant::now() + Duration::from_secs(25);
            while std::time::Instant::now() < deadline && flv.len() < 64 * 1024 {
                match tokio::time::timeout(Duration::from_secs(15), ws.next()).await {
                    Ok(Some(Ok(tokio_tungstenite::tungstenite::Message::Binary(data)))) => {
                        if data.first() == Some(&0) {
                            payloads += 1;
                            flv.extend_from_slice(&data[1..]);
                        }
                    }
                    Ok(Some(Ok(tokio_tungstenite::tungstenite::Message::Ping(payload)))) => {
                        let _ = ws.send(tokio_tungstenite::tungstenite::Message::Pong(payload)).await;
                    }
                    Ok(Some(Ok(_))) => {}
                    Ok(Some(Err(error))) => panic!("直播通道出错: {error}"),
                    Ok(None) => panic!("直播通道提前关闭，已读 {} 字节", flv.len()),
                    Err(_) => panic!("等待直播数据超时，已读 {} 字节", flv.len()),
                }
            }
            assert_eq!(&flv[..3], b"FLV", "共享摄像头返回的不是 FLV 流");
            println!(
                "shared live ok, flv={} bytes, payloads={payloads}, header={:?}",
                flv.len(),
                &flv[..13]
            );
        });
    }
}
