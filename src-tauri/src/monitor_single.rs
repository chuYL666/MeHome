//! 单摄像头独立窗口：看板「监控」清单里双击某台摄像头时弹出，只显示这一台的实时画面。
//!
//! 每个窗口按 `窗口标签 + 家庭` 分叉出独立的 AppState，并换上自己的监控注册表，
//! 所以开这个窗口不会打断监控墙（九宫格）或桌面监控卡片已有的视频会话。
use crate::error::{AppError, Result};
use crate::state::AppState;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, WebviewWindow};

const PREFIX: &str = "monitor-single-";
const SIZE: (f64, f64) = (960., 540.);
const MINIMUM: (f64, f64) = (480., 270.);

/// 独立窗口前端回传的是监控目录的 generation（账号鉴权代次），
/// 而窗口上下文与 `inner.check` 校验的是当前家庭上下文的 generation，两者不是同一套编号。
/// 这里统一换算成当前家庭上下文的代次，避免 `widget_home_context` / `create_single_monitor`
/// 把合法的监控目录代次判成过期而让窗口一直停在转圈。
async fn context_generation(app: &tauri::AppHandle) -> Result<u64> {
    let root = app.state::<AppState>();
    root.context_identity()
        .await
        .map(|(_, generation)| generation)
}

/// 一台摄像头一个窗口：标签由 did 决定，重复双击只是把已有窗口提到前面。
fn label_for(did: &str) -> String {
    let sanitized: String = did
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    format!("{PREFIX}{sanitized}")
}

#[derive(Default)]
pub struct SingleWindows {
    /// 窗口标签 → 这台摄像头的 did。
    targets: Mutex<HashMap<String, String>>,
    /// `窗口标签\n家庭` → 窗口专属的 AppState。
    contexts: Mutex<HashMap<String, Arc<AppState>>>,
}

impl SingleWindows {
    pub fn target(&self, label: &str) -> Option<String> {
        self.targets
            .lock()
            .ok()
            .and_then(|map| map.get(label).cloned())
    }

    /// 窗口专属的 AppState：与主窗口共享账号、设备库存和写入锁，监控注册表各用各的。
    async fn state(
        &self,
        app: &tauri::AppHandle,
        label: &str,
        home: &str,
        generation: u64,
    ) -> Result<Arc<AppState>> {
        let key = format!("{label}\n{home}");
        let cached = self
            .contexts
            .lock()
            .ok()
            .and_then(|map| map.get(&key).cloned());
        if let Some(state) = cached {
            if state
                .context_identity()
                .await
                .map(|identity| identity == (home.to_owned(), generation))
                .unwrap_or(false)
            {
                return Ok(state);
            }
            // 家庭代数变了：旧上下文里的视频会话必须先收掉，否则新会话会跟它抢同一台摄像头。
            let _ = state.close_camera_sessions().await;
            if let Ok(mut map) = self.contexts.lock() {
                map.remove(&key);
            }
        }
        let root = app.state::<AppState>();
        let mut fork = root.widget_home_context(home, generation).await?;
        fork.replace_monitors(Arc::new(crate::monitor::Registry::default()));
        let state = Arc::new(fork);
        if let Ok(mut map) = self.contexts.lock() {
            map.insert(key, state.clone());
        }
        Ok(state)
    }

    pub async fn open(
        &self,
        app: &tauri::AppHandle,
        owner: &WebviewWindow,
        did: String,
    ) -> Result<()> {
        let did = did.trim().to_owned();
        if did.is_empty() {
            return Err(AppError::invalid("摄像头编号无效。"));
        }
        let label = label_for(&did);
        if let Ok(mut map) = self.targets.lock() {
            map.insert(label.clone(), did.clone());
        }
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            let _ = app.emit_to(&label, "monitor-single-target", did);
            return Ok(());
        }
        let (send, receive) = tokio::sync::oneshot::channel();
        let handle = app.clone();
        let built_label = label.clone();
        // 与监控墙一样共用主窗口的 WebView2 环境：同一进程、同一代理与 Cookie 边界。
        let requested = owner
            .with_webview(move |webview| {
                let built = tauri::WebviewWindowBuilder::new(
                    &handle,
                    built_label,
                    tauri::WebviewUrl::App("monitor-single.html".into()),
                )
                .with_environment(webview.environment())
                .title("MeHome监控")
                .inner_size(SIZE.0, SIZE.1)
                .min_inner_size(MINIMUM.0, MINIMUM.1)
                .resizable(true)
                .maximizable(true)
                // 窗口自己画标题栏，和主窗口、监控墙一致，不叠第二套系统按钮。
                .decorations(false)
                .center()
                // 画面是黑底：系统背景也用黑的，避免首帧前闪一下白。
                .background_color(tauri::webview::Color(0, 0, 0, 255))
                .visible(false)
                .build();
                let _ = send.send(built);
            })
            .map_err(crate::app_settings::storage);
        if let Err(error) = requested {
            return Err(error);
        }
        let window = receive
            .await
            .map_err(crate::app_settings::storage)?
            .map_err(crate::app_settings::storage)?;
        // 在这里直接显示窗口，而不是等页面加载回调：即使页面出错，请求结束时窗口也一定可见。
        let _ = window.show();
        let _ = window.set_focus();
        Ok(())
    }
}

