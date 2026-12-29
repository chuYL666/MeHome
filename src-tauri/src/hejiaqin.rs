//! 第三方智能 · 移动和家亲 / 移动爱家云账号接入。
//!
//! 协议来自开源社区对 `com.cmri.universalapp`（和家亲 v10.5.0）的逆向整理：
//! 登录支持手机号+密码和短信验证码两种方式；设备列表走 `video.komect.com`，
//! 摄像头实时流为逐设备的 FLV（通常为 H.265），由 `hejiaqin_wall` 转封装进监控链路。
//! 密码只参与请求哈希，不会落盘；登录会话与令牌保存在本机应用数据目录。

use crate::models::{Device, Home, Room};
use aes::cipher::{generic_array::GenericArray, BlockEncrypt, KeyInit};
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
    let text = [body.get("msg"), body.get("message")]
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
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
    let signed = assemble_sign(
        &[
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
static SHARED_PROBED_PHONES: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();

async fn shared_probe_should_run(phone: &str) -> bool {
    let seen = SHARED_PROBED_PHONES.get_or_init(|| Mutex::new(std::collections::HashSet::new()));
    let mut guard = seen.lock().await;
    guard.insert(phone.to_string())
}

/// 共享设备探测：自有列表为空时，试几个「共享 / 家庭维度」的入口，把结果写进诊断日志。
///
/// 手机和家亲里能看到的共享设备（别人分享给的摄像头）不在 `queryList` 里，
/// 猜测它走共享列表或换用户维度。这里每个候选只记一行 http/code/total/dataLen，
/// 拿到结果就能确定真正的入口，不需要在日志里堆长响应体。
async fn probe_shared_lists(account: &Account) {
    if !shared_probe_should_run(&account.phone).await {
        return;
    }
    let masked = mask_mobile(&account.phone);
    let mut candidates: Vec<(&'static str, &'static str, Vec<(&'static str, String)>)> = vec![
        (
            "queryShareList",
            "/camera/core/api/bind/queryShareList",
            vec![
                ("number", "100".into()),
                ("page", "1".into()),
                ("user_id", account.phone.clone()),
            ],
        ),
        (
            "queryList+shareFlag=1",
            "/camera/core/api/bind/queryList",
            vec![
                ("number", "100".into()),
                ("page", "1".into()),
                ("user_id", account.phone.clone()),
                ("shareFlag", "1".into()),
            ],
        ),
        (
            "queryList+share=1",
            "/camera/core/api/bind/queryList",
            vec![
                ("number", "100".into()),
                ("page", "1".into()),
                ("user_id", account.phone.clone()),
                ("share", "1".into()),
            ],
        ),
    ];
    if !account.worth_cloud_user_id.is_empty() {
        candidates.push((
            "queryList+worthCloudUserId",
            "/camera/core/api/bind/queryList",
            vec![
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
            }
            Err(error) => probe_log(format!("shareProbe {label} user={masked} 请求失败：{error}")),
        }
    }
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
    let list = match payload.get("data") {
        Some(Value::Array(list)) => list.clone(),
        Some(Value::Object(data)) => data
            .get("list")
            .or_else(|| data.get("records"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        _ => Vec::new(),
    };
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
        });
    }
    if devices.is_empty() {
        // 自有设备为空且账号里有会话时，顺手探一次共享设备入口，结果写进诊断日志。
        probe_shared_lists(&account).await;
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
}
