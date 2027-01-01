//! 第三方凭据落盘加密。
//!
//! 账号令牌、原始密码、摄像头密码等敏感内容不再以明文 JSON 写入应用数据目录：
//!
//! * 主密钥优先保存在系统凭据管理器（Windows 凭据管理器 / macOS 钥匙串 / Secret
//!   Service），与小米账号会话的保存方式一致，密钥本身不进文件、不随备份导出。
//! * 系统凭据管理器不可用时（例如部分移动端环境）回退到应用数据目录下的
//!   0600 权限密钥文件，保证功能不中断。
//! * 文件内容统一用 AES-256-GCM 加密，随机 96 位 nonce，附加认证数据绑定本格式版本。
//! * 读取时兼容旧版明文 JSON：能正常解析就在本次读取后自动改写为密文，完成迁移。
//!
//! 主密钥丢失（例如凭据管理器条目被清空）时旧文件无法解密，调用方按“未登录”处理，
//! 用户重新登录即可；本模块不会覆盖或删除无法解密的文件。

use crate::error::{AppError, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use zeroize::Zeroizing;

const KEYRING_SERVICE: &str = "io.mijiadesktop.client.store-key.v1";
const KEYRING_ACCOUNT: &str = "master-key";
const KEY_FILE: &str = "secret-store-master-key";
const ENVELOPE_VERSION: u64 = 2;
const ENVELOPE_ALG: &str = "A256GCM";
const AAD: &[u8] = b"mijia-secret-store-v2";
const NONCE_LEN: usize = 12;
const KEY_LEN: usize = 32;

#[derive(Serialize, Deserialize)]
struct Envelope {
    v: u64,
    alg: String,
    nonce: String,
    ct: String,
}

fn failure() -> AppError {
    AppError::new(
        "secretStore",
        "无法读取或保存本机加密凭据。",
        true,
    )
}

fn decode_key(raw: &str) -> Option<Zeroizing<[u8; KEY_LEN]>> {
    let bytes = Zeroizing::new(B64.decode(raw.trim()).ok()?);
    if bytes.len() != KEY_LEN {
        return None;
    }
    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    key.copy_from_slice(bytes.as_slice());
    Some(key)
}

fn random_key() -> Zeroizing<[u8; KEY_LEN]> {
    Zeroizing::new(rand::random::<[u8; KEY_LEN]>())
}

fn key_file_path() -> Result<std::path::PathBuf> {
    Ok(crate::app_settings::directory()?.join(KEY_FILE))
}

fn read_key_file() -> Option<Zeroizing<[u8; KEY_LEN]>> {
    let raw = std::fs::read_to_string(key_file_path().ok()?).ok()?;
    decode_key(&raw)
}

fn write_key_file(key: &[u8; KEY_LEN]) -> Result<()> {
    let path = key_file_path()?;
    let encoded = Zeroizing::new(B64.encode(key));
    crate::app_settings::atomic_write(&path, encoded.as_bytes())?;
    restrict_permissions(&path);
    Ok(())
}

/// 优先使用系统凭据管理器；不可用时回退到本地密钥文件。
fn load_or_create_key() -> Result<Zeroizing<[u8; KEY_LEN]>> {
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT) {
        match entry.get_password() {
            Ok(raw) => {
                // 已有条目但内容无法解析时直接报错，避免生成新密钥把旧文件变成死数据。
                return decode_key(&raw).ok_or_else(failure);
            }
            Err(keyring::Error::NoEntry) => {
                let key = random_key();
                let encoded = Zeroizing::new(B64.encode(&key[..]));
                if entry.set_password(encoded.as_str()).is_ok() {
                    return Ok(key);
                }
            }
            Err(_) => {}
        }
    }
    if let Some(key) = read_key_file() {
        return Ok(key);
    }
    let key = random_key();
    write_key_file(&*key)?;
    Ok(key)
}

