package io.mijiadesktop.monitor

import android.Manifest
import android.content.ContentValues
import android.content.Intent
import android.content.res.Configuration
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.media.AudioManager
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File

class MainActivity : TauriActivity() {
  private var nativeVideo: NativeVideoOverlay? = null
  private var injected = false
  private var injectedTop = 0
  private var injectedBottom = 0
  private var injectedLeft = 0
  private var injectedRight = 0
  /// 全屏时系统返回键先退全屏，不要直接退出应用；只在全屏期间启用。
  private val theaterBack = object : OnBackPressedCallback(false) {
    override fun handleOnBackPressed() {
      val web = findWebView(window.decorView) ?: return
      web.evaluateJavascript("window.__miHomeExitTheater&&window.__miHomeExitTheater()", null)
    }
  }

  private fun setTheaterBack(enabled: Boolean) {
    theaterBack.isEnabled = enabled
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    installCrashLogger()
    bootLog("KT onCreate 开始（android ${Build.VERSION.SDK_INT}）")
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    bootLog("KT super.onCreate 返回")
    current = this
    nativeVideo = NativeVideoOverlay(this).also { it.attach() }
    installInsetsBridge()
    // 后注册的回调优先级更高，全屏时先被系统返回键命中。
    onBackPressedDispatcher.addCallback(this, theaterBack)
    bootLog("KT 原生视频层就绪")
    // WebView 的 getUserMedia 只有在应用本身已拿到 RECORD_AUDIO 时才能被授予。
    // 缺少运行时权限时，WebView 的权限授予会抛异常直接把进程带崩（表现为闪退），
    // 所以在启动时先申请一次，用户点麦克风时就不再触发系统弹窗。
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
      != PackageManager.PERMISSION_GRANTED
    ) {
      ActivityCompat.requestPermissions(
        this,
        arrayOf(Manifest.permission.RECORD_AUDIO),
        MIC_PERMISSION_REQUEST,
      )
    }
  }


  /// targetSdk 35 起系统强制 edge-to-edge，WebView 会一直画到状态栏与导航栏下面，
  /// 而 WebView 里 env(safe-area-inset-*) 恒为 0。这里把系统栏真实高度换算成 dp
  /// 注入成 CSS 变量（--inset-top / --inset-bottom / --inset-left / --inset-right），
  /// 前端据此留出安全区；横屏时刘海在左右，左右两条同样要留。
  private fun installInsetsBridge() {
    val decor = window.decorView
    ViewCompat.setOnApplyWindowInsetsListener(decor) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
      )
      pushInsets(bars.top, bars.bottom, bars.left, bars.right)
      ViewCompat.onApplyWindowInsets(view, insets)
    }
    ViewCompat.requestApplyInsets(decor)
  }

  private fun pushInsets(topPx: Int, bottomPx: Int, leftPx: Int, rightPx: Int) {
    val density = resources.displayMetrics.density.coerceAtLeast(0.75f)
    val top = (topPx / density).toInt()
    val bottom = (bottomPx / density).toInt()
    val left = (leftPx / density).toInt()
    val right = (rightPx / density).toInt()
    if (injected && top == injectedTop && bottom == injectedBottom &&
      left == injectedLeft && right == injectedRight
    ) return
    injectedTop = top
    injectedBottom = bottom
    injectedLeft = left
    injectedRight = right
    injected = true
    applyInsetsScript()
  }

  private fun applyInsetsScript() {
    val web = findWebView(window.decorView) ?: return
    // Kotlin 的字符串字面量会在换行处断句，行首的 + 会被当成一元加号，
    // 所以这里先写成模板再压成一行，避免续行歧义。
    val script = """
      (function(){var d=document.documentElement;if(!d)return;
      d.style.setProperty('--inset-top','${injectedTop}px');
      d.style.setProperty('--inset-bottom','${injectedBottom}px');
      d.style.setProperty('--inset-left','${injectedLeft}px');
      d.style.setProperty('--inset-right','${injectedRight}px');
      window.__miHomeInsets={top:${injectedTop},bottom:${injectedBottom},left:${injectedLeft},right:${injectedRight}};})()
    """.trimIndent().replace("\n", "")
    web.evaluateJavascript(script, null)
  }

  /// 原生 HEVC 播放器解出视频尺寸后回传 WebView，让对应格子按真实比例贴合，
  /// 避免宽屏摄像头被放进偏高格子时原生画面上下留黑边。
  fun pushNativeVideoSize(id: String, width: Int, height: Int) {
    if (width <= 0 || height <= 0) return
    val web = findWebView(window.decorView) ?: return
    val safeId = org.json.JSONObject.quote(id)
    val script = "window.__mijiaNativeSize&&window.__mijiaNativeSize($safeId,$width,$height)"
    web.evaluateJavascript(script, null)
  }

  private fun findWebView(root: View): WebView? {
    if (root is WebView) return root
    if (root is ViewGroup) {
      for (index in 0 until root.childCount) {
        val found = findWebView(root.getChildAt(index))
        if (found != null) return found
      }
    }
    return null
  }

  override fun onResume() {
    super.onResume()
    // 页面可能晚于 insets 回调加载完成，恢复前台时补注入几次。
    // 主题不在这里注入：WebView 自己的 prefers-color-scheme 足够，页面加载期少一次脚本注入更稳。
    window.decorView.postDelayed({ applyInsetsScript() }, 300)
    window.decorView.postDelayed({ applyInsetsScript() }, 1200)
  }

  /// WebView 的 prefers-color-scheme 在部分系统 WebView 上不跟随系统夜间模式，
  /// 这里由原生把系统深浅色直接写进页面，前端据此落 data-theme。
  private fun pushTheme() {
    val night = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
      Configuration.UI_MODE_NIGHT_YES
    val web = runCatching { findWebView(window.decorView) }.getOrNull() ?: return
    val theme = if (night) "dark" else "light"
    val script = "(function(){window.__miHomeSystemDark=$night;" +
      "var d=document.documentElement;if(d)d.setAttribute('data-theme','$theme');})()"
    runOnUiThread { web.evaluateJavascript(script, null) }
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    pushTheme()
  }

  private fun bootLog(text: String) {
    runCatching {
      java.io.File(filesDir, "boot.log").appendText(
        "[" + java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.US).format(java.util.Date()) + "] " + text + "\n",
      )
    }
  }

  private fun installCrashLogger() {
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { thread, error ->
      bootLog("FATAL ${thread.name}\n" + android.util.Log.getStackTraceString(error))
      previous?.uncaughtException(thread, error)
    }
  }

  override fun onDestroy() {
    nativeVideo?.destroy()
    nativeVideo = null
    if (current === this) current = null
    super.onDestroy()
  }

  companion object {
    private var current: MainActivity? = null
    private const val MIC_PERMISSION_REQUEST = 4101

    /// 由 Rust 通过 JNI 调用，必须在主线程执行。
    @JvmStatic
    fun setLandscape(landscape: Boolean) {
      current?.let { activity ->
        activity.requestedOrientation = if (landscape) {
          ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        } else {
          ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }
        activity.setTheaterBack(landscape)
      }
    }

    /// Rust 收到的 HEVC MPEG-TS 分片，转给原生 ExoPlayer 解码。
    @JvmStatic
    fun nativeFeed(id: String, data: ByteArray, revision: Long) {
      current?.nativeVideo?.feed(id, data, revision)
    }

    /// WebView 里 video 元素的位置（CSS px），由 Rust 透传给原生层。
    /// scale/panX/panY 是双指缩放：原生层拿不到 CSS transform，只能按这几个值自己放大裁切。
    @JvmStatic
    fun nativeBounds(
      id: String,
      left: Float,
      top: Float,
      width: Float,
      height: Float,
      visible: Boolean,
      cover: Boolean,
      scale: Float,
      panX: Float,
      panY: Float,
    ) {
      current?.nativeVideo?.bounds(id, left, top, width, height, visible, cover, scale, panX, panY)
    }

    @JvmStatic
    fun nativeClose(id: String) {
      current?.nativeVideo?.close(id)
    }

    /// 对讲时进入通话音频模式，让手机麦克风走系统硬件回声消除；结束后恢复普通媒体模式。
    @JvmStatic
    fun setCallAudio(enabled: Boolean) {
      val activity = current ?: return
      val audioManager = activity.getSystemService(AudioManager::class.java) ?: return
      audioManager.mode = if (enabled) AudioManager.MODE_IN_COMMUNICATION else AudioManager.MODE_NORMAL
    }

    /// Rust 侧要一个能写、又能被系统分享面板读到的录像目录。
    /// getExternalFilesDir 不需要任何存储权限，文件管理器也能在
    /// Android/data/io.mijiadesktop.monitor/files/Movies 下找到。
    @JvmStatic
    fun mediaDir(): String {
      val activity = current ?: return ""
      val base = activity.getExternalFilesDir(android.os.Environment.DIRECTORY_MOVIES)
        ?: activity.filesDir
      val directory = File(base, "MeHome")
      directory.mkdirs()
      return directory.absolutePath
    }

    /// 把下载好的 mp4 直接写进系统相册（DCIM/MeHome），相册和微信都能立刻看到。
    /// Android 10+ 用 MediaStore 写自己的文件不需要存储权限，返回相册里的相对路径。
    @JvmStatic
    fun saveToGallery(path: String): String {
      val activity = current ?: return ""
      val file = File(path)
      if (!file.isFile) return ""
      return try {
        val resolver = activity.contentResolver
        val display = if (file.name.endsWith(".mp4", true)) file.name else "${file.name}.mp4"
        val now = System.currentTimeMillis()
        val values = ContentValues().apply {
          put(MediaStore.Video.Media.DISPLAY_NAME, display)
          put(MediaStore.Video.Media.MIME_TYPE, "video/mp4")
          put(MediaStore.Video.Media.RELATIVE_PATH, "DCIM/MeHome")
          // 把拍摄/添加时间补上：小米等 ROM 的相册按日期分栏，缺这两个字段的新视频
          // 会被排到很后面甚至不显示，用户就以为「没进相册」。
          put(MediaStore.Video.Media.DATE_ADDED, now / 1000)
          put(MediaStore.Video.Media.DATE_TAKEN, now)
          put(MediaStore.Video.Media.IS_PENDING, 1)
        }
        val collection = MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        val uri = resolver.insert(collection, values) ?: return ""
        val written = resolver.openOutputStream(uri)?.use { output ->
          file.inputStream().use { input -> input.copyTo(output) }
          true
        } ?: false
        if (!written) {
          runCatching { resolver.delete(uri, null, null) }
          return ""
        }
        val done = ContentValues().apply { put(MediaStore.Video.Media.IS_PENDING, 0) }
        resolver.update(uri, done, null, null)
        // 有些相册只认自己扫过的条目：扫的是相册里那份（DCIM/MeHome/xxx），不是应用私有目录那份。
        runCatching {
          val galleryPath = android.os.Environment
            .getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DCIM)
            .absolutePath + "/MeHome/" + display
          MediaScannerConnection.scanFile(activity, arrayOf(galleryPath, file.absolutePath), arrayOf("video/mp4", "video/mp4"), null)
        }
        "DCIM/MeHome/$display"
      } catch (error: Exception) {
        ""
      }
    }

    /// 把录好的 mp4 交给系统分享面板：存相册、发微信、传别的设备都行。
    @JvmStatic
    fun shareFile(path: String): Boolean {
      val activity = current ?: return false
      activity.runOnUiThread {
        try {
          val file = File(path)
          if (!file.exists()) {
            Toast.makeText(activity, "录像文件不存在", Toast.LENGTH_LONG).show()
            return@runOnUiThread
          }
          val uri = FileProvider.getUriForFile(
            activity,
            "${activity.packageName}.fileprovider",
            file,
          )
          val intent = Intent(Intent.ACTION_SEND).apply {
            type = "video/mp4"
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
          }
          activity.startActivity(Intent.createChooser(intent, "保存或分享录像"))
        } catch (error: Exception) {
          Toast.makeText(activity, "分享失败：${error.message}", Toast.LENGTH_LONG).show()
        }
      }
      return true
    }

    /// Rust 下载完 APK 后通过 JNI 调这里，拉起系统安装器。
    /// Android 8+ 需要“安装未知应用”权限，没有时先跳到本应用的授权页。
    @JvmStatic
    fun installApk(path: String): Boolean {
      val activity = current ?: return false
      activity.runOnUiThread {
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()
          ) {
            Toast.makeText(activity, "请允许本应用安装未知应用后重试", Toast.LENGTH_LONG).show()
            activity.startActivity(
              Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${activity.packageName}"),
              ),
            )
            return@runOnUiThread
          }
          val file = File(path)
          if (!file.exists()) {
            Toast.makeText(activity, "安装包不存在，请重新下载", Toast.LENGTH_LONG).show()
            return@runOnUiThread
          }
          val uri = FileProvider.getUriForFile(
            activity,
            "${activity.packageName}.fileprovider",
            file,
          )
          val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          activity.startActivity(intent)
        } catch (error: Exception) {
          Toast.makeText(activity, "打开安装器失败：${error.message}", Toast.LENGTH_LONG).show()
        }
      }
      return true
    }
  }
}
