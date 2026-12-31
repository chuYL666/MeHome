//! 第三方智能 · 萤石 EZVIZ 云账号接入。
//!
//! 大陆版萤石账号使用手机号/邮箱 + 密码登录（RSA 加密表单，必要时代码验证）。
//! 会话只保存在本机应用数据目录；前端通过 `ezviz_*` 命令读取设备清单。
//! 登录协议参考 pyEzvizApi 的开源实现（api.ys7.com）。

use base64::Engine as _;
use md5::{Digest as _, Md5};
use num_bigint::BigUint;
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    sync::{Arc, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Mutex;

const API_HOST: &str = "api.ys7.com";
const ACCOUNT_FILE: &str = "ezviz-account-v1.json";
const CHANGE_EVENT: &str = "ezviz-changed";
const TERMINAL_NAME_B64: &str = "SGFzc2lv";
const LOGIN_VERSION: &str = "7.9.9.261119";
const PENDING_TTL_SECONDS: i64 = 300;

/// 验证码通道。
///
/// 账号开启「终端绑定」后，密码登录会返回 6002，需要二次验证。萤石提供两条路：
/// 把验证码推给账号的受信任设备（手机上的萤石 App），或发短信到绑定手机。
/// 大陆账号多数只能走短信：受信任设备端点在这些账号上会回「手机号或用户名错误」，
/// 既不下发短信也不推送 App，看起来就是「点了发送什么都没收到」。
#[derive(Clone, Copy, PartialEq, Eq)]
enum CodeChannel {
    TrustedDevice,
    Sms,
}

impl CodeChannel {
    fn as_str(self) -> &'static str {
        match self {
            CodeChannel::TrustedDevice => "trustedDevice",
            CodeChannel::Sms => "sms",
        }
    }

    /// 提交验证码时登录表单的 msgType 候选，按顺序尝试。
    ///
    /// 大陆登录表单里 msgType=1 是短信的默认值（不带验证码的首次登录也用它），
    /// 受信任设备提交用 4。此前把短信当成 3，服务端直接回「错误码 400：参数错误」，
    /// 账号密码和验证码都对也登不上。3 只作为老表单的第二候选保留，
    /// 并且只在服务端明确判参数不合法时才会用到。
    fn login_msg_types(self) -> &'static [&'static str] {
        match self {
            CodeChannel::TrustedDevice => &["4"],
            CodeChannel::Sms => &["1", "3"],
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    account: String,
    feature_code: String,
    session_id: String,
    refresh_session_id: String,
    user_id: String,
    api_host: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EzvizDeviceView {
    pub id: String,
    pub name: String,
    pub category: String,
    pub category_label: String,
    pub model: String,
    pub online: bool,
    pub firmware: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EzvizSnapshot {
    pub logged_in: bool,
    pub account: Option<String>,
    pub connected: bool,
    pub error: Option<String>,
    pub devices: Vec<EzvizDeviceView>,
    pub code_required: bool,
    /// 验证码走的是哪条通道：`trustedDevice`（萤石 App 推送）或 `sms`（短信）。
    pub code_channel: Option<String>,
}

struct PendingLogin {
    account: String,
    password: String,
    feature_code: String,
    access_token: Option<String>,
    channel: CodeChannel,
    expires_at: i64,
}

struct Inner {
    account: Option<Account>,
    devices: Vec<EzvizDeviceView>,
    connected: bool,
    error: Option<String>,
    pending: Option<PendingLogin>,
}

pub struct EzvizState {
    inner: Mutex<Inner>,
}

impl EzvizState {
    async fn snapshot(&self) -> EzvizSnapshot {
        let inner = self.inner.lock().await;
        let pending = inner
            .pending
            .as_ref()
            .filter(|pending| pending.expires_at > now())
            .map(|pending| pending.channel);
        EzvizSnapshot {
            logged_in: inner.account.is_some(),
            account: inner.account.as_ref().map(|account| mask_account(&account.account)),
            connected: inner.connected,
            error: inner.error.clone(),
            devices: if inner.account.is_some() { inner.devices.clone() } else { Vec::new() },
            code_required: pending.is_some() && inner.account.is_none(),
            code_channel: if inner.account.is_none() {
                pending.map(|channel| channel.as_str().to_string())
            } else {
                None
            },
        }
    }
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| reqwest::Client::builder().timeout(Duration::from_secs(20)).build().expect("http client"))
}

fn random_hex(length: usize) -> String {
    let mut rng = rand::thread_rng();
    (0..length).map(|_| char::from_digit(rng.gen_range(0..16), 16).unwrap_or('0')).collect()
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

fn with_headers(mut request: reqwest::RequestBuilder, headers: Vec<(&'static str, String)>) -> reqwest::RequestBuilder {
    for (key, value) in headers {
        request = request.header(key, value);
    }
    request
}

fn base_headers(feature_code: &str, session_id: Option<&str>) -> Vec<(&'static str, String)> {
    vec![
        ("featureCode", feature_code.to_string()),
        ("clientType", "3".to_string()),
        ("osVersion", "13".to_string()),
        ("clientVersion", LOGIN_VERSION.to_string()),
        ("netType", "WIFI".to_string()),
        ("customno", "1000001".to_string()),
        ("ssid", String::new()),
        ("clientNo", "web_site".to_string()),
        ("clientName", "Hassio".to_string()),
        ("appId", "ys7".to_string()),
        ("language", "en_GB".to_string()),
        ("lang", "en".to_string()),
        ("sessionId", session_id.unwrap_or("").to_string()),
        ("User-Agent", "okhttp/3.12.1".to_string()),
    ]
}

/// 萤石密码登录请求会省略这组通用头（与 app 行为一致）。
fn login_headers(feature_code: &str) -> Vec<(&'static str, String)> {
    vec![
        ("featureCode", feature_code.to_string()),
        ("clientType", "3".to_string()),
        ("osVersion", "13".to_string()),
        ("clientVersion", LOGIN_VERSION.to_string()),
        ("netType", "WIFI".to_string()),
        ("clientNo", "web_site".to_string()),
        ("clientName", "Hassio".to_string()),
        ("appId", "ys7".to_string()),
        ("sessionId", String::new()),
        ("User-Agent", "okhttp/3.12.1".to_string()),
    ]
}

/// 请求「受信任设备验证码」时使用的公共头。
///
/// 萤石 app 端发这个请求时除了 featureCode 还会带上客户端身份（appId / clientNo /
/// clientType / clientVersion / customno）。只带 featureCode 时服务端仍可能返回 200，
/// 但验证码不会真正下发，表现为「点了发送却收不到」。这里与 app 端保持一致。
fn terminal_code_headers(feature_code: &str) -> Vec<(&'static str, String)> {
    vec![
        ("Accept", "application/json".to_string()),
        ("featureCode", feature_code.to_string()),
        ("appId", "ys7".to_string()),
        ("clientNo", "web_site".to_string()),
        ("clientType", "3".to_string()),
        ("clientVersion", LOGIN_VERSION.to_string()),
        ("customno", "1000001".to_string()),
        ("User-Agent", "okhttp/3.12.1".to_string()),
    ]
}

fn meta_code(value: &Value) -> Option<i64> {
    let raw = value.get("meta")?.get("code")?;
    raw.as_i64().or_else(|| raw.as_str().and_then(|s| s.parse().ok()))
}

fn meta_message(value: &Value) -> String {
    value
        .get("meta")
        .and_then(|meta| meta.get("msg").or_else(|| meta.get("message")))
        .and_then(|msg| msg.as_str())
        .unwrap_or("")
        .to_string()
}

fn read_tlv<'a>(input: &'a [u8], pos: &mut usize) -> Result<(u8, &'a [u8]), String> {
    if *pos + 2 > input.len() {
        return Err("登录公钥格式错误。".into());
    }
    let tag = input[*pos];
    *pos += 1;
    let first = input[*pos];
    *pos += 1;
    let len = if first & 0x80 == 0 {
        first as usize
    } else {
        let count = (first & 0x7f) as usize;
        if count == 0 || count > 4 || *pos + count > input.len() {
            return Err("登录公钥格式错误。".into());
        }
        let mut len = 0usize;
        for _ in 0..count {
            len = (len << 8) | input[*pos] as usize;
            *pos += 1;
        }
        len
    };
    if *pos + len > input.len() {
        return Err("登录公钥格式错误。".into());
    }
    let content = &input[*pos..*pos + len];
    *pos += len;
    Ok((tag, content))
}

fn parse_rsa_public_key(der: &[u8]) -> Result<(BigUint, BigUint), String> {
    let mut pos = 0;
    let (tag, sequence) = read_tlv(der, &mut pos)?;
    if tag != 0x30 {
        return Err("登录公钥格式错误。".into());
    }
    let mut inner = 0;
    let (alg_tag, _) = read_tlv(sequence, &mut inner)?;
    if alg_tag != 0x30 {
        return Err("登录公钥格式错误。".into());
    }
    let (bits_tag, bits) = read_tlv(sequence, &mut inner)?;
    if bits_tag != 0x03 || bits.is_empty() {
        return Err("登录公钥格式错误。".into());
    }
    let key_der = &bits[1..];
    let mut key_pos = 0;
    let (key_tag, key_sequence) = read_tlv(key_der, &mut key_pos)?;
    if key_tag != 0x30 {
        return Err("登录公钥格式错误。".into());
    }
    let mut seq_pos = 0;
    let (n_tag, modulus) = read_tlv(key_sequence, &mut seq_pos)?;
    let (e_tag, exponent) = read_tlv(key_sequence, &mut seq_pos)?;
    if n_tag != 0x02 || e_tag != 0x02 || modulus.is_empty() || exponent.is_empty() {
        return Err("登录公钥格式错误。".into());
    }
    Ok((BigUint::from_bytes_be(modulus), BigUint::from_bytes_be(exponent)))
}

/// RSA/ECB/PKCS1Padding，对应 app 的登录密码加密方式。
fn rsa_encrypt(public_key_b64: &str, message: &[u8]) -> Result<String, String> {
    let compact: String = public_key_b64.chars().filter(|c| !c.is_whitespace()).collect();
    let der = base64::engine::general_purpose::STANDARD
        .decode(compact)
        .map_err(|_| "登录公钥解码失败。".to_string())?;
    let (modulus, exponent) = parse_rsa_public_key(&der)?;
    let key_bytes = ((modulus.bits() + 7) / 8) as usize;
    if message.len() + 11 > key_bytes {
        return Err("登录信息超过公钥长度。".into());
    }
    let padding_len = key_bytes - 3 - message.len();
    let mut block = vec![0u8; key_bytes];
    block[0] = 0;
    block[1] = 2;
    let mut rng = rand::thread_rng();
    for byte in block.iter_mut().skip(2).take(padding_len) {
        *byte = loop {
            let value: u8 = rng.gen_range(1..=255);
            if value != 0 {
                break value;
            }
        };
    }
    block[2 + padding_len] = 0;
    block[3 + padding_len..].copy_from_slice(message);
    let value = BigUint::from_bytes_be(&block);
    let encrypted = value.modpow(&exponent, &modulus);
    let bytes = encrypted.to_bytes_be();
    if bytes.is_empty() || bytes.len() > key_bytes {
        return Err("登录密码加密失败。".into());
    }
    let mut padded = vec![0u8; key_bytes];
    padded[key_bytes - bytes.len()..].copy_from_slice(&bytes);
    Ok(base64::engine::general_purpose::STANDARD.encode(padded))
}

async fn fetch_public_key(feature_code: &str) -> Result<String, String> {
    let response = with_headers(
        http().get(format!("https://{API_HOST}/v3/users/publickey")),
        login_headers(feature_code),
    )
    .send()
    .await
    .map_err(|error| format!("无法连接萤石服务器：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("萤石登录公钥请求失败（HTTP {}）。", response.status().as_u16()));
    }
    let content: Value = response.json().await.map_err(|_| "萤石登录公钥响应无法解析。".to_string())?;
    if meta_code(&content) != Some(200) {
        return Err(format!("萤石登录公钥不可用：{}", service_message(&content)));
    }
    content
        .get("publicKey")
        .and_then(|key| key.as_str())
        .filter(|key| !key.is_empty())
        .map(|key| key.to_string())
        .ok_or_else(|| "萤石登录公钥为空。".to_string())
}

fn service_message(content: &Value) -> String {
    let message = meta_message(content);
    if message.is_empty() { "接口未返回原因".into() } else { message }
}

enum LoginStep {
    Success(Account),
    CodeRequired { access_token: String },
}

/// 登录失败：带上服务端错误码，方便调用方区分「验证码填错」和「表单不被接受」。
struct LoginFailure {
    code: Option<i64>,
    message: String,
}

impl LoginFailure {
    fn plain(message: impl Into<String>) -> Self {
        LoginFailure { code: None, message: message.into() }
    }

    /// 验证码本身填错：这类失败换表单重试没有意义。
    fn is_wrong_code(&self) -> bool {
        matches!(self.code, Some(1011) | Some(1012) | Some(1013) | Some(1014))
    }

    /// 服务端直接判表单参数不合法（400）：只有这类失败才值得换一种 msgType 再试。
    fn is_param_rejected(&self) -> bool {
        matches!(self.code, Some(400))
    }
}

/// 从登录成功的响应里取会话。v4 返回 `sessionInfo`，v5 返回 `loginSession` + `loginUser`。
fn account_from_login(content: &Value, account: &str, feature_code: &str) -> Result<Account, String> {
    let session = content
        .get("sessionInfo")
        .or_else(|| content.get("loginSession"))
        .ok_or_else(|| "萤石登录响应缺少会话信息。".to_string())?;
    let session_id = session
        .get("sessionId")
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "萤石登录响应缺少 sessionId。".to_string())?;
    let refresh_session_id = session
        .get("rfSessionId")
        .or_else(|| session.get("refreshSessionId"))
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_string();
    let user = content.get("loginUser");
    let user_id = session
        .get("userId")
        .or_else(|| user.and_then(|user| user.get("userId")))
        .map(|value| match value {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        })
        .unwrap_or_default();
    let user_name = session
        .get("userName")
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            user.and_then(|user| user.get("username"))
                .and_then(|value| value.as_str())
                .filter(|value| !value.is_empty())
        })
        .unwrap_or(account)
        .to_string();
    Ok(Account {
        account: user_name,
        feature_code: feature_code.to_string(),
        session_id: session_id.to_string(),
        refresh_session_id,
        user_id,
        // 区域跳转由调用方按错误码处理，这里始终留在大陆主站。
        api_host: API_HOST.to_string(),
    })
}

/// 把登录响应翻译成步骤或失败。
fn classify_login(content: &Value, account: &str, feature_code: &str) -> Result<LoginStep, LoginFailure> {
    let Some(code) = meta_code(content) else {
        return Err(LoginFailure::plain("萤石登录响应缺少状态码。"));
    };
    if code == 200 {
        return account_from_login(content, account, feature_code)
            .map(LoginStep::Success)
            .map_err(LoginFailure::plain);
    }
    if code == 6002 {
        let access_token = content
            .get("accessToken")
            .and_then(|value| value.as_str())
            .filter(|value| !value.is_empty())
            .map(|value| value.to_string())
            .ok_or_else(|| LoginFailure {
                code: Some(code),
                message: "萤石账号需要安全验证，但未返回验证凭证。".to_string(),
            })?;
        return Ok(LoginStep::CodeRequired { access_token });
    }
    let message = match code {
        1011 | 1012 => "验证码不正确，请核对后重试。".to_string(),
        1226 | 1201 | 1202 => "萤石账号或密码不正确。".to_string(),
        1100 | 1302 => "萤石登录区域跳转被拒绝，请稍后重试。".to_string(),
        1407 => "本机时间与萤石服务器不同步，请校准系统时间后重试。".to_string(),
        _ => {
            let detail = meta_message(content);
            if detail.is_empty() {
                format!("萤石登录失败（错误码 {code}）。")
            } else {
                format!("萤石登录失败（错误码 {code}）：{detail}")
            }
        }
    };
    Err(LoginFailure { code: Some(code), message })
}

async fn post_login(
    path: &str,
    feature_code: &str,
    fields: &[(&str, String)],
    account: &str,
) -> Result<LoginStep, LoginFailure> {
    let response = with_headers(
        http().post(format!("https://{API_HOST}{path}")),
        login_headers(feature_code),
    )
    .form(fields)
    .send()
    .await
    .map_err(|error| LoginFailure::plain(format!("无法连接萤石服务器：{error}")))?;
    if !response.status().is_success() {
        return Err(LoginFailure::plain(format!(
            "萤石登录失败（HTTP {}）。",
            response.status().as_u16()
        )));
    }
    let content: Value = response
        .json()
        .await
        .map_err(|_| LoginFailure::plain("萤石登录响应无法解析。"))?;
    classify_login(&content, account, feature_code)
}

/// 大陆 v4 登录：账号与「md5 密码 + 时间戳」都用登录公钥做 RSA 包装。
async fn login_step(
    account: &str,
    password: &str,
    feature_code: &str,
    code: Option<&str>,
    msg_type: Option<&str>,
) -> Result<LoginStep, LoginFailure> {
    let public_key = fetch_public_key(feature_code).await.map_err(LoginFailure::plain)?;
    let digest = format!("{:x}", Md5::digest(password.as_bytes()));
    let password_field = format!("{digest},{}", now());
    let encrypted_password =
        rsa_encrypt(&public_key, password_field.as_bytes()).map_err(LoginFailure::plain)?;
    let encrypted_account = rsa_encrypt(&public_key, account.as_bytes()).map_err(LoginFailure::plain)?;
    // 大陆登录表单的 msgType 默认就是 1（短信），首次登录不带验证码时也用它。
    let msg_type = msg_type.unwrap_or("1");
    let mut fields: Vec<(&str, String)> = vec![
        ("account", encrypted_account),
        ("password", encrypted_password),
        ("encrypted", "1".to_string()),
        ("featureCode", feature_code.to_string()),
        ("cuName", TERMINAL_NAME_B64.to_string()),
        ("bizType", if code.is_some() { "TERMINAL_BIND".to_string() } else { String::new() }),
        ("msgType", msg_type.to_string()),
    ];
    if let Some(code) = code {
        fields.push(("smsCode", code.to_string()));
    }
    post_login("/v3/users/login/v4", feature_code, &fields, account).await
}

/// 受信任设备通道：把验证码推给手机上已登录的萤石 App。
async fn send_terminal_code(feature_code: &str, access_token: &str) -> Result<(), String> {
    let response = with_headers(
        http().get(format!("https://{API_HOST}/v3/terminals/send/creditcode"))
            .query(&[("accessToken", access_token)]),
        terminal_code_headers(feature_code),
    )
    .send()
    .await
    .map_err(|error| format!("无法连接萤石服务器：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("发送验证码失败（HTTP {}）。", response.status().as_u16()));
    }
    let content: Value = response.json().await.map_err(|_| "发送验证码响应无法解析。".to_string())?;
    if meta_code(&content) == Some(200) {
        Ok(())
    } else {
        Err(format!("发送验证码失败：{}", service_message(&content)))
    }
}

/// 短信通道：终端绑定账号的验证码发到绑定手机。
///
/// 萤石 PC 客户端与多数第三方实现都走这条：登录返回 6002 后向
/// `/v3/sms/nologin/checkcode` 提交 `from=<账号>` 与 `bizType=TERMINAL_BIND`。
/// 服务端 200 即已下发短信；1141/1101 表示还要先答图形验证码。
async fn send_sms_code(account: &str, feature_code: &str) -> Result<(), String> {
    let response = with_headers(
        http().post(format!("https://{API_HOST}/v3/sms/nologin/checkcode")),
        base_headers(feature_code, None),
    )
    .form(&[("from", account), ("bizType", "TERMINAL_BIND")])
    .send()
    .await
    .map_err(|error| format!("无法连接萤石服务器：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("发送短信验证码失败（HTTP {}）。", response.status().as_u16()));
    }
    let content: Value = response.json().await.map_err(|_| "发送短信验证码响应无法解析。".to_string())?;
    match meta_code(&content) {
        Some(200) => Ok(()),
        Some(1141) | Some(1101) => Err(
            "萤石要求先完成图形验证码，暂时无法自动发送短信；请先在萤石 App 或萤石客户端登录一次，再回来重试。"
                .into(),
        ),
        _ => Err(format!("发送短信验证码失败：{}", service_message(&content))),
    }
}

/// app 端在挑战带联系方式元数据时用的发码端点：带 msgType 的未登录验证码接口。
/// 大陆通用端点发不出去时改走这里。
async fn send_sms_code_channel(account: &str, feature_code: &str) -> Result<(), String> {
    let response = with_headers(
        http().post(format!("https://{API_HOST}/v3/users/checkcode/mt/unlogin/v5")),
        base_headers(feature_code, None),
    )
    .form(&[("from", account), ("bizType", "TERMINAL_BIND"), ("msgType", "1")])
    .send()
    .await
    .map_err(|error| format!("无法连接萤石服务器：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("发送短信验证码失败（HTTP {}）。", response.status().as_u16()));
    }
    let content: Value = response.json().await.map_err(|_| "发送短信验证码响应无法解析。".to_string())?;
    if meta_code(&content) == Some(200) {
        Ok(())
    } else {
        Err(format!("发送短信验证码失败：{}", service_message(&content)))
    }
}

/// 短信发码：先用大陆通用的 `/v3/sms/nologin/checkcode`，被拒再试带通道的发码接口。
async fn send_sms_code_any(account: &str, feature_code: &str) -> Result<(), String> {
    match send_sms_code(account, feature_code).await {
        Ok(()) => Ok(()),
        Err(legacy) => match send_sms_code_channel(account, feature_code).await {
            Ok(()) => Ok(()),
            Err(channel) => Err(format!("{legacy}；改走带通道的发码接口也失败：{channel}")),
        },
    }
}

/// 按当前通道下发验证码；受信任设备通道被拒时自动改走短信，并把通道记下来，
/// 后续提交验证码时用对应通道的表单类型。
async fn dispatch_code(pending: &mut PendingLogin) -> Result<(), String> {
    if pending.channel == CodeChannel::TrustedDevice {
        if let Some(token) = pending.access_token.clone() {
            match send_terminal_code(&pending.feature_code, &token).await {
                Ok(()) => return Ok(()),
                Err(trusted) => {
                    return match send_sms_code_any(&pending.account, &pending.feature_code).await {
                        Ok(()) => {
                            pending.channel = CodeChannel::Sms;
                            Ok(())
                        }
                        Err(sms) => Err(format!("{trusted}；改发短信也失败：{sms}")),
                    };
                }
            }
        }
        pending.channel = CodeChannel::Sms;
    }
    let result = send_sms_code_any(&pending.account, &pending.feature_code).await;
    if result.is_ok() {
        pending.channel = CodeChannel::Sms;
    }
    result
}

enum FetchError {
    AuthExpired,
    Other(String),
}

/// 设备列表候选路径。
///
/// 大陆网关（api.ys7.com）的设备列表是 `GET /v3/devices`，带上
/// `groupId=-1&limit&offset&filter` 后返回 `deviceInfos` 以及 `cameraInfos`、
/// `connectionInfos`、`statusInfos` 等分栏。离线设备同样在 `deviceInfos` 里
/// （`status` 1 = 在线，2 = 离线），所以离线设备不会被接口过滤掉。
///
/// 另外两条曾经试过的路径都不是列表接口：
/// - `/v3/userdevices/v1/resources/pagelist`：不在大陆网关放行清单里，恒回
///   `{"meta":{"code":404,"message":"http allow list not found"}}`；国际网关仍在用。
/// - `/v3/devices/resources/pagelist`：网关会把它当成「按序列号查设备」，回
///   `{"meta":{"code":404,"message":"设备[pagelist]不存在或未添加"}}`，不是列表。
const DEVICE_LIST_PATHS: [&str; 2] = [
    "/v3/devices",
    "/v3/userdevices/v1/resources/pagelist",
];

/// 设备列表候选 filter：先要完整分栏（离线设备也会出现在 deviceInfos 里），
/// 服务端判参数错误时依次退回 app 端常用组合与只取 CLOUD。
const DEVICE_LIST_FILTERS: [&str; 3] = [
    "CLOUD, TIME_PLAN, CONNECTION, SWITCH, STATUS, WIFI, NODISTURB, KMS, P2P, CHANNEL, VTM, DETECTOR, FEATURE, CUSTOM_TAG, UPGRADE, VIDEO_QUALITY, QOS, PRODUCTS_INFO, SIM_CARD, MULTI_UPGRADE_EXT, FEATURE_INFO",
    "CONNECTION,STATUS,SWITCH,WIFI",
    "CLOUD",
];

const DEVICE_LIST_LIMIT: usize = 30;

struct ListRoute {
    path: &'static str,
    filter: &'static str,
}

enum PageOutcome {
    Ok(Value),
    /// 这条路径不是设备列表接口（网关放行清单外 / 被当成设备序列号 / 后端没有这条路由），
    /// 附带原因，换下一条路径。
    RouteUnavailable(String),
    /// 服务端判参数错误，同一条路径换下一个 filter。
    ParamRejected,
    AuthExpired,
    Other(String),
}

/// 记录设备列表探测结果，方便排查网关放行清单变化。不写账号、会话等敏感信息。
fn probe_log(line: String) {
    let Ok(dir) = crate::app_settings::directory() else {
        return;
    };
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0);
    let entry = format!("[{stamp}] {line}\n");
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("ezviz-device-probe.log"))
    {
        let _ = std::io::Write::write_all(&mut file, entry.as_bytes());
    }
}

fn short_filter(filter: &str) -> String {
    let mut text: String = filter.chars().filter(|value| !value.is_whitespace()).collect();
    if text.chars().count() > 48 {
        text = text.chars().take(48).collect::<String>() + "…";
    }
    text
}

fn body_prefix(body: &str) -> String {
    body.chars().take(120).collect::<String>().replace('\n', " ")
}

async fn fetch_device_page(account: &Account, path: &str, filter: &str, offset: usize) -> PageOutcome {
    let response = match with_headers(
        http()
            .get(format!("https://{}{}", account.api_host, path))
            .query(&[
                ("groupId", "-1".to_string()),
                ("limit", DEVICE_LIST_LIMIT.to_string()),
                ("offset", offset.to_string()),
                ("filter", filter.to_string()),
            ]),
        base_headers(&account.feature_code, Some(&account.session_id)),
    )
    .send()
    .await
    {
        Ok(response) => response,
        Err(error) => return PageOutcome::Other(format!("读取萤石设备失败：{error}")),
    };
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    let content: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let code = meta_code(&content);
    let tag = format!(
        "path={path} filter={} offset={offset} http={status} meta={code:?}",
        short_filter(filter)
    );
    if status == 401 || status == 403 || code == Some(401) || code == Some(403) {
        probe_log(format!("{tag} -> 登录态失效"));
        return PageOutcome::AuthExpired;
    }
    if status == 404 || status == 405 || status == 501 {
        let message = meta_message(&content);
        let reason = if message.contains("allow list") {
            "网关放行清单里没有这条路径"
        } else if message.contains("不存在或未添加") {
            "网关把这条路径当成设备序列号"
        } else {
            "后端没有这条路由"
        };
        probe_log(format!("{tag} -> 路由不可用（{reason}） body={}", body_prefix(&body)));
        return PageOutcome::RouteUnavailable(reason.to_string());
    }
    if status == 400 || code == Some(400) {
        probe_log(format!("{tag} -> 参数被拒 body={}", body_prefix(&body)));
        return PageOutcome::ParamRejected;
    }
    if !(200..300).contains(&status) {
        probe_log(format!("{tag} -> HTTP 失败 body={}", body_prefix(&body)));
        return PageOutcome::Other(format!("读取萤石设备失败（HTTP {status}）。"));
    }
    if let Some(code) = code {
        if code != 200 {
            probe_log(format!("{tag} -> 业务失败 {}", service_message(&content)));
            return PageOutcome::Other(format!("读取萤石设备失败：{}", service_message(&content)));
        }
    }
    let keys = content
        .as_object()
        .map(|map| map.keys().cloned().collect::<Vec<_>>().join(","))
        .unwrap_or_default();
    probe_log(format!("{tag} -> 成功 keys=[{keys}]"));
    PageOutcome::Ok(content)
}

/// 用网关放行的 `/v3/userdevices/token` 复核登录态：区分「会话真的过期」和
/// 「设备列表接口不认当前登录态」，避免后者把账号误清掉、逼用户重新收验证码。
async fn session_alive(account: &Account) -> Option<bool> {
    let response = with_headers(
        http().get(format!("https://{}/v3/userdevices/token", account.api_host)),
        base_headers(&account.feature_code, Some(&account.session_id)),
    )
    .send()
    .await
    .ok()?;
    let status = response.status().as_u16();
    let alive = if status == 401 || status == 403 {
        Some(false)
    } else if (200..300).contains(&status) {
        Some(true)
    } else {
        None
    };
    probe_log(format!("session_alive http={status} alive={alive:?}"));
    alive
}

/// 找到这条网关放行的设备列表路由，并把第一页一起带回来。
async fn resolve_list_route(account: &Account) -> Result<(ListRoute, Value), FetchError> {
    let mut last: Option<String> = None;
    let mut reasons: Vec<String> = Vec::new();
    let mut auth_seen = false;
    for path in DEVICE_LIST_PATHS {
        for filter in DEVICE_LIST_FILTERS {
            match fetch_device_page(account, path, filter, 0).await {
                PageOutcome::Ok(content) => {
                    probe_log(format!("选定设备列表路由 path={path} filter={}", short_filter(filter)));
                    return Ok((ListRoute { path, filter }, content));
                }
                PageOutcome::AuthExpired => {
                    auth_seen = true;
                    // 鉴权结果与 filter 无关，这条路径换 filter 没意义。
                    break;
                }
                PageOutcome::RouteUnavailable(reason) => {
                    if !reasons.contains(&reason) {
                        reasons.push(reason);
                    }
                    break;
                }
                PageOutcome::ParamRejected => continue,
                PageOutcome::Other(message) => {
                    if last.is_none() {
                        last = Some(message);
                    }
                    continue;
                }
            }
        }
    }
    if auth_seen {
        if session_alive(account).await == Some(false) {
            return Err(FetchError::AuthExpired);
        }
        return Err(FetchError::Other(
            "读取萤石设备失败：设备列表接口未接受当前登录态（HTTP 401），请重新登录萤石账号。".to_string(),
        ));
    }
    Err(FetchError::Other(match last {
        Some(message) => message,
        None if !reasons.is_empty() => format!(
            "读取萤石设备失败：萤石网关没有可用的设备列表接口（{}）。",
            reasons.join("；")
        ),
        None => "读取萤石设备失败。".to_string(),
    }))
}

fn row_text<'a>(row: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(text) = row.get(*key).and_then(|value| value.as_str()) {
            if !text.is_empty() {
                return Some(text);
            }
        }
    }
    None
}

