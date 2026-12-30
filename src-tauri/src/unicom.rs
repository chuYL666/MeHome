//! 联通看家（联通智家里的「看家」业务，视频云是 blurams 的定制版）接入。
//!
//! 协议逆向来自开源项目 `zgcwkjOpenProject/GO_UnicomMonitor`（联通摄像头录制程序）：
//! 用联通 App / 联通看家网页里抓到的 `token_online` 换票据，再依次换 accessToken、
//! 视频云 token，用 video 云接口取设备列表和中继地址，最后用 WebSocket 拉
//! Annex-B 的裸流（sync 帧里就是 VPS/SPS/PPS + 切片）。
//!
//! 这里只做协议层：加解密、签名、登录链路、设备列表。拉流在 `unicom_wall`。

use base64::Engine;
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::time::{SystemTime, UNIX_EPOCH};

/// 联通视频云网关。
const VD_FILE_HOST: &str = "https://vd-file.wojiazongguan.cn";
/// 联通视频云的产品标识（写死在 web 播放器里，换产品才需要改）。
const PRODUCT_KEY: &str = "3bd0c1bc-f50";
/// 视频云开放接口的签名密钥。
const SIGN_SECRET: &str = "html5_open_api_check_secret";
/// 联通 edop 给智家小程序分配的 appId。
const APP_ID: &str = "edop_unicom_7da41905";
/// 默认清晰度，和网页播放器一致。
const CHANNEL: &str = "720p";

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ==================== _paramStr_ 加解密 ====================

fn js_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len() * 3);
    // JS 的 escape 是逐 UTF-16 单元处理的，中文要落成 %uXXXX。
    for unit in text.encode_utf16() {
        let ch = unit as u32;
        let keep = matches!(ch, 0x41..=0x5A | 0x61..=0x7A | 0x30..=0x39)
            || matches!(ch, 0x2A | 0x40 | 0x2D | 0x5F | 0x2B | 0x2E | 0x2F);
        if keep {
            out.push(char::from_u32(ch).unwrap_or('?'));
        } else if ch <= 0xFF {
            out.push_str(&format!("%{ch:02X}"));
        } else {
            out.push_str(&format!("%u{ch:04X}"));
        }
    }
    out
}

fn js_unescape(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut units: Vec<u16> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if index + 5 < bytes.len() && bytes[index + 1] == b'u' {
                if let Ok(code) = u16::from_str_radix(&text[index + 2..index + 6], 16) {
                    units.push(code);
                    index += 6;
                    continue;
                }
            }
            if let Ok(byte) = u8::from_str_radix(&text[index + 1..index + 3], 16) {
                units.push(byte as u16);
                index += 3;
                continue;
            }
        }
        let ch = text[index..].chars().next().unwrap_or('?');
        let mut buffer = [0u16; 2];
        for unit in ch.encode_utf16(&mut buffer).iter() {
            units.push(*unit);
        }
        index += ch.len_utf8();
    }
    String::from_utf16_lossy(&units)
}

/// 前后半交换：把字符串从中间切成两段再对调。
fn swap_halves(text: &str, halfway: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    let total = units.len();
    let cut = halfway.min(total);
    if cut == 0 || cut == total {
        return text.to_string();
    }
    let mut merged = Vec::with_capacity(total);
    merged.extend_from_slice(&units[cut..]);
    merged.extend_from_slice(&units[..cut]);
    String::from_utf16_lossy(&merged)
}

fn half_len(text: &str) -> usize {
    // 网页播放器用 Math.ceil(len/2)，这里保持一致。
    text.encode_utf16().count().div_ceil(2)
}

/// 把 JSON 明文加密成 `_paramStr_`：交换前后半 → JS escape → Base64 → 前置 10 位随机串。
pub fn encrypt_param(plaintext: &str) -> String {
    let swapped = swap_halves(plaintext, half_len(plaintext));
    let escaped = js_escape(&swapped);
    let encoded = base64::engine::general_purpose::STANDARD.encode(escaped.as_bytes());
    let digits: String = {
        use rand::Rng;
        let mut rng = rand::thread_rng();
        (0..10).map(|_| char::from(b'0' + rng.gen_range(0..10))).collect()
    };
    let prefix = base64::engine::general_purpose::STANDARD.encode(digits.as_bytes());
    format!("{}{encoded}", &prefix[..10.min(prefix.len())])
}

