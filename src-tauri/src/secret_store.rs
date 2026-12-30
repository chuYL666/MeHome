//! 账号凭据存储。
//!
//! 桌面端沿用系统凭据库；安卓没有 keyring 后端，凭据落在应用私有目录里，
//! 只有本应用自身的 uid 能读到。

use std::fmt;

#[derive(Debug)]
pub enum Error {
    NoEntry,
    Other,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoEntry => write!(f, "no entry"),
            Self::Other => write!(f, "credential store failure"),
        }
    }
}

#[cfg(not(target_os = "android"))]
mod backend {
    use super::Error;

    pub struct Entry {
        inner: keyring::Entry,
    }

    impl Entry {
        pub fn new(service: &str, account: &str) -> Result<Self, Error> {
            keyring::Entry::new(service, account)
                .map(|inner| Self { inner })
                .map_err(|_| Error::Other)
        }
        pub fn get_password(&self) -> Result<String, Error> {
            self.inner.get_password().map_err(|error| match error {
                keyring::Error::NoEntry => Error::NoEntry,
                _ => Error::Other,
            })
        }
        pub fn set_password(&self, value: &str) -> Result<(), Error> {
            self.inner.set_password(value).map_err(|_| Error::Other)
        }
        pub fn delete_credential(&self) -> Result<(), Error> {
            self.inner.delete_credential().map_err(|error| match error {
                keyring::Error::NoEntry => Error::NoEntry,
                _ => Error::Other,
            })
        }
    }
}

#[cfg(target_os = "android")]
mod backend {
    use super::Error;
    use base64::Engine;
    use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
    use std::io::Write;
    use std::path::PathBuf;
    use std::sync::{Mutex, OnceLock};

    static DIR: OnceLock<PathBuf> = OnceLock::new();
    /// 读写全走这把锁：以前读-改-写没有互斥，两个命令同时保存会把彼此的凭据抹掉。
    static LOCK: Mutex<()> = Mutex::new(());
    const KEY_FILE: &str = "device.key";
    const MAX_BYTES: u64 = 4 * 1024 * 1024;

    #[derive(serde::Serialize, serde::Deserialize)]
    struct Vault {
        version: u32,
        nonce: String,
        data: String,
    }

    /// 由移动端入口在 Tauri 初始化后调用，之后所有读写都落在应用私有目录。
    /// 覆盖安装/升级时绝不清空 credentials.json：只要用户没有卸载、没有清除
    /// 应用数据，并且签名不变，升级后就应继续使用原来的登录态。
    pub fn install(dir: PathBuf) {
        let _ = std::fs::create_dir_all(&dir);
        let _ = DIR.set(dir);
    }

    fn file() -> Result<PathBuf, Error> {
        let dir = DIR.get().ok_or(Error::Other)?;
        std::fs::create_dir_all(dir).map_err(|_| Error::Other)?;
        Ok(dir.join("credentials.json"))
    }