fn cached_key() -> &'static Mutex<Option<Zeroizing<[u8; KEY_LEN]>>> {
    static CACHE: OnceLock<Mutex<Option<Zeroizing<[u8; KEY_LEN]>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn current_key() -> Result<Zeroizing<[u8; KEY_LEN]>> {
    #[cfg(test)]
    if let Some(key) = test_key() {
        return Ok(key);
    }
    let mut guard = cached_key().lock().map_err(|_| failure())?;
    if let Some(key) = guard.as_ref() {
        return Ok(key.clone());
    }
    let key = load_or_create_key()?;
    *guard = Some(key.clone());
    Ok(key)
}

#[cfg(test)]
static TEST_KEY: Mutex<Option<[u8; KEY_LEN]>> = Mutex::new(None);

#[cfg(test)]
fn test_key() -> Option<Zeroizing<[u8; KEY_LEN]>> {
    TEST_KEY
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|key| Zeroizing::new(*key)))
}

fn seal(key: &[u8; KEY_LEN], plaintext: &[u8]) -> Result<Vec<u8>> {
    let unbound = UnboundKey::new(&AES_256_GCM, key).map_err(|_| failure())?;
    let sealing = LessSafeKey::new(unbound);
    let nonce_bytes = rand::random::<[u8; NONCE_LEN]>();
    let mut buffer = plaintext.to_vec();
    sealing
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce_bytes),
            Aad::from(AAD),
            &mut buffer,
        )
        .map_err(|_| failure())?;
    let envelope = Envelope {
        v: ENVELOPE_VERSION,
        alg: ENVELOPE_ALG.to_string(),
        nonce: B64.encode(nonce_bytes),
        ct: B64.encode(&buffer),
    };
    serde_json::to_vec(&envelope).map_err(|_| failure())
}

fn open(key: &[u8; KEY_LEN], envelope: &Envelope) -> Result<Zeroizing<Vec<u8>>> {
    if envelope.v != ENVELOPE_VERSION || envelope.alg != ENVELOPE_ALG {
        return Err(failure());
    }
    let nonce_bytes = B64.decode(envelope.nonce.as_str()).map_err(|_| failure())?;
    if nonce_bytes.len() != NONCE_LEN {
        return Err(failure());
    }
    let mut nonce = [0u8; NONCE_LEN];
    nonce.copy_from_slice(&nonce_bytes);
    let mut buffer = B64
        .decode(envelope.ct.as_str())
        .map_err(|_| failure())?;
    let unbound = UnboundKey::new(&AES_256_GCM, key).map_err(|_| failure())?;
    let opening = LessSafeKey::new(unbound);
    let plain = opening
        .open_in_place(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(AAD),
            &mut buffer,
        )
        .map_err(|_| failure())?;
    let length = plain.len();
    buffer.truncate(length);
    Ok(Zeroizing::new(buffer))
}

fn parse_envelope(bytes: &[u8]) -> Option<Envelope> {
    let value: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    let object = value.as_object()?;
    if object.get("v")?.as_u64()? != ENVELOPE_VERSION {
        return None;
    }
    if object.get("alg")?.as_str()? != ENVELOPE_ALG {
        return None;
    }
    if !object.get("ct")?.is_string() || !object.get("nonce")?.is_string() {
        return None;
    }
    serde_json::from_value(value).ok()
}

/// 形似加密信封但版本/算法不认识的 JSON：不能当明文解析，更不能改写覆盖。
fn looks_like_envelope(bytes: &[u8]) -> bool {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return false;
    };
    let Some(object) = value.as_object() else {
        return false;
    };
    object.get("ct").is_some_and(|item| item.is_string())
        && (object.contains_key("v") || object.contains_key("alg"))
}

fn restrict_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

/// 把任意可序列化内容加密后写入 `path`。
pub fn save_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let plaintext = Zeroizing::new(serde_json::to_vec(value).map_err(|_| failure())?);
    let key = current_key()?;
    let sealed = seal(&*key, plaintext.as_slice())?;
    crate::app_settings::atomic_write(path, &sealed)?;
    restrict_permissions(path);
    Ok(())
}