/// 解密 `_paramStr_` 回 JSON 明文。
pub fn decrypt_param(encrypted: &str) -> String {
    let body = encrypted.trim();
    if body.len() <= 10 {
        return String::new();
    }
    let decoded = match base64::engine::general_purpose::STANDARD.decode(&body[10..]) {
        Ok(bytes) => bytes,
        Err(_) => return String::new(),
    };
    let unescaped = js_unescape(&String::from_utf8_lossy(&decoded));
    swap_halves(&unescaped, half_len(&unescaped))
}

// ==================== 签名 ====================

fn md5_hex(text: &str) -> String {
    let mut hash = Md5::new();
    hash.update(text.as_bytes());
    format!("{:x}", hash.finalize())
}

/// 视频云签名：md5(密钥 + 按 key 排序拼接的 k=v)。
fn vd_sign(payload: &Map<String, Value>) -> String {
    let mut keys: Vec<&String> = payload
        .keys()
        .filter(|key| key.as_str() != "signature")
        .collect();
    keys.sort();
    let mut raw = String::from(SIGN_SECRET);
    for key in keys {
        if let Some(value) = payload.get(key) {
            let text = match value {
                Value::String(text) => text.clone(),
                Value::Null => continue,
                other => other.to_string(),
            };
            raw.push_str(&format!("{key}={text}"));
        }
    }
    md5_hex(&raw)
}

fn random_digits(length: usize) -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    (0..length)
        .map(|_| char::from(b'0' + rng.gen_range(0..10)))
        .collect()
}

fn http() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(12))
            .timeout(std::time::Duration::from_secs(20))
            .user_agent("ChinaUnicom/12.1200 (Android 16)")
            .build()
            .expect("unicom http client")
    })
}

/// 调视频云开放接口：自动加 `_timestamp` 和 `signature`，请求体是 `_paramStr_=`，响应也要解密。
async fn vd_post(path: &str, mut payload: Map<String, Value>) -> Result<Value, String> {
    payload.insert("_timestamp".into(), json!(now_ms()));
    let signature = vd_sign(&payload);
    payload.insert("signature".into(), Value::String(signature));
    let plaintext = Value::Object(payload).to_string();
    let body = format!("_paramStr_={}", encrypt_param(&plaintext));
    let response = http()
        .post(format!("{VD_FILE_HOST}{path}"))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|error| format!("{path} 请求失败：{error}"))?;
    let raw = response
        .text()
        .await
        .map_err(|error| format!("{path} 读取响应失败：{error}"))?;
    let plain = decrypt_param(&raw);
    if plain.is_empty() {
        return Err(format!("{path} 返回的不是可解密内容：{}", raw.chars().take(120).collect::<String>()));
    }
    serde_json::from_str(&plain).map_err(|error| format!("{path} 返回内容解析失败：{error}"))
}

// ==================== 账号 ====================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    /// 联通 App 的登录态，长期有效。
    pub token_online: String,
    pub mobile: String,
    /// 视频云 token。
    pub cloud_token: String,
    /// 票据链路最近一次成功的毫秒时间，用于展示。
    pub refreshed_at: u64,
}

/// 联通 App 的登录态换成视频云 token 的整条链路。
pub async fn login(token_online: &str) -> Result<Account, String> {
    let token_online = token_online.trim();
    if token_online.len() < 16 {
        return Err("token_online 看起来不完整，请重新复制".into());
    }
    let (private_token, mobile) = refresh_token(token_online).await?;
    let ticket = get_ticket(&private_token).await?;
    let access_token = get_access_token(&ticket).await?;
    let cloud_token = cloud_login(&mobile, &access_token).await?;
    Ok(Account {
        token_online: token_online.to_string(),
        mobile,
        cloud_token,
        refreshed_at: now_ms(),
    })
}

