//! 第三方智能 · 科沃斯 ECOVACS 云账号接入。
//!
//! 使用科沃斯 App 账号（大陆版手机号/邮箱 + 密码）登录：先通过 REST 接口换取
//! 用户令牌，再拉取账号下的设备并调用 `iot/devmanager.do` 查询状态、下发清扫
//! 指令。协议参考开源 deebot-client（ecouser.net）。令牌只保存在本机应用数据
//! 目录，有效期约 7 天；过期后需要重新登录。

use md5::{Digest as _, Md5};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    sync::{Arc, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Mutex;
use uuid::Uuid;

const ACCOUNT_FILE: &str = "third-party-ecovacs-account-v1.json";
const CHANGE_EVENT: &str = "ecovacs-changed";
const REALM: &str = "ecouser.net";
const PORTAL_URL: &str = "https://portal.ecouser.net";
const CLIENT_KEY: &str = "1520391301804";
const CLIENT_SECRET: &str = "6c319b2a5cd3e66e39159c2e28f2fce9";
const AUTH_CLIENT_KEY: &str = "1520391491841";
const AUTH_CLIENT_SECRET: &str = "77ef58ce3afbe337da74aa8c5ab963a9";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    account: String,
    user_id: String,
    token: String,
    device_id: String,
    country: String,
    expires_at: i64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EcovacsDeviceView {
    pub id: String,
    pub name: String,
    pub device_name: String,
    pub class: String,
    pub resource: String,
    pub online: bool,
    pub battery: Option<u8>,
    pub state: String,
    pub state_label: String,
    pub paused: bool,
    pub charging: bool,
    pub error: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceRecord {
    id: String,
    name: String,
    device_name: String,
    class: String,
    resource: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EcovacsSnapshot {
    pub logged_in: bool,
    pub account: Option<String>,
    pub connected: bool,
    pub error: Option<String>,
    pub devices: Vec<EcovacsDeviceView>,
}

struct Inner {
    account: Option<Account>,
    devices: Vec<DeviceRecord>,
    views: Vec<EcovacsDeviceView>,
    connected: bool,
    error: Option<String>,
}

pub struct EcovacsState {
    inner: Mutex<Inner>,
}

impl EcovacsState {
    async fn snapshot(&self) -> EcovacsSnapshot {
        let inner = self.inner.lock().await;
        EcovacsSnapshot {
            logged_in: inner.account.is_some(),
            account: inner.account.as_ref().map(|account| mask_account(&account.account)),
            connected: inner.connected,
            error: inner.error.clone(),
            devices: if inner.account.is_some() { inner.views.clone() } else { Vec::new() },
        }
    }
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn md5_hex(text: &str) -> String {
    let mut hasher = Md5::new();
    hasher.update(text.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .user_agent("Dalvik/2.1.0 (Linux; U; Android 5.1.1; A5010 Build/LMY48Z)")
            .build()
            .expect("http client")
    })
}

fn mask_account(account: &str) -> String {
    let chars: Vec<char> = account.chars().collect();
    if chars.len() == 11 && chars.iter().all(|c| c.is_ascii_digit()) {
        format!("{}{}{}", chars[..3].iter().collect::<String>(), "****", chars[7..].iter().collect::<String>())
    } else if let Some((name, domain)) = account.split_once('@') {
        let head: String = name.chars().take(2).collect();
        format!("{head}***@{domain}")
    } else if chars.len() > 4 {
        format!("{}****{}", chars[..2].iter().collect::<String>(), chars[chars.len() - 2..].iter().collect::<String>())
    } else {
        account.to_string()
    }
}

fn account_path() -> Option<std::path::PathBuf> {
    crate::app_settings::directory().ok().map(|dir| dir.join(ACCOUNT_FILE))
}

fn load_account() -> Option<Account> {
    let path = account_path()?;
    let bytes = std::fs::read(path).ok()?;
    let account: Account = serde_json::from_slice(&bytes).ok()?;
    if account.expires_at > now() { Some(account) } else { None }
}

fn save_account(account: &Account) {
    if let Some(path) = account_path() {
        if let Ok(bytes) = serde_json::to_vec(account) {
            let _ = crate::app_settings::atomic_write(&path, &bytes);
        }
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

fn sign_params(
    mut params: Map<String, Value>,
    additional: &[(&str, &str)],
    key: &str,
    secret: &str,
) -> Map<String, Value> {
    let mut sign_data: Vec<(String, String)> = Vec::new();
    for (name, value) in additional {
        sign_data.push(((*name).to_string(), (*value).to_string()));
    }
    for (name, value) in params.iter() {
        let text = match value {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        };
        sign_data.push((name.clone(), text));
    }
    sign_data.sort_by(|a, b| a.0.cmp(&b.0));
    let mut joined = String::from(key);
    for (name, value) in &sign_data {
        joined.push_str(name);
        joined.push('=');
        joined.push_str(value);
    }
    joined.push_str(secret);
    params.insert("authSign".into(), Value::String(md5_hex(&joined)));
    params.insert("authAppkey".into(), Value::String(key.to_string()));
    params
}

fn meta(device_id: &str, country: &str) -> Vec<(&'static str, String)> {
    vec![
        ("lang", "EN".to_string()),
        ("appCode", "global_e".to_string()),
        ("appVersion", "1.6.3".to_string()),
        ("channel", "google_play".to_string()),
        ("deviceType", "1".to_string()),
        ("country", country.to_lowercase()),
        ("deviceId", device_id.to_string()),
    ]
}

fn ecovacs_country(country: &str) -> String {
    let upper = country.to_ascii_uppercase();
    if upper == "GB" { "UK".into() } else { upper }
}

fn continent_postfix(country: &str) -> &'static str {
    let upper = country.to_ascii_uppercase();
    if upper == "CN" { return ""; }
    match upper.as_str() {
        "AD" | "AT" | "BA" | "BE" | "BG" | "BY" | "CH" | "CY" | "CZ" | "DE" | "DK" | "EE" | "ES" | "FI" | "FR" | "GR" | "HR" | "HU" | "IE" | "IS" | "IT" | "LI" | "LT" | "LU" | "LV" | "MC" | "MD" | "ME" | "MK" | "MT" | "NL" | "NO" | "PL" | "PT" | "RO" | "RS" | "RU" | "SE" | "SI" | "SK" | "SM" | "TR" | "UA" | "GB" | "VA" => "eu",
        "AE" | "AF" | "AM" | "AZ" | "BD" | "BH" | "BN" | "BT" | "HK" | "ID" | "IL" | "IN" | "IQ" | "IR" | "JO" | "KG" | "KH" | "KP" | "KR" | "KW" | "KZ" | "LA" | "LB" | "LK" | "MM" | "MN" | "MO" | "MV" | "MY" | "NP" | "OM" | "PH" | "PK" | "QA" | "SA" | "SG" | "SY" | "TH" | "TJ" | "TM" | "TW" | "UZ" | "VN" | "YE" => "as",
        "AG" | "AI" | "AW" | "BB" | "BL" | "BM" | "BQ" | "BS" | "BZ" | "CA" | "CR" | "CU" | "CW" | "DM" | "DO" | "GD" | "GL" | "GP" | "GT" | "HN" | "HT" | "JM" | "KN" | "KY" | "LC" | "MF" | "MQ" | "MS" | "MX" | "NI" | "PA" | "PR" | "SV" | "SX" | "TC" | "TT" | "US" | "VC" | "VG" | "VI" => "na",
        _ => "ww",
    }
}

fn auth_json(account: &Account) -> Value {
    json!({
        "with": "users",
        "userid": account.user_id,
        "realm": REALM,
        "token": account.token,
        "resource": account.device_id,
    })
}

async fn portal_post(account: &Account, path: &str, mut body: Value, query: &[(&str, &str)]) -> Result<Value, String> {
    if let Some(map) = body.as_object_mut() {
        map.insert("auth".into(), auth_json(account));
    }
    let response = http()
        .post(format!("{PORTAL_URL}/api/{path}"))
        .query(query)
        .json(&body)
        .send()
        .await
        .map_err(|_| "无法连接科沃斯服务器，请检查网络后重试。".to_string())?;
    if !response.status().is_success() {
        return Err(format!("科沃斯服务器返回错误（{}）。", response.status().as_u16()));
    }
    response.json::<Value>().await.map_err(|_| "读取科沃斯服务器响应失败。".to_string())
}

async fn get_auth_value(url: &str, params: Map<String, Value>) -> Result<Value, String> {
    let response = http()
        .get(url)
        .query(&params)
        .send()
        .await
        .map_err(|_| "无法连接科沃斯服务器，请检查网络后重试。".to_string())?;
    if !response.status().is_success() {
        return Err(format!("科沃斯登录服务返回错误（{}）。", response.status().as_u16()));
    }
    let body: Value = response.json().await.map_err(|_| "读取科沃斯登录响应失败。".to_string())?;
    if body.get("code").and_then(Value::as_str) != Some("0000") {
        let message = body.get("msg").and_then(Value::as_str).unwrap_or("登录失败");
        return Err(format!("科沃斯登录失败：{message}"));
    }
    Ok(body.get("data").cloned().unwrap_or(Value::Null))
}

async fn login(account_name: &str, password: &str, country: &str) -> Result<Account, String> {
    let country_code = ecovacs_country(country);
    let country_lower = country_code.to_lowercase();
    let tld = if country_code == "CN" { "cn" } else { "com" };
    let device_id = Uuid::new_v4().to_string();
    let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0);
    let auth_timespan = (timestamp * 1000.0) as i64;

    let mut login_params = Map::new();
    login_params.insert("account".into(), json!(account_name));
    login_params.insert("password".into(), json!(md5_hex(password)));
    login_params.insert("requestId".into(), json!(md5_hex(&format!("{timestamp}"))));
    login_params.insert("authTimespan".into(), json!(auth_timespan));
    login_params.insert("authTimeZone".into(), json!("GMT-8"));
    let login_meta = meta(&device_id, &country_code);
    let additional: Vec<(&str, &str)> = login_meta.iter().map(|(key, value)| (*key, value.as_str())).collect();
    let signed = sign_params(login_params, &additional, CLIENT_KEY, CLIENT_SECRET);
    let mut login_url = format!(
        "https://gl-{country_lower}-api.ecovacs.{tld}/v1/private/{country_lower}/EN/{device_id}/global_e/1.6.3/google_play/1/user/login"
    );
    if country_code == "CN" { login_url.push_str("CheckMobile"); }
    let login_data = get_auth_value(&login_url, signed).await?;
    let user_id = login_data.get("uid").and_then(Value::as_str).ok_or_else(|| "科沃斯账号或密码不正确。".to_string())?.to_string();
    let access_token = login_data.get("accessToken").and_then(Value::as_str).ok_or_else(|| "科沃斯登录响应缺少令牌。".to_string())?.to_string();

    let mut auth_params = Map::new();
    auth_params.insert("uid".into(), json!(user_id));
    auth_params.insert("accessToken".into(), json!(access_token));
    auth_params.insert("bizType".into(), json!("ECOVACS_IOT"));
    auth_params.insert("deviceId".into(), json!(device_id));
    auth_params.insert("authTimespan".into(), json!(auth_timespan));
    let signed_auth = sign_params(auth_params, &[("openId", "global")], AUTH_CLIENT_KEY, AUTH_CLIENT_SECRET);
    let auth_data = get_auth_value(&format!("https://gl-{country_lower}-openapi.ecovacs.{tld}/v1/global/auth/getAuthCode"), signed_auth).await?;
    let auth_code = auth_data.get("authCode").map(|value| match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }).ok_or_else(|| "科沃斯登录响应缺少授权码。".to_string())?;

    let body = json!({
        "edition": "ECOGLOBLE",
        "userId": user_id,
        "token": auth_code,
        "realm": REALM,
        "resource": device_id,
        "org": if country_code == "CN" { "ECOCN" } else { "ECOWW" },
        "last": "",
        "country": if country_code == "CN" { "Chinese".to_string() } else { country_code.clone() },
        "todo": "loginByItToken",
    });
    let response = http()
        .post(format!("{PORTAL_URL}/api/users/user.do"))
        .json(&body)
        .send()
        .await
        .map_err(|_| "无法连接科沃斯服务器，请检查网络后重试。".to_string())?;
    let text: Value = response.json().await.map_err(|_| "读取科沃斯登录响应失败。".to_string())?;
    if text.get("result").and_then(Value::as_str) != Some("ok") {
        let message = text.get("error").and_then(Value::as_str).unwrap_or("登录失败");
        return Err(format!("科沃斯登录失败：{message}"));
    }
    let token = text.get("token").and_then(Value::as_str).ok_or_else(|| "科沃斯登录响应缺少访问令牌。".to_string())?.to_string();
    let final_user_id = text.get("userId").and_then(Value::as_str).map(str::to_string).unwrap_or(user_id);
    let last_ms = text.get("last").and_then(|value| match value {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.parse::<i64>().ok(),
        _ => None,
    }).unwrap_or(604_800_000);
    let expires_at = now() + (last_ms / 1000 * 99 / 100).max(3600);
    Ok(Account { account: account_name.to_string(), user_id: final_user_id, token, device_id, country: country_code, expires_at })
}

async fn fetch_devices(account: &Account) -> Result<Vec<DeviceRecord>, String> {
    let body = json!({"userid": account.user_id, "todo": "GetGlobalDeviceList"});
    let response = portal_post(account, "appsvr/app.do", body, &[]).await?;
    if response.get("code").and_then(Value::as_i64) != Some(0) {
        let message = response.get("error").and_then(Value::as_str).unwrap_or("拉取设备失败");
        return Err(format!("拉取科沃斯设备失败：{message}"));
    }
    let mut devices = Vec::new();
    if let Some(list) = response.get("devices").and_then(Value::as_array) {
        for item in list {
            let class = item.get("class").and_then(Value::as_str).unwrap_or("").to_string();
            if class.is_empty() { continue; }
            let did = item.get("did").map(|v| match v { Value::String(s) => s.clone(), other => other.to_string() }).unwrap_or_default();
            if did.is_empty() { continue; }
            let name = item.get("nick").and_then(Value::as_str).filter(|s| !s.is_empty())
                .or_else(|| item.get("name").and_then(Value::as_str))
                .unwrap_or("科沃斯机器人").to_string();
            let device_name = item.get("deviceName").and_then(Value::as_str).unwrap_or(&class).to_string();
            let resource = item.get("resource").and_then(Value::as_str).unwrap_or("").to_string();
            devices.push(DeviceRecord { id: did, name, device_name, class, resource });
        }
    }
    Ok(devices)
}

async fn call_command(account: &Account, device: &DeviceRecord, cmd_name: &str, args: Value) -> Result<Value, String> {
    let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0);
    let mut payload = Map::new();
    payload.insert("header".into(), json!({"pri": "1", "ts": timestamp, "tzm": 480, "ver": "0.0.50"}));
    if !matches!(&args, Value::Object(map) if map.is_empty()) && !args.is_null() {
        payload.insert("body".into(), json!({"data": args}));
    }
    let body = json!({
        "cmdName": cmd_name,
        "payload": Value::Object(payload),
        "payloadType": "j",
        "td": "q",
        "toId": device.id,
        "toRes": device.resource,
        "toType": device.class,
    });
    let response = portal_post(
        account,
        "iot/devmanager.do",
        body,
        &[("mid", &device.class), ("did", &device.id), ("td", "q"), ("u", &account.user_id), ("cv", "1.67.3"), ("t", "a"), ("av", "1.3.1")],
    ).await?;
    if let Some(errno) = response.get("errno").and_then(Value::as_i64) {
        if errno == 4200 { return Err("机器人离线（请检查机器人和网络）。".into()); }
        if errno == 500 { return Err("机器人没有响应（可能正在休眠）。".into()); }
        if errno != 0 {
            let msg = response.get("msg").and_then(Value::as_str).unwrap_or("操作失败");
            return Err(format!("科沃斯接口返回错误：{msg}"));
        }
    }
    if response.get("ret").and_then(Value::as_str) != Some("ok") {
        let msg = response.get("msg").and_then(Value::as_str).unwrap_or("操作失败");
        return Err(format!("科沃斯接口返回错误：{msg}"));
    }
    Ok(response)
}

fn data_body(response: &Value) -> Option<&Value> {
    response.get("resp").and_then(|value| value.get("body")).and_then(|value| value.get("data"))
}

fn state_label(state: &str, charging: bool) -> String {
    match state {
        "cleaning" => "清扫中".into(),
        "paused" => "已暂停".into(),
        "returning" => "回充中".into(),
        "docked" => if charging { "充电中".into() } else { "在充电座".into() },
        "error" => "异常".into(),
        "idle" => if charging { "充电中".into() } else { "待机".into() },
        _ => if charging { "充电中".into() } else { "待机".into() },
    }
}

async fn fetch_status(account: &Account, device: &DeviceRecord) -> EcovacsDeviceView {
    let mut view = EcovacsDeviceView {
        id: device.id.clone(),
        name: device.name.clone(),
        device_name: device.device_name.clone(),
        class: device.class.clone(),
        resource: device.resource.clone(),
        online: false,
        battery: None,
        state: "unknown".into(),
        state_label: "未知".into(),
        paused: false,
        charging: false,
        error: None,
    };
    let mut online = true;
    let mut state = String::from("idle");
    let mut charging = false;
    match call_command(account, device, "getChargeState", json!({})).await {
        Ok(response) => {
            if let Some(data) = data_body(&response) {
                charging = data.get("isCharging").and_then(Value::as_i64) == Some(1);
                if charging { state = "docked".into(); }
            } else { online = false; }
        }
        Err(message) => { online = false; view.error = Some(message); }
    }
    if online {
        if let Ok(response) = call_command(account, device, "getCleanInfo", json!({})).await {
            if let Some(data) = data_body(&response) {
                let raw_state = data.get("state").and_then(Value::as_str).unwrap_or("");
                let trigger = data.get("trigger").and_then(Value::as_str).unwrap_or("");
                if trigger == "alert" {
                    state = "error".into();
                } else if raw_state == "clean" {
                    let motion = data.get("cleanState").and_then(|value| value.get("motionState")).and_then(Value::as_str).unwrap_or("");
                    state = match motion { "working" => "cleaning", "pause" => "paused", "goCharging" => "returning", _ => "idle" }.into();
                } else if raw_state == "goCharging" {
                    state = "returning".into();
                } else if raw_state == "idle" {
                    state = if charging { "docked" } else { "idle" }.into();
                }
            }
        }
        if let Ok(response) = call_command(account, device, "getBattery", json!({})).await {
            if let Some(value) = data_body(&response).and_then(|data| data.get("value")).and_then(Value::as_i64) {
                view.battery = Some(value.clamp(0, 100) as u8);
            }
        }
    }
    view.online = online;
    view.paused = state == "paused";
    view.charging = charging;
    view.state_label = if online { state_label(&state, charging) } else { "离线".into() };
    view.state = state;
    view
}

async fn reload(app: &AppHandle, state: &Arc<EcovacsState>) {
    state.inner.lock().await.error = None;
    let account = state.inner.lock().await.account.clone();
    let Some(account) = account else { return };
    let result = fetch_devices(&account).await;
    match result {
        Ok(records) => {
            let mut views = Vec::new();
            for record in &records {
                views.push(fetch_status(&account, record).await);
            }
            let mut inner = state.inner.lock().await;
            inner.devices = records;
            inner.views = views;
            inner.connected = inner.views.iter().any(|view| view.online);
            inner.error = None;
        }
        Err(message) => {
            let mut inner = state.inner.lock().await;
            inner.connected = false;
            inner.error = Some(message);
        }
    }
    emit(app);
}

pub fn install(app: &AppHandle) {
    let state = Arc::new(EcovacsState {
        inner: Mutex::new(Inner {
            account: load_account(),
            devices: Vec::new(),
            views: Vec::new(),
            connected: false,
            error: None,
        }),
    });
    app.manage(state);
}

#[tauri::command]
pub async fn ecovacs_snapshot(state: tauri::State<'_, Arc<EcovacsState>>) -> Result<EcovacsSnapshot, String> {
    Ok(state.inner().snapshot().await)
}

#[tauri::command]
pub async fn ecovacs_login(
    app: AppHandle,
    state: tauri::State<'_, Arc<EcovacsState>>,
    account: String,
    password: String,
    country: Option<String>,
) -> Result<EcovacsSnapshot, String> {
    let state: Arc<EcovacsState> = state.inner().clone();
    let account_name = account.trim().to_string();
    if account_name.is_empty() || password.is_empty() {
        return Err("请输入科沃斯账号和密码。".into());
    }
    let country = country.map(|value| value.trim().to_ascii_uppercase()).filter(|value| !value.is_empty()).unwrap_or_else(|| "CN".into());
    let logged_in = login(&account_name, &password, &country).await?;
    let devices = fetch_devices(&logged_in).await.unwrap_or_default();
    save_account(&logged_in);
    {
        let mut inner = state.inner.lock().await;
        inner.account = Some(logged_in.clone());
        inner.devices = devices.clone();
        inner.views = devices.iter().map(|device| EcovacsDeviceView {
            id: device.id.clone(), name: device.name.clone(), device_name: device.device_name.clone(),
            class: device.class.clone(), resource: device.resource.clone(), online: false, battery: None,
            state: "unknown".into(), state_label: "正在读取…".into(), paused: false, charging: false, error: None,
        }).collect();
        inner.connected = false;
        inner.error = None;
    }
    emit(&app);
    reload(&app, &state).await;
    Ok(state.snapshot().await)
}

#[tauri::command]
pub async fn ecovacs_logout(app: AppHandle, state: tauri::State<'_, Arc<EcovacsState>>) -> Result<EcovacsSnapshot, String> {
    let state: Arc<EcovacsState> = state.inner().clone();
    {
        let mut inner = state.inner.lock().await;
        inner.account = None;
        inner.devices.clear();
        inner.views.clear();
        inner.connected = false;
        inner.error = None;
    }
    clear_account();
    emit(&app);
    Ok(state.snapshot().await)
}

#[tauri::command]
pub async fn ecovacs_refresh(app: AppHandle, state: tauri::State<'_, Arc<EcovacsState>>) -> Result<EcovacsSnapshot, String> {
    let state: Arc<EcovacsState> = state.inner().clone();
    if state.inner.lock().await.account.is_none() {
        return Err("请先登录科沃斯账号。".into());
    }
    reload(&app, &state).await;
    Ok(state.snapshot().await)
}

#[tauri::command]
pub async fn ecovacs_control(
    app: AppHandle,
    state: tauri::State<'_, Arc<EcovacsState>>,
    id: String,
    action: String,
) -> Result<EcovacsSnapshot, String> {
    let state: Arc<EcovacsState> = state.inner().clone();
    let (account, device) = {
        let inner = state.inner.lock().await;
        let Some(account) = inner.account.clone() else { return Err("请先登录科沃斯账号。".into()); };
        let Some(device) = inner.devices.iter().find(|item| item.id == id).cloned() else { return Err("找不到这个科沃斯设备。".into()); };
        (account, device)
    };
    let (cmd, args) = match action.as_str() {
        "start" => ("clean", json!({"act": "start", "type": "auto"})),
        "resume" => ("clean", json!({"act": "resume"})),
        "pause" => ("clean", json!({"act": "pause"})),
        "stop" => ("clean", json!({"act": "stop"})),
        "dock" => ("charge", json!({"act": "go"})),
        _ => return Err("不支持的操作。".into()),
    };
    call_command(&account, &device, cmd, args).await?;
    reload(&app, &state).await;
    Ok(state.snapshot().await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_phone_and_email() {
        assert_eq!(mask_account("13812345678"), "138****5678");
        assert_eq!(mask_account("someone@example.com"), "so***@example.com");
    }

    #[test]
    fn signs_params_with_sorted_keys() {
        let mut params = Map::new();
        params.insert("b".into(), json!("2"));
        params.insert("a".into(), json!("1"));
        let signed = sign_params(params, &[("x", "0")], "key", "secret");
        let expected = md5_hex("keya=1b=2x=0secret");
        assert_eq!(signed.get("authSign").and_then(Value::as_str), Some(expected.as_str()));
        assert_eq!(signed.get("authAppkey").and_then(Value::as_str), Some("key"));
    }

    #[test]
    fn continents_and_country_mapping() {
        assert_eq!(ecovacs_country("gb"), "UK");
        assert_eq!(continent_postfix("CN"), "");
        assert_eq!(continent_postfix("US"), "na");
        assert_eq!(continent_postfix("DE"), "eu");
    }
}