/// 由本模块管理的凭据文件（相对应用数据目录）。
///
/// 启动时按这张表主动迁移，旧版本留在磁盘上的明文不必等用户打开对应页面才被发现。
pub const MANAGED_FILES: &[&str] = &[
    "utility.json",
    "midea-account-v1.json",
    "haier-account-v1.json",
    "hejiaqin-account-v1.json",
    "xiaoyi-account-v1.json",
    "ezviz-account-v1.json",
    "unicom-account-v1.json",
    "third-party-ecovacs-account-v1.json",
    "third-party-lan-cameras-v1.json",
];

static MIGRATION_ISSUES: OnceLock<Mutex<Vec<String>>> = OnceLock::new();

fn migration_issues() -> &'static Mutex<Vec<String>> {
    MIGRATION_ISSUES.get_or_init(|| Mutex::new(Vec::new()))
}

/// 记一条迁移问题：写进诊断日志，并留给界面「复制诊断」时显示，
/// 不再像以前那样 `let _ =` 静默丢掉。
pub fn record_migration_issue(issue: String) {
    eprintln!("[secret-store] {issue}");
    if let Ok(mut guard) = migration_issues().lock() {
        if guard.len() < 32 {
            guard.push(issue);
        }
    }
}

/// 自本次进程启动以来尚未解决的迁移问题。
pub fn pending_migration_issues() -> Vec<String> {
    migration_issues()
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Migration {
    /// 文件不存在。
    Absent,
    /// 已经是加密信封，无需迁移。
    Encrypted,
    /// 本次已把旧明文改写成密文。
    Migrated,
    /// 迁移失败，文件仍是明文。
    Failed,
}

/// 主动迁移单个文件：明文 → 密文。
///
/// 与 `load_json` 的懒迁移不同，这里不需要先有调用方去读文件，
/// 而且失败一定留痕（`pending_migration_issues`）。
pub fn migrate_file(path: &Path) -> Migration {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Migration::Absent,
        Err(error) => {
            record_migration_issue(format!("{}: 无法读取（{error}），迁移未完成", path.display()));
            return Migration::Failed;
        }
    };
    if parse_envelope(&bytes).is_some() {
        return Migration::Encrypted;
    }
    if looks_like_envelope(&bytes) {
        record_migration_issue(format!(
            "{}: 是无法识别的加密信封版本，未改动；请检查主密钥是否被替换",
            path.display()
        ));
        return Migration::Failed;
    }
    let value: serde_json::Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) => {
            record_migration_issue(format!("{}: 内容既不是密文也不是合法 JSON，未改动", path.display()));
            return Migration::Failed;
        }
    };
    match save_json(path, &value) {
        Ok(()) => {
            restrict_permissions(path);
            Migration::Migrated
        }
        Err(_) => {
            record_migration_issue(format!(
                "{}: 加密改写失败，文件仍是明文，下次启动重试",
                path.display()
            ));
            Migration::Failed
        }
    }
}

/// 启动时把数据目录下所有旧明文凭据一次性迁移。
pub fn migrate_directory(dir: &Path) -> Vec<String> {
    let mut report = Vec::new();
    for name in MANAGED_FILES {
        let path = dir.join(name);
        match migrate_file(&path) {
            Migration::Migrated => report.push(format!("{name}: 已从明文迁移为加密存储")),
            Migration::Failed => report.push(format!("{name}: 迁移失败，仍为明文")),
            Migration::Absent | Migration::Encrypted => {}
        }
    }
    report
}