/// 用 token_online 换 JWT 和手机号。
async fn refresh_token(token_online: &str) -> Result<(String, String), String> {
    let response = http()
        .post("https://loginxhm.10010.com/mobileService/onLine.htm")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .form(&[("version", "android@12.0900"), ("token_online", token_online)])
        .send()
        .await
        .map_err(|error| format!("联通登录校验请求失败：{error}"))?;
    let value: Value = response
        .json()
        .await
        .map_err(|error| format!("联通登录校验返回异常：{error}"))?;
    let code = value.get("code").map(|item| item.to_string()).unwrap_or_default();
    if code != "0" && code != "200" {
        return Err(format!("token_online 已失效或不可用：{}", short(&value)));
    }
    let private_token = value
        .get("private_token")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let mobile = value
        .get("desmobile")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if private_token.is_empty() || mobile.is_empty() {
        return Err(format!("联通登录校验缺少字段：{}", short(&value)));
    }
    Ok((private_token, mobile))
}

async fn get_ticket(private_token: &str) -> Result<String, String> {
    let url = format!(
        "https://m.client.10010.com/edop_ng/getTicketByNative?appId={APP_ID}&token={}",
        urlencoding(private_token)
    );
    let value: Value = http()
        .get(url)
        .send()
        .await
        .map_err(|error| format!("取联通票据失败：{error}"))?
        .json()
        .await
        .map_err(|error| format!("取联通票据返回异常：{error}"))?;
    let ticket = value.get("ticket").and_then(Value::as_str).unwrap_or_default();
    if ticket.is_empty() {
        return Err(format!("取联通票据被拒绝：{}", short(&value)));
    }
    Ok(ticket.to_string())
}

async fn get_access_token(ticket: &str) -> Result<String, String> {
    let res_time = now_ms().to_string();
    let req_seq = random_digits(5);
    let sign = md5_hex(&format!("UnicomAppMiniProgramAutoLogin{res_time}{req_seq}wohome"));
    let body = json!({
        "header": {
            "key": "UnicomAppMiniProgramAutoLogin",
            "resTime": res_time,
            "reqSeq": req_seq,
            "channel": "wohome",
            "version": "",
            "sign": sign,
        },
        "body": {
            "ticket": ticket,
            "appId": APP_ID,
            "clientId": "1001000122",
        }
    });
    let value: Value = http()
        .post("https://iotpservice.smartont.net/wohome/dispatcher")
        .header("Content-Type", "application/json")
        .body(body.to_string())
        .send()
        .await
        .map_err(|error| format!("联通智家登录请求失败：{error}"))?
        .json()
        .await
        .map_err(|error| format!("联通智家登录返回异常：{error}"))?;
    let access_token = value
        .pointer("/RSP/DATA/accessToken")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if access_token.is_empty() {
        return Err(format!("联通智家登录被拒绝：{}", short(&value)));
    }
    Ok(access_token)
}

async fn cloud_login(mobile: &str, access_token: &str) -> Result<String, String> {
    // extra 的键顺序必须和网页 playe r的 JSON.stringify 一致，否则第三方登录校验不过。
    let extra = format!(
        "{{\"accessToken\":\"{access_token}\",\"phone\":\"{mobile}\",\"deviceType\":\"WEB\",\"deviceId\":\"{}\",\"appName\":\"smartHome\",\"version\":\"0.0.1\"}}",
        random_digits(16)
    );
    let mut payload = Map::new();
    payload.insert("productKey".into(), json!(PRODUCT_KEY));
    payload.insert("account".into(), json!(mobile));
    payload.insert("loginType".into(), json!("WJJK"));
    payload.insert("extra".into(), json!(extra));
    let value = vd_post("/h5player/api/open/cloud/thirdLogin", payload).await?;
    let token = value
        .pointer("/data/token")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if token.is_empty() {
        return Err(format!("视频云登录被拒绝：{}", short(&value)));
    }
    Ok(token)
}

