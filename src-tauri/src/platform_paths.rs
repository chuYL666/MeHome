//! Platform directories only; never derive private paths from frontend input.
use crate::error::{AppError, Result};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// 安卓上 dirs 拿不到本机设置目录与视频目录，改由原生层（Kotlin）在启动时注入。
static LOCAL_DATA: OnceLock<PathBuf> = OnceLock::new();
static MEDIA_ROOT: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn set_local_data_dir(directory: PathBuf) {
    let _ = LOCAL_DATA.set(directory);
}

/// 应用外部文件目录（Android/data/<包名>/files/Movies），截图与录制都放这里，
/// 既能被系统分享面板读到，也不需要存储权限。
pub(crate) fn set_media_root(directory: PathBuf) {
    let _ = MEDIA_ROOT.set(directory);
}

pub(crate) fn local_data_dir() -> Option<PathBuf> {
    if let Some(directory) = LOCAL_DATA.get() {
        return Some(directory.clone());
    }
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        dirs::data_local_dir()
    }
}

pub(crate) fn media_dir() -> Result<PathBuf> {
    #[cfg(target_os = "android")]
    {
        if let Some(directory) = MEDIA_ROOT.get() {
            return Ok(directory.clone());
        }
        return Err(AppError::new("mediaStorage", "无法取得手机录像保存目录。", true));
    }
    #[cfg(not(target_os = "android"))]
    {
        dirs::video_dir()
            .or_else(|| dirs::home_dir().map(|home| home.join("Videos")))
            .map(|directory| directory.join("米家Desktop"))
            .ok_or_else(|| AppError::new("mediaStorage", "无法取得本机视频目录。", true))
    }
}

pub(crate) fn open_directory(directory: &Path) -> Result<()> {
    if !directory.is_absolute() || !directory.is_dir() {
        return Err(AppError::new("mediaStorage", "无法打开保存目录。", true));
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        // 安卓等移动平台没有"用文件管理器打开文件夹"这个概念。
        let _ = directory;
        return Err(AppError::new("mediaStorage", "当前平台不支持打开保存目录。", true));
    }
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    {
        #[cfg(windows)]
        let mut command = {
            use std::os::windows::process::CommandExt;
            let mut command = std::process::Command::new("explorer.exe");
            command.creation_flags(0x08000000);
            command
        };
        #[cfg(target_os = "macos")]
        let mut command = std::process::Command::new("open");
        #[cfg(target_os = "linux")]
        let mut command = std::process::Command::new("xdg-open");
        command
            .arg(directory)
            .spawn()
            .map(|_| ())
            .map_err(|_| AppError::new("mediaStorage", "无法打开保存目录。", true))
    }
}

#[cfg(feature = "desktop")]
pub(crate) fn open_browser(url: &str) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use windows_sys::{w, Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL}};
        let target: Vec<u16> = url.encode_utf16().chain(std::iter::once(0)).collect();
        let result = unsafe {
            ShellExecuteW(std::ptr::null_mut(), w!("open"), target.as_ptr(), std::ptr::null(),
                std::ptr::null(), SW_SHOWNORMAL)
        };
        if result as isize <= 32 { return Err(std::io::Error::other("browser launch failed")); }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let program = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        std::process::Command::new(program).arg(url).spawn().map(|_| ())
    }
}
