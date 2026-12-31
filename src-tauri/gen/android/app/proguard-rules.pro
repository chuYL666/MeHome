# Tauri 的 Activity 基类由原生库按固定类名查找，R8 合并/改名会让启动直接闪退（1.3.61）。
-keep class app.tauri.** { *; }
-keep class io.mijiadesktop.monitor.** { *; }
-keepclassmembers class * extends android.app.Activity { *; }

# Rust 经 JNI 按字符串反射调用的方法没有任何 Kotlin 调用点，R8 会删掉或改名。
# 这里逐个 keep 类名与方法名（审查报告 L6）；新增 JNI 反射方法必须同步加到这里，
# 出包后查 mapping.txt 确认这些名字未变。
-keep class io.mijiadesktop.monitor.MainActivity {
    public static void setLandscape(boolean);
    public static void nativeFeed(java.lang.String, byte[], long);
    public static void nativeBounds(java.lang.String, float, float, float, float, boolean, boolean);
    public static void nativeClose(java.lang.String);
    public static void setCallAudio(boolean);
    public static java.lang.String mediaDir();
    public static java.lang.String saveToGallery(java.lang.String);
    public static boolean shareFile(java.lang.String);
    public static boolean installApk(java.lang.String);
}
# 凭据主密钥封装，同样只被 Rust 反射调用；被 R8 改名会导致 release 包凭据加密直接坏。
-keep class io.mijiadesktop.monitor.KeystoreVault {
    public static byte[] seal(byte[]);
    public static byte[] open(byte[]);
    public static java.lang.String securityLevel();
}