// ==================== 设备 ====================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Camera {
    pub device_id: String,
    pub name: String,
    pub channel_no: String,
    pub share_id: String,
    pub online: bool,
    /// 中继地址，形如 `host:port`。
    pub relay: String,
    /// 拉流用的 WebSocket 主机（不含 wss://）。
    pub ws_host: String,
}

pub async fn devices(account: &Account) -> Result<Vec<Camera>, String> {
    let mut payload = Map::new();
    payload.insert("token".into(), json!(account.cloud_token));
    payload.insert("productKey".into(), json!(PRODUCT_KEY));
    payload.insert("settingCodes".into(), json!("[501,500,2067,1086,2045]"));
    let value = vd_post("/h5player/api/open/esd/deviceList", payload).await?;
    let rows = value
        .pointer("/data/devicelist")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let fallback_host = rows
        .iter()
        .filter(|row| row.get("onlineStatus").and_then(Value::as_str) == Some("available"))
        .map(|row| trim_region(text(row.get("region"))))
        .find(|host| !host.is_empty())
        .unwrap_or_default();
    let mut cameras = Vec::with_capacity(rows.len());
    for row in rows {
        let mut ws_host = trim_region(text(row.get("region")));
        if ws_host.is_empty() {
            ws_host = fallback_host.clone();
        }
        let relay = row
            .get("iplist")
            .and_then(Value::as_array)
            .and_then(|list| list.first())
            .map(|first| {
                let host = text(first.get("relayhost"));
                let port = text(first.get("relayport"));
                if host.is_empty() || port.is_empty() {
                    String::new()
                } else {
                    format!("{host}:{port}")
                }
            })
            .unwrap_or_default();
        cameras.push(Camera {
            device_id: text(row.get("deviceid")),
            name: text(row.get("devicename")),
            channel_no: text(row.get("channelNo")),
            share_id: text(row.get("shareid")),
            online: row.get("onlineStatus").and_then(Value::as_str) == Some("available"),
            relay,
            ws_host,
        });
    }
    Ok(cameras)
}

/// 拉流前发给服务器的 `_paramStr_`，字段和网页播放器一一对应。
pub fn watch_param(account: &Account, camera: &Camera) -> String {
    let client_id = format!(
        "WEBCLIENT_H5_{}{}",
        random_digits(22),
        now_ms()
    );
    let payload = json!({
        "requestTime": now_ms().to_string(),
        "productKey": PRODUCT_KEY,
        "deviceId": camera.device_id,
        "channelNo": camera.channel_no,
        "token": account.cloud_token,
        "hasAudio": "true",
        "region": "",
        "isPermanentStorage": "false",
        "channel": CHANNEL,
        "deviceName": camera.name,
        "clientId": client_id,
        "shareId": camera.share_id,
        "relayServer": camera.relay,
        "isSDCardPlayback": "false",
        "preConnect": "false",
        "releaseVersion": "H5PlayerServer_220719_B1072_4a25458_xml2json",
        "isSupportWASM": "1",
    });
    encrypt_param(&payload.to_string())
}

fn trim_region(region: String) -> String {
    region
        .trim()
        .trim_start_matches("wss://")
        .trim_start_matches("https://")
        .trim_end_matches("/cds")
        .trim_end_matches('/')
        .to_string()
}

fn text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

fn short(value: &Value) -> String {
    value.to_string().chars().take(160).collect()
}

fn urlencoding(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(char::from(*byte))
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}


// ==================== 状态与命令 ====================

pub const WALL_DID_PREFIX: &str = "unicom:";
pub const WALL_MODEL: &str = "联通看家";
const ACCOUNT_FILE: &str = "unicom-account-v1.json";
const CHANGE_EVENT: &str = "unicom-changed";

static INSTANCE: std::sync::OnceLock<std::sync::Arc<UnicomState>> = std::sync::OnceLock::new();

pub fn instance() -> Option<std::sync::Arc<UnicomState>> {
    INSTANCE.get().cloned()
}