/// 读取并解密 `path`；旧版明文文件在成功解析后自动改写为密文。
///
/// 文件不存在、内容损坏、密钥丢失或解密失败时返回 `None`，且不会改动原文件。
pub fn load_json<T: DeserializeOwned + Serialize>(path: &Path) -> Option<T> {
    let bytes = std::fs::read(path).ok()?;
    let envelope = parse_envelope(&bytes);
    let legacy = envelope.is_none();
    if legacy && looks_like_envelope(&bytes) {
        // 未知版本的加密信封：既不当明文解析，也不迁移覆盖。
        return None;
    }
    let plaintext = match envelope {
        Some(envelope) => {
            let key = current_key().ok()?;
            open(&*key, &envelope).ok()?
        }
        // 旧版明文：先按原样解析，解析成功后再迁移。
        None => Zeroizing::new(bytes.clone()),
    };
    let value: T = serde_json::from_slice(plaintext.as_slice()).ok()?;
    if legacy && save_json(path, &value).is_err() {
        record_migration_issue(format!(
            "{}: 旧明文迁移为密文失败，本次仍以明文留在磁盘上，下次启动重试",
            path.display()
        ));
    }
    Some(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::MutexGuard;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn isolated<R>(run: impl FnOnce() -> R) -> R {
        let guard: MutexGuard<()> = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        *TEST_KEY.lock().unwrap_or_else(|e| e.into_inner()) = Some([7u8; KEY_LEN]);
        let result = run();
        *TEST_KEY.lock().unwrap_or_else(|e| e.into_inner()) = None;
        drop(guard);
        result
    }

    fn temp_file(name: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("mijia-secret-store-{}-{}", uuid::Uuid::new_v4(), name));
        path
    }

    #[test]
    fn saved_file_is_encrypted_and_round_trips() {
        isolated(|| {
            let path = temp_file("round-trip.json");
            let secret = serde_json::json!({"password": "plain-text-secret", "token": "token-value"});
            save_json(&path, &secret).unwrap();
            let raw = std::fs::read_to_string(&path).unwrap();
            assert!(!raw.contains("plain-text-secret"));
            assert!(!raw.contains("token-value"));
            assert!(raw.contains("A256GCM"));
            let restored: serde_json::Value = load_json(&path).unwrap();
            assert_eq!(restored, secret);
            let _ = std::fs::remove_file(&path);
        });
    }

    #[test]
    fn legacy_plaintext_is_read_then_migrated_to_ciphertext() {
        isolated(|| {
            let path = temp_file("legacy.json");
            let legacy = serde_json::json!({"username": "user", "accessToken": "legacy-token"});
            std::fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();
            let restored: serde_json::Value = load_json(&path).unwrap();
            assert_eq!(restored, legacy);
            let raw = std::fs::read_to_string(&path).unwrap();
            assert!(!raw.contains("legacy-token"));
            let again: serde_json::Value = load_json(&path).unwrap();
            assert_eq!(again, legacy);
            let _ = std::fs::remove_file(&path);
        });
    }

    #[test]
    fn tampered_ciphertext_is_rejected_without_touching_the_file() {
        isolated(|| {
            let path = temp_file("tampered.json");
            let secret = serde_json::json!({"token": "keep-me"});
            save_json(&path, &secret).unwrap();
            let mut envelope: Envelope = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            let mut ct = B64.decode(envelope.ct.as_str()).unwrap();
            ct[0] ^= 0xff;
            envelope.ct = B64.encode(&ct);
            let tampered = serde_json::to_vec(&envelope).unwrap();
            std::fs::write(&path, &tampered).unwrap();
            let restored: Option<serde_json::Value> = load_json(&path);
            assert!(restored.is_none());
            assert_eq!(std::fs::read(&path).unwrap(), tampered);
            let _ = std::fs::remove_file(&path);
        });
    }

    #[test]
    fn another_key_cannot_open_the_file() {
        isolated(|| {
            let path = temp_file("other-key.json");
            let secret = serde_json::json!({"token": "value"});
            save_json(&path, &secret).unwrap();
            let bytes = std::fs::read(&path).unwrap();
            let envelope = parse_envelope(&bytes).unwrap();
            assert!(open(&[9u8; KEY_LEN], &envelope).is_err());
            let _ = std::fs::remove_file(&path);
        });
    }

    #[test]
    fn missing_file_and_unknown_envelope_return_none() {
        isolated(|| {
            let path = temp_file("missing.json");
            let restored: Option<serde_json::Value> = load_json(&path);
            assert!(restored.is_none());
            let unknown = b"{\"v\":1,\"alg\":\"A256GCM\",\"nonce\":\"aa\",\"ct\":\"bb\"}";
            std::fs::write(&path, unknown).unwrap();
            let restored: Option<serde_json::Value> = load_json(&path);
            assert!(restored.is_none());
            // 未知版本不得被当成明文覆盖。
            assert_eq!(std::fs::read(&path).unwrap(), unknown.to_vec());
            let _ = std::fs::remove_file(&path);
        });
    }
}
