import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// 签名口令绝不写进源码：优先读环境变量，其次读不入库的 keystore.properties，两者都没有就直接失败，
// 免得弱口令兜底被拿去签出同签名的冒充包（审查报告 S1）。
val signingProps = Properties().also { props ->
    // 文件放在工程根（gen/android/keystore.properties），app 模块目录下也认一份。
    val candidates = listOf(file("keystore.properties"), rootProject.file("keystore.properties"))
    candidates.firstOrNull { it.isFile }?.inputStream()?.use { stream -> props.load(stream) }
}

fun signingValue(key: String, env: String): String =
    System.getenv(env)?.takeIf { it.isNotBlank() }
        ?: signingProps.getProperty(key)?.takeIf { it.isNotBlank() }
        ?: throw GradleException("缺少签名配置 $key：请设置环境变量 $env，或在 src-tauri/gen/android/keystore.properties 提供（该文件不入库）")

// 传递依赖锁定（审查报告 M19）：锁文件入库，解析结果漂移即构建失败。
dependencyLocking {
    lockAllConfigurations()
}

android {
    compileSdk = 37
    namespace = "io.mijiadesktop.monitor"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "io.mijiadesktop.monitor"
        minSdk = 30
        targetSdk = 37
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        create("mijia") {
            storeFile = file(signingValue("storeFile", "MIJIA_KEYSTORE"))
            storePassword = signingValue("storePassword", "MIJIA_STORE_PASS")
            keyAlias = signingValue("keyAlias", "MIJIA_KEY_ALIAS")
            keyPassword = signingValue("keyPassword", "MIJIA_KEY_PASS")
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            signingConfig = signingConfigs.getByName("mijia")
            // 1.3.61 打开 AGP 的 R8 优化后，app.tauri.TauriActivity 被合并/改名，
            // 原生库经 JNI 按固定类名查找它，启动就闪退。发布包先关掉优化，
            // 需要开时先把 app.tauri.** 的 keep 规则补齐并实机验证。
            isMinifyEnabled = false
            // 显式清单，不再 fileTree 全量收集，避免误纳无关 .pro（审查报告 L6）。
            proguardFiles("proguard-rules.pro")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_17
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    // Android 11 自带 WebView 92 不支持 HEVC/H.265 的 MSE；HEVC 流改由
    // 原生 ExoPlayer + MediaCodec 渲染，WebView 只负责九宫格和控件。
    // Media3 直接解析不可信媒体流，必须跟上游安全修复（审查报告 M18）：
    // 四件套统一版本变量，防再次漂移。升级后需真机回归 HEVC MPEG-TS 首帧与多宫格。
    val media3Version = "1.11.2"
    implementation("androidx.media3:media3-exoplayer:$media3Version")
    implementation("androidx.media3:media3-datasource:$media3Version")
    implementation("androidx.media3:media3-extractor:$media3Version")
    implementation("androidx.media3:media3-ui:$media3Version")
    // 无 src/test、src/androidTest，原 junit/espresso 为死重，已删除（M18）。
}

apply(from = file("tauri.build.gradle.kts"))