pub fn is_wall_did(did: &str) -> bool {
    did.starts_with(WALL_DID_PREFIX) && did.len() > WALL_DID_PREFIX.len()
}

pub fn wall_did(device_id: &str) -> String {
    format!("{WALL_DID_PREFIX}{device_id}")
}

pub fn wall_device_code(did: &str) -> Option<&str> {
    did.strip_prefix(WALL_DID_PREFIX)
        .filter(|value| !value.is_empty())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraView {
    pub id: String,
    pub name: String,
    pub online: bool,
    pub channel: String,
    pub model: String,
    /// 是否支持云台。联通看家的云台指令还没接，先按不支持展示。
    pub ptz: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub logged_in: bool,
    pub mobile: Option<String>,
    pub loading: bool,
    pub error: Option<String>,
    pub devices: Vec<CameraView>,
}

impl Snapshot {
    fn empty() -> Self {
        Self {
            logged_in: false,
            mobile: None,
            loading: false,
            error: None,
            devices: Vec::new(),
        }
    }
}

pub struct UnicomState {
    account: tokio::sync::Mutex<Option<Account>>,
    snapshot: std::sync::Mutex<Snapshot>,
}

/// 应用数据目录（安卓端由 mobile::run 在 setup 时注入；桌面端走 app_settings）。
static DATA_DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// 指定账号文件存放目录（安卓 app_data_dir）。不调用时使用 app_settings 的默认目录。
pub fn set_data_dir(dir: std::path::PathBuf) {
    let _ = DATA_DIR.set(dir);
}

pub(crate) fn data_directory() -> Option<std::path::PathBuf> {
    DATA_DIR
        .get()
        .cloned()
        .or_else(|| crate::app_settings::directory().ok())
}

fn account_path() -> Option<std::path::PathBuf> {
    data_directory().map(|dir| dir.join(ACCOUNT_FILE))
}

fn load_account() -> Option<Account> {
    // 登录态属于敏感凭据，统一走加密存储，不落明文。
    let path = account_path()?;
    crate::secret_store::load_json::<Account>(&path)
}

fn save_account(account: &Account) {
    if let Some(path) = account_path() {
        let _ = crate::secret_store::save_json(&path, account);
    }
}

fn clear_account() {
    if let Some(path) = account_path() {
        crate::secret_store::remove_json(&path);
    }
}

pub fn setup(app: &tauri::AppHandle) {
    let account = load_account();
    let state = std::sync::Arc::new(UnicomState {
        account: tokio::sync::Mutex::new(account.clone()),
        snapshot: std::sync::Mutex::new(match &account {
            Some(account) => Snapshot {
                logged_in: true,
                mobile: Some(mask_mobile(&account.mobile)),
                loading: false,
                error: None,
                devices: Vec::new(),
            },
            None => Snapshot::empty(),
        }),
    });
    let _ = INSTANCE.set(state.clone());
    if account.is_some() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = refresh(&state, &app).await;
        });
    }
}

fn mask_mobile(mobile: &str) -> String {
    let chars: Vec<char> = mobile.chars().collect();
    if chars.len() < 7 {
        return mobile.to_string();
    }
    format!(
        "{}{}{}",
        chars[..3].iter().collect::<String>(),
        "*".repeat(chars.len() - 7),
        chars[chars.len() - 4..].iter().collect::<String>()
    )
}

fn set_snapshot(state: &UnicomState, snapshot: Snapshot) {
    if let Ok(mut guard) = state.snapshot.lock() {
        *guard = snapshot;
    }
}

fn current_snapshot(state: &UnicomState) -> Snapshot {
    state
        .snapshot
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_else(|_| Snapshot::empty())
}

fn emit(app: &tauri::AppHandle) {
    use tauri::Emitter;
    let _ = app.emit(CHANGE_EVENT, json!({}));
}