#[tauri::command]
pub async fn open_monitor_single(
    app: tauri::AppHandle,
    window: WebviewWindow,
    windows: tauri::State<'_, SingleWindows>,
    did: String,
) -> Result<()> {
    windows.open(&app, &window, did).await
}

#[tauri::command]
pub fn monitor_single_target(
    window: WebviewWindow,
    windows: tauri::State<'_, SingleWindows>,
) -> Result<Option<String>> {
    Ok(windows.target(window.label()))
}

#[tauri::command]
pub async fn monitor_single_create(
    app: tauri::AppHandle,
    window: WebviewWindow,
    windows: tauri::State<'_, SingleWindows>,
    home_id: String,
    generation: u64,
    dids: Vec<String>,
) -> Result<String> {
    let _ = generation;
    let generation = context_generation(&app).await?;
    let state = windows
        .state(&app, window.label(), &home_id, generation)
        .await?;
    state.create_single_monitor(home_id, generation, dids).await
}

#[tauri::command]
pub async fn monitor_single_read(
    app: tauri::AppHandle,
    window: WebviewWindow,
    windows: tauri::State<'_, SingleWindows>,
    home_id: String,
    generation: u64,
    viewer_id: String,
) -> Result<Vec<crate::monitor::Row>> {
    let _ = generation;
    let generation = context_generation(&app).await?;
    let state = windows
        .state(&app, window.label(), &home_id, generation)
        .await?;
    state.read_monitor(home_id, generation, viewer_id).await
}

#[tauri::command]
pub async fn monitor_single_retry(
    app: tauri::AppHandle,
    window: WebviewWindow,
    windows: tauri::State<'_, SingleWindows>,
    home_id: String,
    generation: u64,
    viewer_id: String,
    did: String,
) -> Result<()> {
    let _ = generation;
    let generation = context_generation(&app).await?;
    let state = windows
        .state(&app, window.label(), &home_id, generation)
        .await?;
    state
        .retry_monitor(home_id, generation, viewer_id, did)
        .await
}

#[tauri::command]
pub async fn monitor_single_stop(
    app: tauri::AppHandle,
    window: WebviewWindow,
    windows: tauri::State<'_, SingleWindows>,
    home_id: String,
    generation: u64,
    viewer_id: String,
) -> Result<()> {
    let _ = generation;
    let generation = context_generation(&app).await?;
    let state = windows
        .state(&app, window.label(), &home_id, generation)
        .await?;
    state.stop_monitor(home_id, generation, viewer_id).await
}

#[tauri::command]
pub async fn monitor_single_command(
    app: tauri::AppHandle,
    window: WebviewWindow,
    windows: tauri::State<'_, SingleWindows>,
    mut target: crate::monitor::actions::Target,
    operation: crate::monitor::actions::Operation,
) -> Result<crate::camera::media_control::Reply> {
    target.generation = context_generation(&app).await?;
    let state = windows
        .state(&app, window.label(), &target.home_id, target.generation)
        .await?;
    let destination = if operation.starts_recording() {
        state.validate_monitor_media_target(&target).await?;
        Some(
            crate::desktop::camera_save_destination(crate::camera::saved_media::Kind::Recording)
                .await?,
        )
    } else {
        None
    };
    state.monitor_command(target, operation, destination).await
}

#[tauri::command]
pub async fn monitor_single_screenshot(
    app: tauri::AppHandle,
    window: WebviewWindow,
    windows: tauri::State<'_, SingleWindows>,
    mut target: crate::monitor::actions::Target,
    png: String,
) -> Result<Option<crate::camera::saved_media::SavedMedia>> {
    target.generation = context_generation(&app).await?;
    let state = windows
        .state(&app, window.label(), &target.home_id, target.generation)
        .await?;
    let path =
        crate::desktop::camera_save_destination(crate::camera::saved_media::Kind::Screenshot)
            .await?;
    state
        .monitor_screenshot(target, png, path)
        .await
        .map(Some)
}
