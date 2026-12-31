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
    /// 仅用于解开版本 2 的历史信封，以及 Keystore 不可用时的回退。
    const KEY_FILE: &str = "device.key";
    const MAX_BYTES: u64 = 4 * 1024 * 1024;

    /// 主密钥交给 Android Keystore：密钥留在安全硬件里，进程内拿不到它的字节。
    mod keystore {
        use super::Error;
        use jni::objects::{JObject, JValue};

        fn call_bytes(method: &str, input: &[u8]) -> Result<Vec<u8>, Error> {
            let context = ndk_context::android_context();
            let vm = unsafe { jni::JavaVM::from_raw(context.vm().cast()) }
                .map_err(|_| Error::Other)?;
            let mut env = vm.attach_current_thread().map_err(|_| Error::Other)?;
            let result = (|| -> Result<Vec<u8>, Error> {
                let app = unsafe { JObject::from_raw(context.context().cast()) };
                let loader = env
                    .call_method(&app, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
                    .and_then(|value| value.l())
                    .map_err(|_| Error::Other)?;
                let name = env
                    .new_string("io.mijiadesktop.monitor.KeystoreVault")
                    .map_err(|_| Error::Other)?;
                let class = env
                    .call_method(
                        &loader,
                        "loadClass",
                        "(Ljava/lang/String;)Ljava/lang/Class;",
                        &[JValue::Object(&JObject::from(name))],
                    )
                    .and_then(|value| value.l())
                    .map_err(|_| Error::Other)?;
                let class = unsafe { jni::objects::JClass::from_raw(class.as_raw()) };
                let input = env.byte_array_from_slice(input).map_err(|_| Error::Other)?;
                let output = env
                    .call_static_method(
                        &class,
                        method,
                        "([B)[B",
                        &[JValue::Object(&JObject::from(input))],
                    )
                    .and_then(|value| value.l())
                    .map_err(|_| Error::Other)?;
                env.convert_byte_array(jni::objects::JByteArray::from(output))
                    .map_err(|_| Error::Other)
            })();
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            result
        }

        pub fn seal(plain: &[u8]) -> Result<Vec<u8>, Error> {
            call_bytes("seal", plain)
        }

        pub fn open(blob: &[u8]) -> Result<Vec<u8>, Error> {
            call_bytes("open", blob)
        }

        /// 真正能加密才算可用：迁移历史信封前用它确认可以安全销毁软件密钥。
        pub fn available() -> bool {
            seal(b"mehome-keystore-probe").is_ok()
        }

        /// "strongbox" / "tee" / "software" / "unknown"
        pub fn security_level() -> String {
            let context = ndk_context::android_context();
            let Ok(vm) = (unsafe { jni::JavaVM::from_raw(context.vm().cast()) }) else {
                return "unknown".to_owned();
            };
            let Ok(mut env) = vm.attach_current_thread() else {
                return "unknown".to_owned();
            };
            let text = (|| -> Result<String, Error> {
                let app = unsafe { JObject::from_raw(context.context().cast()) };
                let loader = env
                    .call_method(&app, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
                    .and_then(|value| value.l())
                    .map_err(|_| Error::Other)?;
                let name = env
                    .new_string("io.mijiadesktop.monitor.KeystoreVault")
                    .map_err(|_| Error::Other)?;
                let class = env
                    .call_method(
                        &loader,
                        "loadClass",
                        "(Ljava/lang/String;)Ljava/lang/Class;",
                        &[JValue::Object(&JObject::from(name))],
                    )
                    .and_then(|value| value.l())
                    .map_err(|_| Error::Other)?;
                let class = unsafe { jni::objects::JClass::from_raw(class.as_raw()) };
                let value = env
                    .call_static_method(&class, "securityLevel", "()Ljava/lang/String;", &[])
                    .map_err(|_| Error::Other)?;
                let object = value.l().map_err(|_| Error::Other)?;
                env.get_string(&jni::objects::JString::from(object))
                    .map(|value| value.into())
                    .map_err(|_| Error::Other)
            })();
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            text.unwrap_or_else(|_| "unknown".to_owned())
        }
    }

    #[derive(serde::Serialize, serde::Deserialize)]
    struct Vault {
        version: u32,
        /// 版本 3 起 IV 由 Keystore 的 Cipher 给出并内嵌在 data 里，这个字段留空。
        #[serde(default)]
        nonce: String,
        data: String,
        /// 版本 3 记 "keystore-aes-gcm"；版本 2 的文件没有这个字段。
        #[serde(default)]
        alg: Option<String>,
    }

    /// 由移动端入口在 Tauri 初始化后调用，之后所有读写都落在应用私有目录。
    /// 覆盖安装/升级时绝不清空 credentials.json：只要用户没有卸载、没有清除
    /// 应用数据，并且签名不变，升级后就应继续使用原来的登录态。
    pub fn install(dir: PathBuf) {
        let _ = std::fs::create_dir_all(&dir);
        let _ = DIR.set(dir);
        crate::monitor_log::write(
            "secret",
            format!("凭据主密钥层级：{}", keystore::security_level()),
        );
    }

    fn file() -> Result<PathBuf, Error> {
        let dir = DIR.get().ok_or(Error::Other)?;
        std::fs::create_dir_all(dir).map_err(|_| Error::Other)?;
        Ok(dir.join("credentials.json"))
    }

    /// 软件主密钥：随机 32 字节、权限 0600。
    /// 版本 3 起凭据走 Android Keystore，这把密钥只用来解开版本 2 的历史信封，
    /// 以及 Keystore 不可用（被改机、密钥被清）时兜底，避免用户直接登不上。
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

    /// 软件主密钥已经没用了：先覆写再删，别把它当成可恢复的残留留在私有目录里。
    fn shred_key() {
        let Some(dir) = DIR.get() else { return };
        let path = dir.join(KEY_FILE);
        if let Ok(meta) = std::fs::metadata(&path) {
            use rand::RngCore;
            let mut junk = vec![0u8; meta.len().clamp(32, 4096) as usize];
            rand::thread_rng().fill_bytes(&mut junk);
            let _ = std::fs::write(&path, &junk);
        }
        let _ = std::fs::remove_file(&path);
    }

    fn encrypt(plain: &[u8]) -> Result<Vault, Error> {
        let engine = base64::engine::general_purpose::STANDARD;
        if let Ok(blob) = keystore::seal(plain) {
            return Ok(Vault {
                version: 3,
                nonce: String::new(),
                data: engine.encode(blob),
                alg: Some("keystore-aes-gcm".to_owned()),
            });
        }
        crate::monitor_log::write("secret", "Keystore 不可用，本机凭据退回软件主密钥");
        software_encrypt(plain)
    }

    fn software_encrypt(plain: &[u8]) -> Result<Vault, Error> {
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
            alg: Some("software-aes-gcm".to_owned()),
        })
    }

    fn decrypt(vault: &Vault) -> Result<Vec<u8>, Error> {
        let engine = base64::engine::general_purpose::STANDARD;
        if vault.version >= 3 {
            let blob = engine.decode(vault.data.as_bytes()).map_err(|_| Error::Other)?;
            return keystore::open(&blob).map_err(|_| Error::Other);
        }
        software_decrypt(vault)
    }

    /// 版本 2 的信封：用 device.key 解密。只在新版首次迁移时走这条路。
    fn software_decrypt(vault: &Vault) -> Result<Vec<u8>, Error> {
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
                // 1.3.56 及更早的明文数组：读到就地迁移成密文。
                let _ = Self::write_all(&rows);
                return Ok(rows);
            }
            let vault: Vault = serde_json::from_str(&text).map_err(|_| Error::Other)?;
            let plain = decrypt(&vault)?;
            let rows: Vec<(String, String)> =
                serde_json::from_slice(&plain).map_err(|_| Error::Other)?;
            if vault.version < 3 && keystore::available() {
                // 历史信封换成 Keystore 信封，成功后销毁软件主密钥。
                if Self::write_all(&rows).is_ok() {
                    shred_key();
                    crate::monitor_log::write("secret", "本机凭据已迁移到 Android Keystore 信封");
                }
            }
            Ok(rows)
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