fn camera_view(camera: &Camera) -> CameraView {
    CameraView {
        id: camera.device_id.clone(),
        name: camera.name.clone(),
        online: camera.online,
        channel: camera.channel_no.clone(),
        model: WALL_MODEL.to_string(),
        ptz: false,
    }
}

async fn refresh(state: &std::sync::Arc<UnicomState>, app: &tauri::AppHandle) -> Result<Snapshot, String> {
    {
        let mut snapshot = current_snapshot(state);
        snapshot.loading = true;
        snapshot.error = None;
        set_snapshot(state, snapshot);
        emit(app);
    }
    let account = state.account.lock().await.clone();
    let Some(account) = account else {
        let snapshot = Snapshot::empty();
        set_snapshot(state, snapshot.clone());
        emit(app);
        return Ok(snapshot);
    };
    let result = devices(&account).await;
    let snapshot = match result {
        Ok(rows) => Snapshot {
            logged_in: true,
            mobile: Some(mask_mobile(&account.mobile)),
            loading: false,
            error: None,
            devices: rows.iter().map(camera_view).collect(),
        },
        Err(error) => Snapshot {
            logged_in: true,
            mobile: Some(mask_mobile(&account.mobile)),
            loading: false,
            error: Some(error),
            devices: Vec::new(),
        },
    };
    set_snapshot(state, snapshot.clone());
    emit(app);
    Ok(snapshot)
}

/// 拉流时按设备 id 找账号和设备信息。
pub fn live_context(code: &str) -> Result<(Account, Camera), String> {
    let state = instance().ok_or_else(|| "联通看家还没有启动完成".to_string())?;
    let account = tauri::async_runtime::block_on(async { state.account.lock().await.clone() })
        .ok_or_else(|| "请先在第三方里登录联通看家".to_string())?;
    let snapshot = current_snapshot(&state);
    let id = code.to_string();
    // 设备清单可能没刷新过，这里按需再取一次。
    let rows = tauri::async_runtime::block_on(devices(&account))
        .map_err(|error| format!("获取联通看家设备失败：{error}"))?;
    let _ = snapshot;
    let camera = rows
        .into_iter()
        .find(|row| row.device_id == id)
        .ok_or_else(|| "联通看家里没有这台设备，请刷新设备列表".to_string())?;
    Ok((account, camera))
}


pub const WALL_HOME_ID: &str = "unicom-home";

/// 把已登录的联通看家摄像头映射成九宫格 / 看板认识的虚拟家庭花名册。
pub async fn wall_household() -> Option<crate::monitor_catalog::Household> {
    let state = instance()?;
    let snapshot = current_snapshot(&state);
    if !snapshot.logged_in || snapshot.devices.is_empty() {
        return None;
    }
    let devices = snapshot
        .devices
        .iter()
        .map(|view| crate::models::Device {
            did: wall_did(&view.id),
            name: view.name.clone(),
            model: WALL_MODEL.into(),
            online: view.online,
            partner_id: None,
            firmware_version: None,
            plugin_version: None,
            hidden_on_home: false,
            split_display_available: false,
            shared_read_only: false,
            room_id: "unicom".into(),
            room_name: "联通看家".into(),
            icon: None,
            custom_icon: None,
            product_icon: None,
            spec_type: Some("urn:miot-spec-v2:device:camera:0000A01C:unicom:1".into()),
            unsupported_reason: None,
            control_group: None,
            control_group_name: None,
            control_service_id: None,
            group_members: None,
            split_route: None,
        })
        .collect::<Vec<_>>();
    Some(crate::monitor_catalog::Household {
        home: crate::models::Home {
            id: WALL_HOME_ID.into(),
            name: "联通看家".into(),
            owner_id: "unicom".into(),
            rooms: vec![crate::models::Room {
                id: "unicom".into(),
                name: "联通看家".into(),
            }],
            shared: false,
            room_devices: std::collections::HashMap::new(),
        },
        devices,
        excluded_device_ids: Vec::new(),
        error: None,
    })
}

#[tauri::command]
pub async fn unicom_snapshot(state: tauri::State<'_, std::sync::Arc<UnicomState>>) -> Result<Snapshot, String> {
    Ok(current_snapshot(&state))
}

