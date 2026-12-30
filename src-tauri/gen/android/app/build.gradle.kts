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
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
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
    implementation("androidx.media3:media3-exoplayer:1.4.1")
    implementation("androidx.media3:media3-datasource:1.4.1")
    implementation("androidx.media3:media3-extractor:1.4.1")
    implementation("androidx.media3:media3-ui:1.4.1")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))