    /// 本机主密钥：第一次落盘时随机生成，权限 0600，只用来做信封加密。
    /// 密钥和密文都在私有目录里，root/取证仍可拿到，但备份、adb 直接读、
    /// 换机迁移都不会再出现明文口令（审查报告 S2）。
    fn key_bytes() -> Result<[u8; 32], Error> {
        let dir = DIR.get().ok_or(Error::Other)?;
        let path = dir.join(KEY_FILE);
        if let Ok(bytes) = std::fs::read(&path) {
            if bytes.len() == 32 {
                let mut key = [0u8; 32];
                key.copy_from_slice(&bytes);
                return Ok(key);
            }
            return Err(Error::Other);
        }
        use rand::RngCore;
        let mut key = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut key);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut handle = options.open(&path).map_err(|_| Error::Other)?;
        handle.write_all(&key).map_err(|_| Error::Other)?;
        let _ = handle.sync_all();
        Ok(key)
    }

    fn encrypt(plain: &[u8]) -> Result<Vault, Error> {
        let key = key_bytes()?;
        let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &key).map_err(|_| Error::Other)?);
        let mut nonce = [0u8; 12];
        use rand::RngCore;
        rand::thread_rng().fill_bytes(&mut nonce);
        let mut buffer = plain.to_vec();
        key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::empty(), &mut buffer)
            .map_err(|_| Error::Other)?;
        let engine = base64::engine::general_purpose::STANDARD;
        Ok(Vault {
            version: 2,
            nonce: engine.encode(nonce),
            data: engine.encode(buffer),
        })
    }

    fn decrypt(vault: &Vault) -> Result<Vec<u8>, Error> {
        let engine = base64::engine::general_purpose::STANDARD;
        let nonce = engine.decode(vault.nonce.as_bytes()).map_err(|_| Error::Other)?;
        if nonce.len() != 12 {
            return Err(Error::Other);
        }
        let mut data = engine.decode(vault.data.as_bytes()).map_err(|_| Error::Other)?;
        let key = key_bytes()?;
        let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &key).map_err(|_| Error::Other)?);
        let mut nonce_bytes = [0u8; 12];
        nonce_bytes.copy_from_slice(&nonce);
        let plain = key
            .open_in_place(Nonce::assume_unique_for_key(nonce_bytes), Aad::empty(), &mut data)
            .map_err(|_| Error::Other)?;
        Ok(plain.to_vec())
    }

    pub struct Entry {
        service: String,
        account: String,
    }

    impl Entry {
        pub fn new(service: &str, account: &str) -> Result<Self, Error> {
            Ok(Self {
                service: service.to_owned(),
                account: account.to_owned(),
            })
        }
        fn read_text() -> Result<Option<String>, Error> {
            let path = file()?;
            match std::fs::metadata(&path) {
                Ok(meta) if meta.len() > MAX_BYTES => Err(Error::Other),
                Ok(_) => std::fs::read_to_string(&path).map(Some).map_err(|_| Error::Other),
                Err(_) => Ok(None),
            }
        }
        /// 兼容旧版（1.3.56 及更早）留下的明文数组：读到就地迁移成密文。
        /// 解析失败不再当成空表，否则下一次保存会把全部凭据抹掉。
        fn read_all() -> Result<Vec<(String, String)>, Error> {
            let Some(text) = Self::read_text()? else {
                return Ok(Vec::new());
            };
            if text.trim().is_empty() {
                return Ok(Vec::new());
            }
            if let Ok(rows) = serde_json::from_str::<Vec<(String, String)>>(&text) {
                return Ok(rows);
            }
            let vault: Vault = serde_json::from_str(&text).map_err(|_| Error::Other)?;
            let plain = decrypt(&vault)?;
            serde_json::from_slice(&plain).map_err(|_| Error::Other)
        }
        fn write_all(rows: &[(String, String)]) -> Result<(), Error> {
            let path = file()?;
            let body = serde_json::to_vec(rows).map_err(|_| Error::Other)?;
            let text = serde_json::to_vec(&encrypt(&body)?).map_err(|_| Error::Other)?;
            // 先写临时文件再 rename：中途断电不会留下半截 JSON。
            let temp = path.with_extension("json.tmp");
            {
                let mut options = std::fs::OpenOptions::new();
                options.write(true).create(true).truncate(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                let mut handle = options.open(&temp).map_err(|_| Error::Other)?;
                handle.write_all(&text).map_err(|_| Error::Other)?;
                handle.sync_all().map_err(|_| Error::Other)?;
            }
            std::fs::rename(&temp, &path).map_err(|_| Error::Other)
        }
        pub fn get_password(&self) -> Result<String, Error> {
            let _guard = LOCK.lock().map_err(|_| Error::Other)?;
            Self::read_all()?
                .into_iter()
                .find(|(key, _)| key == &self.key())
                .map(|(_, value)| value)
                .ok_or(Error::NoEntry)
        }
        fn key(&self) -> String {
            format!("{}\u{1f}{}", self.service, self.account)
        }
        pub fn set_password(&self, value: &str) -> Result<(), Error> {
            let _guard = LOCK.lock().map_err(|_| Error::Other)?;
            let mut rows = Self::read_all()?;
            match rows.iter_mut().find(|(key, _)| key == &self.key()) {
                Some(row) => row.1 = value.to_owned(),
                None => rows.push((self.key(), value.to_owned())),
            }
            Self::write_all(&rows)
        }
        pub fn delete_credential(&self) -> Result<(), Error> {
            let _guard = LOCK.lock().map_err(|_| Error::Other)?;
            let mut rows = Self::read_all()?;
            let before = rows.len();
            rows.retain(|(key, _)| key != &self.key());
            if rows.len() == before {
                return Err(Error::NoEntry);
            }
            Self::write_all(&rows)
        }
    }
}

pub use backend::Entry;

#[cfg(target_os = "android")]
pub use backend::install;

/// 账号 JSON 落盘：桌面用加密信封写文件，安卓写进应用私有目录的凭据表，
/// 两种实现的调用点保持一致，业务模块不用分平台写两套。
pub fn save_json<T: serde::Serialize>(path: &std::path::Path, value: &T) -> crate::error::Result<()> {
    let text = serde_json::to_string(value).map_err(|_| crate::error::AppError::new(
        "secretStore",
        "无法保存账号信息。",
        true,
    ))?;
    Entry::new("mijia-desktop-json", &path.to_string_lossy())
        .and_then(|entry| entry.set_password(&text))
        .map_err(|_| crate::error::AppError::new("secretStore", "无法保存账号信息。", true))
}

pub fn load_json<T: serde::de::DeserializeOwned>(path: &std::path::Path) -> Option<T> {
    let entry = Entry::new("mijia-desktop-json", &path.to_string_lossy()).ok()?;
    let text = entry.get_password().ok()?;
    serde_json::from_str(&text).ok()
}

pub fn remove_json(path: &std::path::Path) {
    if let Ok(entry) = Entry::new("mijia-desktop-json", &path.to_string_lossy()) {
        let _ = entry.delete_credential();
    }
}