#[tauri::command]
pub async fn unicom_login(
    app: tauri::AppHandle,
    state: tauri::State<'_, std::sync::Arc<UnicomState>>,
    token_online: String,
) -> Result<Snapshot, String> {
    let state = state.inner().clone();
    {
        let mut snapshot = current_snapshot(&state);
        snapshot.loading = true;
        snapshot.error = None;
        set_snapshot(&state, snapshot);
        emit(&app);
    }
    let account = login(&token_online).await;
    match account {
        Ok(account) => {
            save_account(&account);
            *state.account.lock().await = Some(account);
            refresh(&state, &app).await
        }
        Err(error) => {
            let snapshot = Snapshot {
                logged_in: false,
                mobile: None,
                loading: false,
                error: Some(error.clone()),
                devices: Vec::new(),
            };
            set_snapshot(&state, snapshot.clone());
            emit(&app);
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn unicom_logout(
    app: tauri::AppHandle,
    state: tauri::State<'_, std::sync::Arc<UnicomState>>,
) -> Result<Snapshot, String> {
    let state = state.inner().clone();
    *state.account.lock().await = None;
    clear_account();
    let snapshot = Snapshot::empty();
    set_snapshot(&state, snapshot.clone());
    emit(&app);
    Ok(snapshot)
}

#[tauri::command]
pub async fn unicom_refresh(
    app: tauri::AppHandle,
    state: tauri::State<'_, std::sync::Arc<UnicomState>>,
) -> Result<Snapshot, String> {
    let state = state.inner().clone();
    refresh(&state, &app).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn param_encryption_round_trips() {
        let source = r#"{"deviceName":"老家二楼 客厅","token":"abc123","channelNo":"1"}"#;
        let encoded = encrypt_param(source);
        assert!(encoded.len() > 20);
        assert_ne!(encoded, source);
        assert_eq!(decrypt_param(&encoded), source);
    }

    #[test]
    fn param_encryption_round_trips_odd_length() {
        // 油性长度（奇数）最容易在前后半分界上错位，这里专门盯一下。
        for source in ["{\"a\":\"b\"}", "{\"a\":\"bc\"}", "{\"a\":\"bcde\"}"] {
            let encoded = encrypt_param(source);
            assert_eq!(decrypt_param(&encoded), source, "source={source}");
        }
    }

    #[test]
    fn prefix_is_ten_chars_and_body_stays() {
        let encoded = encrypt_param("{}");
        assert!(encoded.len() > 10);
        assert!(encoded[10..]
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '/' | '=')));
    }

    #[test]
    fn signature_is_sorted_and_stable() {
        let mut payload = Map::new();
        payload.insert("b".into(), json!("2"));
        payload.insert("a".into(), json!("1"));
        let first = vd_sign(&payload);
        let second = vd_sign(&payload);
        assert_eq!(first, second);
        assert_eq!(first.len(), 32);
        assert_eq!(first, md5_hex("html5_open_api_check_secreta=1b=2"));
    }

    #[test]
    fn signature_skips_itself_and_null_values() {
        let mut payload = Map::new();
        payload.insert("a".into(), json!("1"));
        payload.insert("signature".into(), json!("whatever"));
        payload.insert("empty".into(), Value::Null);
        assert_eq!(vd_sign(&payload), md5_hex("html5_open_api_check_secreta=1"));
    }

    #[test]
    fn region_is_normalised_to_bare_host() {
        assert_eq!(trim_region("wss://vd-file-hnzz2-wcloud.wojiazongguan.cn".into()), "vd-file-hnzz2-wcloud.wojiazongguan.cn");
        assert_eq!(trim_region("https://a.example.com/cds".into()), "a.example.com");
    }

    #[test]
    fn js_escape_matches_reference_output() {
        assert_eq!(js_escape("a b中"), "a%20b%u4E2D");
        assert_eq!(js_unescape("a%20b%u4E2D"), "a b中");
    }
}