fn flag_of(value: &Value) -> Option<bool> {
    match value {
        Value::Number(number) => number.as_i64().map(|raw| raw == 1),
        Value::Bool(flag) => Some(*flag),
        Value::String(text) => {
            let lower = text.to_ascii_lowercase();
            if lower == "1" || lower == "online" || lower == "true" {
                Some(true)
            } else if lower == "0" || lower == "offline" || lower == "false" {
                Some(false)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn row_online(row: &Value) -> Option<bool> {
    for key in ["status", "online", "isOnline", "netStatus", "deviceStatus"] {
        if let Some(flag) = row.get(key).and_then(flag_of) {
            return Some(flag);
        }
    }
    None
}

/// 分栏里的在线状态：CONNECTION / STATUS 以序列号或 resourceId 为键。
fn section_online(content: &Value, serial: &str) -> Option<bool> {
    for section in ["CONNECTION", "STATUS", "CONNECTION_STATUS"] {
        let Some(map) = content.get(section) else {
            continue;
        };
        let entry = map.get(serial).or_else(|| {
            map.as_object().and_then(|object| {
                object.values().find(|value| {
                    value.get("deviceSerial").and_then(|item| item.as_str()) == Some(serial)
                })
            })
        });
        let Some(entry) = entry else {
            continue;
        };
        if let Some(flag) = row_online(entry).or_else(|| flag_of(entry)) {
            return Some(flag);
        }
    }
    None
}

fn collect_rows(content: &Value) -> Vec<Value> {
    let mut rows = Vec::new();
    for key in ["deviceInfos", "resourceInfos", "devices", "list", "data"] {
        if let Some(array) = content.get(key).and_then(|value| value.as_array()) {
            rows.extend(array.iter().cloned());
        }
    }
    rows
}

fn push_device(
    devices: &mut Vec<EzvizDeviceView>,
    index: &mut std::collections::HashMap<String, usize>,
    content: &Value,
    row: &Value,
) {
    let Some(serial) = row_text(row, &["deviceSerial", "deviceId", "serial", "deviceSn"]) else {
        return;
    };
    let name = row_text(row, &["name", "deviceName", "resourceName", "deviceNickname", "nickname"])
        .unwrap_or(serial)
        .to_string();
    let category = row_text(row, &["deviceCategory", "deviceType", "category", "type"])
        .unwrap_or("")
        .to_string();
    let model = row_text(row, &["deviceSubCategory", "customType", "productModel", "model", "deviceModel"])
        .unwrap_or("")
        .to_string();
    let firmware = row_text(row, &["version", "firmwareVersion", "deviceVersion", "softVersion"])
        .unwrap_or("")
        .to_string();
    let online = row_online(row)
        .or_else(|| section_online(content, serial))
        .unwrap_or(false);
    if let Some(&at) = index.get(serial) {
        let existing = &mut devices[at];
        if existing.name == existing.id {
            existing.name = name;
        }
        if existing.category.is_empty() && !category.is_empty() {
            existing.category_label = device_kind_label(row, &category);
            existing.category = category;
        }
        if existing.model.is_empty() {
            existing.model = model;
        }
        if existing.firmware.is_empty() {
            existing.firmware = firmware;
        }
        if !existing.online {
            existing.online = online;
        }
        return;
    }
    index.insert(serial.to_string(), devices.len());
    devices.push(EzvizDeviceView {
        id: serial.to_string(),
        name,
        category_label: device_kind_label(row, &category),
        category,
        model,
        online,
        firmware,
    });
}

async fn fetch_devices(account: &Account) -> Result<Vec<EzvizDeviceView>, FetchError> {
    let (route, first) = resolve_list_route(account).await?;
    let mut devices: Vec<EzvizDeviceView> = Vec::new();
    let mut index: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut offset = 0usize;
    let mut pending = Some(first);
    for _ in 0..100 {
        let content = match pending.take() {
            Some(value) => value,
            // 后续分页失败时保留已经读到的设备，不再整批报错。
            None => match fetch_device_page(account, route.path, route.filter, offset).await {
                PageOutcome::Ok(value) => value,
                _ => break,
            },
        };
        let rows = collect_rows(&content);
        let row_count = rows.len();
        for row in &rows {
            push_device(&mut devices, &mut index, &content, row);
        }
        let has_next = content
            .get("page")
            .and_then(|page| page.get("hasNext"))
            .map(|value| value.as_bool().unwrap_or_else(|| value.as_i64().unwrap_or(0) != 0))
            .unwrap_or(false);
        offset += DEVICE_LIST_LIMIT;
        if !has_next || row_count == 0 || offset > 1000 {
            break;
        }
    }
    Ok(devices)
}

/// 设备类型标签。
///
/// `deviceCategory` 常常只是 `COMMON` 这类通用值，这时再看 `deviceType` /
/// `customType`（例如硬盘录像机的 `NVR-4-D`）里有没有更具体的类型。
fn device_kind_label(row: &Value, category: &str) -> String {
    let primary = category_label(category);
    if primary != "设备" {
        return primary;
    }
    for key in ["deviceType", "customType", "deviceSubCategory", "productModel"] {
        if let Some(text) = row_text(row, &[key]) {
            let label = category_label(text);
            if label != "设备" {
                return label;
            }
        }
    }
    primary
}

fn category_label(category: &str) -> String {
    let lower = category.to_ascii_lowercase();
    if lower.contains("nvr") || lower.contains("dvr") || lower.contains("recorder") {
        "硬盘录像机".into()
    } else if lower.contains("camera") || lower.contains("doorbell") || lower.contains("ipc") {
        "摄像头".into()
    } else if lower.contains("socket") || lower.contains("plug") {
        "插座".into()
    } else if lower.contains("light") {
        "灯具".into()
    } else if lower.contains("detector") || lower.contains("sensor") {
        "传感器".into()
    } else if lower.contains("lock") {
        "门锁".into()
    } else if lower.contains("router") || lower.contains("gateway") {
        "网关".into()
    } else {
        "设备".into()
    }
}

async fn refresh_session(account: &mut Account) -> Result<(), String> {
    if account.refresh_session_id.is_empty() {
        return Err("萤石登录已过期，请重新登录。".into());
    }
    let response = with_headers(
        http().put(format!("https://{}/v3/apigateway/login", account.api_host)),
        base_headers(&account.feature_code, Some(&account.session_id)),
    )
    .form(&[
        ("refreshSession", account.refresh_session_id.clone()),
        ("featureCode", account.feature_code.clone()),
        ("cuName", TERMINAL_NAME_B64.to_string()),
    ])
    .send()
    .await
    .map_err(|error| format!("无法连接萤石服务器：{error}"))?;
    if response.status().as_u16() == 401 || response.status().as_u16() == 403 {
        return Err("萤石登录已过期，请重新登录。".into());
    }
    if !response.status().is_success() {
        return Err(format!("刷新萤石登录失败（HTTP {}）。", response.status().as_u16()));
    }
    let content: Value = response.json().await.map_err(|_| "刷新萤石登录响应无法解析。".to_string())?;
    if meta_code(&content) != Some(200) {
        return Err("萤石登录已过期，请重新登录。".into());
    }
    let session = content.get("sessionInfo").ok_or_else(|| "刷新萤石登录响应缺少会话信息。".to_string())?;
    let session_id = session
        .get("sessionId")
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "刷新萤石登录响应缺少 sessionId。".to_string())?;
    account.session_id = session_id.to_string();
    if let Some(refresh) = session
        .get("refreshSessionId")
        .or_else(|| session.get("rfSessionId"))
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
    {
        account.refresh_session_id = refresh.to_string();
    }
    Ok(())
}

async fn reload_devices(app: &AppHandle, state: &Arc<EzvizState>) {
    let mut account = match state.inner.lock().await.account.clone() {
        Some(account) => account,
        None => return,
    };
    // 记住这轮刷新属于哪个账号：网络往返期间用户可能已经登出或换成别的账号，
    // 旧账号的刷新结果不能写回内存，更不能落盘——否则界面显示已退出，重启后又自动登录。
    let identity = (account.account.clone(), account.session_id.clone());
    let mut result = fetch_devices(&account).await;
    if matches!(result, Err(FetchError::AuthExpired)) {
        if refresh_session(&mut account).await.is_ok() {
            let adopted = {
                let mut inner = state.inner.lock().await;
                let same = inner.account.as_ref().is_some_and(|current| {
                    current.account == identity.0 && current.session_id == identity.1
                });
                if same {
                    inner.account = Some(account.clone());
                }
                same
            };
            if !adopted {
                // 会话已被登出或换成别的账号：这条刷新结果作废，不让旧会话复活。
                return;
            }
            save_account(&account);
            result = fetch_devices(&account).await;
        }
    }
    let mut inner = state.inner.lock().await;
    if inner.account.is_none() {
        return;
    }
    match result {
        Ok(devices) => {
            inner.devices = devices;
            inner.connected = true;
            inner.error = None;
        }
        Err(FetchError::AuthExpired) => {
            inner.account = None;
            inner.devices.clear();
            inner.connected = false;
            inner.error = Some("萤石登录已过期，请重新登录。".into());
            // 令牌已过期，删不掉也只是下次启动再走一遍同样的过期清理，不当错误上报。
            let _ = clear_account();
        }
        Err(FetchError::Other(message)) => {
            inner.connected = false;
            inner.error = Some(message);
        }
    }
    drop(inner);
    emit(app);
}

pub fn install(app: &AppHandle) {
    let state = Arc::new(EzvizState {
        inner: Mutex::new(Inner {
            account: load_account(),
            devices: Vec::new(),
            connected: false,
            error: None,
            pending: None,
        }),
    });
    app.manage(state);
}

#[tauri::command]
pub async fn ezviz_snapshot(state: tauri::State<'_, Arc<EzvizState>>) -> Result<EzvizSnapshot, String> {
    Ok(state.inner().snapshot().await)
}

#[tauri::command]
pub async fn ezviz_login(
    app: AppHandle,
    state: tauri::State<'_, Arc<EzvizState>>,
    account: String,
    password: String,
    code: Option<String>,
) -> Result<EzvizSnapshot, String> {
    let state: Arc<EzvizState> = state.inner().clone();
    let account = account.trim().to_string();
    let code = code.map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
    if account.is_empty() || password.is_empty() {
        return Err("请输入萤石账号和密码。".into());
    }
    let login_account = if let Some(code) = code.as_deref() {
        let pending = state.inner.lock().await.pending.take();
        let Some(mut pending) = pending.filter(|pending| pending.expires_at > now() && pending.account == account) else {
            return Err("验证码已过期，请重新输入账号密码登录。".into());
        };
        // 只有服务端明确判「参数错误」才换下一个 msgType 候选；
        // 验证码填错或过期必须原样报错，否则会白白消耗验证码的重试次数。
        let mut outcome: Option<Result<LoginStep, LoginFailure>> = None;
        for msg_type in pending.channel.login_msg_types() {
            let result = login_step(
                &pending.account,
                &pending.password,
                &pending.feature_code,
                Some(code),
                Some(msg_type),
            )
            .await;
            let retry = matches!(&result, Err(failure) if failure.is_param_rejected() && !failure.is_wrong_code());
            outcome = Some(result);
            if !retry {
                break;
            }
        }
        let step = match outcome {
            Some(Ok(step)) => step,
            Some(Err(failure)) => {
                // 失败时把待验证状态放回去，用户可以改验证码重试或点「重新发送验证码」，
                // 不用重新输一遍账号密码。
                pending.expires_at = now() + PENDING_TTL_SECONDS;
                state.inner.lock().await.pending = Some(pending);
                return Err(failure.message);
            }
            None => {
                pending.expires_at = now() + PENDING_TTL_SECONDS;
                state.inner.lock().await.pending = Some(pending);
                return Err("萤石登录失败，请重新获取验证码后再试。".into());
            }
        };
        match step {
            LoginStep::Success(account) => account,
            LoginStep::CodeRequired { access_token } => {
                pending.access_token = Some(access_token);
                pending.expires_at = now() + PENDING_TTL_SECONDS;
                let mut inner = state.inner.lock().await;
                inner.pending = Some(pending);
                return Err("验证码未通过，请检查后重试。".into());
            }
        }
    } else {
        let feature_code = random_hex(32);
        match login_step(&account, &password, &feature_code, None, None)
            .await
            .map_err(|failure| failure.message)?
        {
            LoginStep::Success(account) => {
                state.inner.lock().await.pending = None;
                account
            }
            LoginStep::CodeRequired { access_token } => {
                let mut pending = PendingLogin {
                    account,
                    password,
                    feature_code,
                    // 保留挑战令牌：验证码没收到时用户还要能点「重新发送验证码」，
                    // 而不是被一句「验证码已发送」挡回去重新输账号密码。
                    access_token: Some(access_token),
                    channel: CodeChannel::TrustedDevice,
                    expires_at: now() + PENDING_TTL_SECONDS,
                };
                let send_result = dispatch_code(&mut pending).await;
                let mut inner = state.inner.lock().await;
                inner.pending = Some(pending);
                inner.error = send_result.err().map(|message| format!("{message} 请点击“重新发送验证码”重试。"));
                drop(inner);
                emit(&app);
                return Ok(state.snapshot().await);
            }
        }
    };
    let devices = fetch_devices(&login_account).await;
    save_account(&login_account);
    {
        let mut inner = state.inner.lock().await;
        inner.account = Some(login_account);
        inner.pending = None;
        inner.devices = Vec::new();
        inner.error = None;
        inner.connected = false;
    }
    match devices {
        Ok(list) => {
            let mut inner = state.inner.lock().await;
            inner.devices = list;
            inner.connected = true;
        }
        Err(FetchError::AuthExpired) => {
            // 新登录的会话被拒绝时，交给 reload_devices 刷新会话或要求重新登录。
        }
        Err(FetchError::Other(message)) => {
            let mut inner = state.inner.lock().await;
            inner.error = Some(message);
        }
    }
    emit(&app);
    if !state.inner.lock().await.connected && state.inner.lock().await.account.is_some() {
        reload_devices(&app, &state).await;
    }
    Ok(state.snapshot().await)
}

#[tauri::command]
pub async fn ezviz_send_code(app: AppHandle, state: tauri::State<'_, Arc<EzvizState>>) -> Result<EzvizSnapshot, String> {
    let state: Arc<EzvizState> = state.inner().clone();
    let pending = state.inner.lock().await.pending.take();
    let Some(mut pending) = pending.filter(|pending| pending.expires_at > now()) else {
        return Err("请先输入萤石账号和密码登录。".into());
    };
    // 按当前通道重发；受信任设备通道被拒时会自动改走短信。
    let result = dispatch_code(&mut pending).await;
    pending.expires_at = now() + PENDING_TTL_SECONDS;
    {
        let mut inner = state.inner.lock().await;
        inner.pending = Some(pending);
        inner.error = match &result {
            Ok(()) => None,
            Err(message) => Some(message.clone()),
        };
    }
    emit(&app);
    result?;
    Ok(state.snapshot().await)
}

#[tauri::command]
pub async fn ezviz_logout(app: AppHandle, state: tauri::State<'_, Arc<EzvizState>>) -> Result<EzvizSnapshot, String> {
    let state: Arc<EzvizState> = state.inner().clone();
    // 先删落盘凭据：删不掉就直接报错，避免清完内存后留个会自己复活的账号文件。
    clear_account().map_err(|error| format!("退出登录失败：{error}"))?;
    {
        let mut inner = state.inner.lock().await;
        inner.account = None;
        inner.devices.clear();
        inner.connected = false;
        inner.error = None;
        inner.pending = None;
    }
    emit(&app);
    Ok(state.snapshot().await)
}

#[tauri::command]
pub async fn ezviz_refresh(app: AppHandle, state: tauri::State<'_, Arc<EzvizState>>) -> Result<EzvizSnapshot, String> {
    let state: Arc<EzvizState> = state.inner().clone();
    if state.inner.lock().await.account.is_none() {
        return Err("请先登录萤石账号。".into());
    }
    reload_devices(&app, &state).await;
    Ok(state.snapshot().await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn category_labels_cover_camera_and_socket() {
        assert_eq!(category_label("Camera"), "摄像头");
        assert_eq!(category_label("BDoorBell"), "摄像头");
        assert_eq!(category_label("Socket"), "插座");
        assert_eq!(category_label("Lighting"), "灯具");
        assert_eq!(category_label("Unknown"), "设备");
        assert_eq!(category_label("NVR-4-D"), "硬盘录像机");
    }

    #[test]
    fn sms_channel_submits_msg_type_one_first() {
        assert_eq!(CodeChannel::Sms.login_msg_types(), &["1", "3"]);
        assert_eq!(CodeChannel::TrustedDevice.login_msg_types(), &["4"]);
    }

    #[test]
    fn param_rejection_is_retried_but_wrong_code_is_not() {
        let param = LoginFailure { code: Some(400), message: "参数错误".to_string() };
        assert!(param.is_param_rejected());
        assert!(!param.is_wrong_code());
        let wrong = LoginFailure { code: Some(1011), message: "验证码不正确".to_string() };
        assert!(wrong.is_wrong_code());
        assert!(!wrong.is_param_rejected());
    }

    #[test]
    fn mask_account_hides_digits_and_email() {
        assert_eq!(mask_account("13812345678"), "138****5678");
        assert_eq!(mask_account("someone@example.com"), "so***@example.com");
    }

    #[test]
    fn rsa_encrypt_returns_modulus_sized_ciphertext() {
        // Synthetic 1024-bit test public key (SPKI DER, base64).
        let key = "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDvkcdHck5+BcTn+23rQ2pwdoYz2XRtsMXMc+W8QRDQKnddW42H+TEgMmrjrRMjGtZ6vNbQpdOgG3LQ7rBe2kGb0G+FFk09lX6XXmruR+4NgKs9EcU5S3Kii1XEDPvzuFLt8s8o6LhlG/sVV+WqiSLQLY8uDX+vnqsUEPlG1qqtewIDAQAB";
        let first = rsa_encrypt(key, b"test-message").expect("encrypt");
        let second = rsa_encrypt(key, b"test-message").expect("encrypt");
        assert_eq!(base64::engine::general_purpose::STANDARD.decode(&first).unwrap().len(), 128);
        assert_ne!(first, second);
    }

    #[test]
    fn device_list_prefers_mainland_route() {
        assert_eq!(DEVICE_LIST_PATHS[0], "/v3/devices");
        assert!(DEVICE_LIST_PATHS.contains(&"/v3/userdevices/v1/resources/pagelist"));
        // 网关会把这条路径当成「按序列号查设备」，不是列表接口。
        assert!(!DEVICE_LIST_PATHS.contains(&"/v3/devices/resources/pagelist"));
        assert_eq!(DEVICE_LIST_FILTERS.len(), 3);
    }

    #[test]
    fn short_filter_is_compact() {
        assert_eq!(short_filter("CONNECTION, STATUS"), "CONNECTION,STATUS");
        assert!(short_filter(DEVICE_LIST_FILTERS[0]).chars().count() <= 49);
    }

    #[test]
    fn device_rows_merge_sections_and_keep_offline() {
        let content = json!({
            "meta": { "code": 200 },
            "deviceInfos": [
                { "deviceSerial": "SERIAL0001", "deviceCategory": "NVR", "name": "DS-7604N-F1/YZ", "status": 0 }
            ],
            "resourceInfos": [
                { "deviceSerial": "SERIAL0001", "resourceId": "abc", "deviceSubCategory": "DS-7604N-F1" },
                { "deviceSerial": "SERIAL0002", "deviceName": "客厅摄像头" }
            ],
            "CONNECTION": { "SERIAL0002": { "status": 1 } }
        });
        let mut devices = Vec::new();
        let mut index = std::collections::HashMap::new();
        for row in collect_rows(&content) {
            push_device(&mut devices, &mut index, &content, &row);
        }
        assert_eq!(devices.len(), 2);
        let nvr = &devices[0];
        assert_eq!(nvr.id, "SERIAL0001");
        assert_eq!(nvr.name, "DS-7604N-F1/YZ");
        assert_eq!(nvr.model, "DS-7604N-F1");
        assert!(!nvr.online);
        let camera = &devices[1];
        assert_eq!(camera.id, "SERIAL0002");
        assert_eq!(camera.name, "客厅摄像头");
        assert!(camera.online);
    }

    /// 大陆网关 `GET /v3/devices` 的返回结构（序列号等已替换为占位值）：
    /// 离线设备照样在 `deviceInfos` 里，`cameraInfos` 是通道而不是独立设备。
    #[test]
    fn mainland_devices_payload_lists_offline_nvr() {
        let content = json!({
            "meta": { "code": 200, "message": "操作成功" },
            "page": { "offset": 0, "limit": 30, "totalResults": 0, "hasNext": false },
            "deviceInfos": [
                {
                    "name": "DS-7604N-F1/YZ(SERIAL0001)",
                    "deviceSerial": "SERIAL0001",
                    "fullSerial": "NVR-4-D0420241104CCRRSERIAL0001WVU",
                    "deviceType": "NVR-4-D",
                    "customType": "DS-7604N-F1/YZ",
                    "deviceCategory": "COMMON",
                    "category": "UNKNOWN",
                    "version": "V4.31.100 build 240305",
                    "status": 2,
                    "offlineTime": "2026-06-02 00:32:48",
                    "channelNumber": 4
                },
                {
                    "name": "客厅摄像头",
                    "deviceSerial": "SERIAL0002",
                    "deviceType": "CS-C6N",
                    "deviceCategory": "COMMON",
                    "version": "V5.7.14",
                    "status": 1
                }
            ],
            "cameraInfos": [
                { "cameraId": "cam-1", "cameraName": "视频1@DS-7604N-F1/YZ", "channelNo": 1, "deviceSerial": "SERIAL0001" },
                { "cameraId": "cam-2", "cameraName": "视频2@DS-7604N-F1/YZ", "channelNo": 2, "deviceSerial": "SERIAL0001" },
                { "cameraId": "cam-3", "cameraName": "视频3@DS-7604N-F1/YZ", "channelNo": 3, "deviceSerial": "SERIAL0001" },
                { "cameraId": "cam-4", "cameraName": "视频4@DS-7604N-F1/YZ", "channelNo": 4, "deviceSerial": "SERIAL0001" }
            ],
            "connectionInfos": { "SERIAL0001": { "serial": "SERIAL0001", "natType": 0, "upnp": false } },
            "statusInfos": { "SERIAL0001": { "globalStatus": 0, "diskNum": 1, "isEncrypt": 1 } }
        });
        let mut devices = Vec::new();
        let mut index = std::collections::HashMap::new();
        for row in collect_rows(&content) {
            push_device(&mut devices, &mut index, &content, &row);
        }
        // cameraInfos 是通道，不能被当成独立设备重复计数。
        assert_eq!(devices.len(), 2);
        let nvr = &devices[0];
        assert_eq!(nvr.id, "SERIAL0001");
        assert_eq!(nvr.name, "DS-7604N-F1/YZ(SERIAL0001)");
        assert_eq!(nvr.model, "DS-7604N-F1/YZ");
        assert_eq!(nvr.category_label, "硬盘录像机");
        assert_eq!(nvr.firmware, "V4.31.100 build 240305");
        assert!(!nvr.online);
        let camera = &devices[1];
        assert_eq!(camera.id, "SERIAL0002");
        assert_eq!(camera.category_label, "设备");
        assert!(camera.online);
    }
}
