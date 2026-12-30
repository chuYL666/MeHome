#!/usr/bin/env bash
# Cloud-host build environment for the mijia monitor project.
# 所有路径都可以用同名环境变量覆盖：换机器/换人时只需要改这里或直接 export，
# 不再把某一台云主机的绝对路径写死在构建流程里（审查报告 S15）。
export JAVA_HOME="${JAVA_HOME:-/home/user/jdk17/current}"
export ANDROID_HOME="${ANDROID_HOME:-/home/user/android-sdk}"
export ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-${ANDROID_HOME}/ndk/27.2.12479018}"
export CARGO_HOME="${CARGO_HOME:-/home/user/.cargo}"
export RUSTUP_HOME="${RUSTUP_HOME:-/home/user/.rustup}"
export GRADLE_HOME="${GRADLE_HOME:-/home/user/gradle/gradle-9.6.1}"
export MIJIA_KEYSTORE="${MIJIA_KEYSTORE:-$HOME/work/mijia/keystore/mijia.jks}"
export PATH="$CARGO_HOME/bin:$GRADLE_HOME/bin:$ANDROID_HOME/platform-tools:$JAVA_HOME/bin:$PATH"
