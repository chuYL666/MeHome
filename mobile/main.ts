// 安卓九宫格监控：登录 → 选家庭 → 九路实时预览。
// 数据流：前端定时拉取 Rust 会话里的 MPEG-TS 分片，喂给 mpegts.js 走 MSE 播放。
// @ts-nocheck
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import mpegts from 'mpegts.js';
import { encodePcma } from '../src/camera-pcma';
import { CameraMicrophoneFrames } from '../src/camera-microphone-frames';
import { MicrophoneConditioning } from '../src/microphone-conditioning';
import { isAir, isLight, isPlug, isCurtain, overviewCounts } from '../src/device-categories';
import { deviceChoiceLabel, devicePropertyLabel, deviceServiceLabel, deviceUnit } from '../src/device-labels';
import { monitorPresets, monitorPresetGrid } from '../src/monitor-layout';
import { haierHeaters, renderHeaterCard } from '../src/haier-heater';
import { accountLabel, formatKwh, formatMoney, gridSummary, pickAccount, providerName } from '../src/grid';

declare const __APP_VERSION__: string;
declare const __APP_VERSION_TAG__: string;

// 模块跑起来就把启动兜底收起来（保留节点，界面异常时还能再显示）。
window.__miHomeBooted = true;
document.getElementById('boot-guard')?.style.setProperty('display', 'none');

const POLL_INTERVAL = 120;
/// 后端解码进程池一屏上限 25 路（camera_decode::MAX_WORKERS / MAX_PAGE_CAMERAS），
/// 档位可以选到 36 格排布，但实际接入的设备不超过 25 路。
const MAX_PAGE = 25;
const APP_VERSION = __APP_VERSION__;
// 前端版本标记：verify-apk 会按它核对 APK 里的前端版本，别删这次赋值。
document.documentElement.dataset.appVersion = __APP_VERSION_TAG__;
// HEVC 走哪条路由 WebView 自己的 MSE 能力决定，不能写死：
// 新版 WebView（如 157）自带 HEVC 硬解，用它自己的 MSE 就能出图（0.4.4 走的就是这条路）；
// Android 11 的 WebView 92 不支持 HEVC MSE，才切到原生 ExoPlayer 层。
// 之前写死走原生，在新版 WebView 上格子会进 live 但原生层没起来，结果全黑。
const nativeHevc = !(() => {
  try {
    return typeof MediaSource !== 'undefined'
      && MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"');
  } catch {
    return false;
  }
})();

mpegts.LoggingControl.applyConfig({
  enableAll: false,
  enableDebug: false,
  enableInfo: false,
  enableWarn: false,
  enableError: false,
});

const el = (id) => document.getElementById(id);

/* ---------- 深浅色：跟随手机系统（原生会注入 __miHomeSystemDark 兜底） ---------- */
const themeRedrawHooks = new Set();
function systemPrefersDark() {
  if (typeof window.__miHomeSystemDark === 'boolean') return window.__miHomeSystemDark;
  try {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  } catch {
    return false;
  }
}
function applyTheme() {
  const dark = systemPrefersDark();
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  window.__miHomeTheme = dark ? 'dark' : 'light';
  for (const hook of [...themeRedrawHooks]) {
    try { hook(); } catch { /* 单个重绘失败不影响主题切换 */ }
  }
}
applyTheme();
try {
  const query = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
  if (query && query.addEventListener) query.addEventListener('change', () => applyTheme());
} catch { /* 不支持媒体查询监听时靠原生注入触发 */ }
const screens = {
  boot: el('boot'),
  login: el('login'),
  wall: el('wall'),
  dash: el('dash'),
  third: el('third'),
  empty: el('empty'),
};
let thirdScreenVisible = false;

function show(name) {
  if (!screens[name]) {
    // 目标屏不存在时不要把所有屏都隐藏掉（那会留下一片纯背景色的“黑屏”）。
    const reason = `未知界面 ${name}，已回到监控墙`;
    window.__miHomeGuard?.(reason);
    console.warn(reason);
    name = screens.wall ? 'wall' : 'login';
  }
  for (const key of Object.keys(screens)) {
    const node = screens[key];
    if (!node) continue;
    node.classList.toggle('hidden', key !== name);
  }
  // 登录页/空态不显示主导航，只有进入监控、看板或第三方后才出现。
  const tabs = el('tabs');
  const tabbed = name === 'wall' || name === 'dash' || name === 'third';
  if (tabs) tabs.classList.toggle('hidden', !tabbed);
  for (const key of ['wall', 'dash', 'third']) {
    const tab = el(`tab-${key}`);
    if (tab) tab.classList.toggle('is-active', name === key);
  }
  thirdScreenVisible = name === 'third';
}

// 看门狗：脚本跑起来了但一个界面都没露出来（全被隐藏或高度为 0）时，别留一片黑屏，
// 强制回到监控墙并把原因写在屏幕顶部。
window.setTimeout(() => {
  const shown = [...document.querySelectorAll('.screen')].filter(
    (node) => !node.classList.contains('hidden') && node.getBoundingClientRect().height > 40,
  );
  if (shown.length) return;
  window.__miHomeGuard?.('界面没有显示出来，已强制回到监控墙');
  show(screens.wall ? 'wall' : 'login');
}, 8000);

// 监控墙分屏档位：4 / 9 / 16 / 25 / 36，排布与桌面端一致。
const PRESET_KEY = 'mijia.wall-preset.mobile';
function readPreset() {
  const value = Number(localStorage.getItem(PRESET_KEY));
  return monitorPresets.includes(value) ? value : 9;
}
let wallPreset = readPreset();
function setWallPreset(preset) {
  wallPreset = preset;
  try { localStorage.setItem(PRESET_KEY, String(preset)); } catch { /* 存储不可用时仅当次生效 */ }
}

// 安卓强制 edge-to-edge，WebView 里 env(safe-area-inset-*) 恒为 0，
// 由 MainActivity 把系统栏高度注入成 window.__miHomeInsets。页面可能比原生
// 回调更晚就绪，所以这里轮询一段时间，拿到就落到 CSS 变量上。
function applyInsets() {
  const insets = window.__miHomeInsets;
  if (!insets || typeof insets.top !== 'number') return false;
  const root = document.documentElement;
  // 原生注入的像素值理论上就是状态栏高度；这里夹一下，宁可少留白也不要因为异常值把整屏内容推出视口。
  const clamp = (value) => Math.max(0, Math.min(200, Number(value) || 0));
  root.style.setProperty('--inset-top', `${clamp(insets.top)}px`);
  root.style.setProperty('--inset-bottom', `${clamp(insets.bottom)}px`);
  return true;
}

function watchInsets() {
  if (applyInsets()) return;
  let tries = 0;
  const timer = setInterval(() => {
    tries += 1;
    if (applyInsets() || tries >= 12) clearInterval(timer);
  }, 400);
}

watchInsets();

// 当前家庭 id：监控页与看板页共用一份，切页不丢选择。
let currentHomeId = '';

// 只用于把底层失败原因暴露出来，正常路径不打扰。
function flash(text) {
  const node = el('notice');
  if (!node) return;
  node.textContent = text;
  node.classList.remove('hidden');
  window.setTimeout(() => {
    if (node.textContent === text) node.classList.add('hidden');
  }, 4000);
}

function base64ToBuffer(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

// 小米摄像头实时音频有 A-law / μ-law / PCM16 三种，按事件里的 codec 分别解码。
const ALAW = (() => {
  const table = new Float32Array(256);
  for (let i = 0; i < 256; i += 1) {
    const value = i ^ 0x55;
    let sample = (value & 0x0f) << 4;
    const segment = (value & 0x70) >> 4;
    if (segment === 0) sample += 8;
    else if (segment === 1) sample += 0x108;
    else {
      sample += 0x108;
      sample <<= segment - 1;
    }
    table[i] = (value & 0x80 ? sample : -sample) / 32768;
  }
  return table;
})();

const ULAW = (() => {
  const table = new Float32Array(256);
  for (let i = 0; i < 256; i += 1) {
    const value = ~i & 0xff;
    let sample = ((value & 0x0f) << 3) + 0x84;
    sample <<= (value & 0x70) >> 4;
    const linear = value & 0x80 ? 0x84 - sample : sample - 0x84;
    table[i] = linear / 32768;
  }
  return table;
})();

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

// 后端给的是 pcm / pcmu / pcma / opus，固件差异偶尔会带大小写或别名。
function normalizeCodec(codec) {
  const name = String(codec || '').toLowerCase();
  if (name === 'pcma' || name === 'alaw' || name === 'g711a' || name === 'g711_alaw') return 'pcma';
  if (name === 'pcmu' || name === 'ulaw' || name === 'g711u' || name === 'g711_ulaw') return 'pcmu';
  if (name === 'pcm' || name === 'pcm16' || name === 'pcm_s16le' || name === 's16le') return 'pcm';
  if (name === 'opus') return 'opus';
  return name;
}

function decodeAudio(codec, bytes) {
  if (codec === 'pcmu') {
    const pcm = new Float32Array(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) pcm[i] = ULAW[bytes[i]];
    return pcm;
  }
  if (codec === 'pcma') {
    const pcm = new Float32Array(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) pcm[i] = ALAW[bytes[i]];
    return pcm;
  }
  if (codec === 'pcm') {
    const count = Math.floor(bytes.length / 2);
    if (!count) return undefined;
    const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
    const pcm = new Float32Array(count);
    for (let i = 0; i < count; i += 1) pcm[i] = view.getInt16(i * 2, true) / 32768;
    return pcm;
  }
  return undefined;
}

// 当前处于全屏的格子；系统全屏被外部关掉（返回手势、系统 UI）时用它同步退出。
let theaterExitHook;

document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement) return;
  // 系统全屏被外部关掉时，别把全屏布局留在屏幕上。
  theaterExitHook?.();
});

// 回放片段封面：只有用户在回放页真的播过某一段，才会从 <video> 上抓一帧存下来。
// 存 localStorage 是为了下次打开回放页还能看到上次的封面；上限 240 张，超了丢最旧的。
const THUMB_STORE_KEY = 'mijia.mobile.clip-thumbs.v1';
const thumbStore = new Map();
try {
  const saved = JSON.parse(localStorage.getItem(THUMB_STORE_KEY) || '{}');
  for (const [key, value] of Object.entries(saved)) {
    if (typeof value === 'string' && value.startsWith('data:image/')) thumbStore.set(key, value);
  }
} catch {
  /* 存的是坏数据就当没有 */
}
function thumbKey(did, lens, start) {
  return `${did}|${lens}|${start}`;
}
function rememberThumb(key, url) {
  thumbStore.set(key, url);
  while (thumbStore.size > 240) thumbStore.delete(thumbStore.keys().next().value);
  try {
    localStorage.setItem(THUMB_STORE_KEY, JSON.stringify(Object.fromEntries(thumbStore)));
  } catch {
    // 空间不够就退一半再存一次，实在不行这次就不落盘，内存里照样能看。
    const keys = [...thumbStore.keys()];
    for (const old of keys.slice(0, Math.floor(keys.length / 2))) thumbStore.delete(old);
    try {
      localStorage.setItem(THUMB_STORE_KEY, JSON.stringify(Object.fromEntries(thumbStore)));
    } catch {
      /* 忽略 */
    }
  }
}
function pad2(value) {
  return String(value).padStart(2, '0');
}
/// 有些固件把「是不是移动侦测」这一位一直写成 1，整天几百段全变移动，
/// 于是判断一下：一天里超过 85% 都标了移动，就当这台机器没给可靠的事件标记。
function eventReliable(rows) {
  if (!rows.length) return false;
  const events = rows.filter((clip) => clip.event).length;
  if (!events) return false;
  return rows.length < 30 || events / rows.length < 0.85;
}
/// 片段的起止区间，例如 14:32-14:33。
function clipRange(clip) {
  const from = new Date(clip.start * 1000);
  const to = new Date((clip.start + Math.max(1, clip.duration || 60)) * 1000);
  return `${pad2(from.getHours())}:${pad2(from.getMinutes())}-${pad2(to.getHours())}:${pad2(to.getMinutes())}`;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Tile {
  constructor(device, lens) {    this.device = device;
    this.lens = lens || 0;
    this.nativeId = `${device.did}:${this.lens}`;
    this.queue = [];
    this.push = undefined;
    this.live = false;
    this.destroyed = false;
    this.audioMuted = false;
    this.echoMuted = false;
    this.audioCtx = null;
    this.audioGain = null;
    this.audioNext = 0;
    this.audioCodec = undefined;
    this.audioRate = 0;
    this.audioPackets = 0;
    this.audioLevel = 0;
    this.opusDecoder = null;
    this.opusTs = 0;
    this.opusBroken = false;
    this.qualities = [];
    this.currentQualityId = undefined;
    this.talking = false;
    this.ptzSupported = false;
    this.playbackSupported = false;
    this.listenSupported = true;
    this.talkSupported = true;
    this.talkFormat = undefined;
    this.playbackMode = false;
    // 放大页的方向盘默认收起，点圆形「云台」图标才展开，画面不被按键占着。
    this.ptzOpen = false;
    // 回放页当前选中的日期（YYYY-MM-DD）与是否只看已缓存的封面。
    this.clipDay = '';
    this.clipDays = [];
    // 片段列表的滚动容器，退出回放时用它记住停在哪一行。
    this.pbScroll = undefined;
    this.clipList = [];
    this.clipThumbBusy = false;
    // 回放倍速：米家只认 1× / 4×，切换靠单独一条倍速指令，不重建回放会话。
    this.playbackSpeed = 1;
    // 实时画面录制：后端把直播码流直接 remux 成 mp4，停下就写系统相册。
    this.liveRecording = false;
    this.liveRecordStartedAt = 0;
    this.liveRecordTimer = undefined;
    // 起停录制是异步的：连点两下会同时发两次开始/停止，后端的录制槽位只认一个，
    // 就会出现「点两次以为在录、其实一次都没录」或者录到半截。这里用一把锁串起来。
    this.liveRecordBusy = false;
    // 回放：当前正在播的那一段，以及「下载」流程的状态。
    this.activeClip = undefined;
    this.downloading = false;
    this.downloadProgress = 0;
    this.downloadSaved = '';
    // 后端在录制中途报的错（码流断了、编码参数变了），下载循环据此提前收尾保存。
    this.downloadIssue = '';
    this.downloadStartedAt = 0;
    // 每次下载一个令牌：用户在「等首帧」期间点停止，旧流程的 await 回来必须立刻作废，
    // 不能停完又自己起录（审查报告 S7）。
    this.downloadToken = 0;
    this.downloadNode = undefined;
    // 监控墙的 poll 把后端错误交到这里：下载中一旦出问题就立刻停止并保存已录到的部分。
    (window as any).__pbStreamIssue = (text: string) => {
      if (!this.downloading || !text) return;
      if (this.downloadIssue) return;
      this.downloadIssue = text;
      this.pbNote(`后端告警：${text}`);
    };
    // 批量生成封面时临时放开播放器重建预算，否则连切 5 段就会被判成「画面反复中断」。
    this.thumbBurst = false;
    this.thumbBusy = false;
    // 自动生成预览：谁在驱动起播、以及去抖定时器。
    this.thumbDriving = false;
    // 用户中途自己点了片段：自动预览要立刻让位，收尾时也不能把用户踢回直播。
    this.thumbInterrupted = false;
    // 用户主动挑了片段之后的一段时间内不再自动补预览，避免又抢同一路码流。
    this.thumbSuppressUntil = 0;
    this.autoThumbTimer = 0;
    this.gridEntries = [];
    this.toolsNode = undefined;
    this.toolInfoNode = undefined;
    this.previewNode = undefined;
    this.recordHook = undefined;
    this.shareHook = undefined;
    this.galleryHook = undefined;
    this.gallerySaved = '';
    this.galleryError = '';
    this.fullNode = undefined;
    // 回放/下载的纯文本诊断日志，出问题时可以一键复制发出来，不用连电脑抓 logcat。
    this.pbLog = [];
    this.toolError = '';
    this.playbackRebuildTimer = 0;
    this.waitingKeyframe = true;
    // 等关键帧的起点与起播时的帧号：关键帧标记缺失或一路码流压根没来，都要有出口。
    this.waitingKeyframeSince = 0;
    this.playbackFrameBase = 0;
    // 一路摄像头反复断流时，限制播放器重建次数；超过预算就停在黑屏 + 重试，
    // 避免无休止创建 MSE 解码器把 WebView 拖崩。
    this.rebuildTimes = [];
    this.feedSuspended = false;
    this.manualRetryHook = undefined;
    this.retrying = false;
    this.pendingRebuild = false;
    this.pendingSince = 0;
    // Android 11 自带 WebView 92 对“还没挂到 DOM 就创建 MSE”很敏感：
    // 播放器在锅里的 video 节点上 load() 后可能永远不进入 playing，界面状态
    // 却是 live，用户看到的就是全黑。播放器统一延迟到格子挂进页面后再创建。
    this.player = undefined;
    this.codecName = '';
    this.frameCount = 0;
    this.mediaError = '';
    this.playError = '';
    this.playPending = false;
    this.suspendedByError = false;
    this.nativeVisible = false;
    // 完整模式按摄像头真实宽高比给格子定尺寸：画面等宽等比铺满格子，
    // 不再把宽屏视频塞进偏高的均分格里，上下就不会出现黑边，也不用裁掉画面。
    this.aspect = 16 / 9;
    this.onAspectChange = undefined;
    // 全屏默认「完整」：整幅画面等比显示、不裁切；需要时可以切到「铺满」。
    // 全屏下的顶栏和底部控制区都排在视频矩形之外，因为原生 HEVC 层是
    // 盖在 WebView 之上的 TextureView，压在上面的 HTML 按钮会被它吞掉。
    this.theaterFill = 'contain';
    this.theaterHidden = false;
    // 放大页 / 全屏的画面缩放（双指捏合、拖动平移、顶栏倍数键循环）。
    this.zoom = 1;
    this.zoomX = 0;
    this.zoomY = 0;
    this.pinchStart = 0;
    this.pinchBase = 1;
    this.dragStartX = 0;
    this.dragStartY = 0;
    this.dragBaseX = 0;
    this.dragBaseY = 0;
    this.gestureMoved = false;

    const root = document.createElement('div');
    root.className = 'tile';
    const bar = document.createElement('div');
    bar.className = 'bar';
    const label = document.createElement('div');
    label.className = 'label';
    const name = device.name || device.did;
    label.textContent = this.lens ? `${name} · 副摄` : name;
    const state = document.createElement('div');
    state.className = 'state';
    const stateText = document.createElement('span');
    stateText.className = 'state-text';
    stateText.textContent = '等待连接';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'retry hidden';
    retry.textContent = '重试';
    retry.addEventListener('click', (event) => {
      event.stopPropagation();
      this.requestRetry();
    });
    state.append(stateText, retry);
    const video = this.makeVideoElement();
    const sound = document.createElement('button');
    sound.className = 'tool sound';
    sound.type = 'button';
    sound.setAttribute('aria-label', '打开声音');
    sound.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.2L12 5.8v12.4L7.2 14.5H4z"/><path d="M15.6 9.2a4 4 0 0 1 0 5.6"/></svg>';
    sound.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.toggleAudio();
    });
    const vu = document.createElement('span');
    vu.className = 'vu hidden';
    const vuTrack = document.createElement('span');
    vuTrack.className = 'track';
    const vuBar = document.createElement('i');
    vuTrack.append(vuBar);
    const vuText = document.createElement('b');
    vu.append(vuTrack, vuText);
    const hd = document.createElement('button');
    hd.className = 'tool hd';
    hd.type = 'button';
    hd.textContent = 'HD';
    hd.addEventListener('click', (event) => {
      event.stopPropagation();
      this.cycleQuality();
    });
    const mic = document.createElement('button');
    mic.className = 'tool mic';
    mic.type = 'button';
    mic.setAttribute('aria-label', '对讲');
    mic.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M6 11.5a6 6 0 0 0 12 0M12 17.5V21"/></svg>';
    mic.addEventListener('click', (event) => {
      event.stopPropagation();
      this.toggleTalk();
    });
    // 顶部栏：墙模式只留名称；全屏时左侧常驻「退出」，右侧是「完整/铺满」切换。
    const exit = document.createElement('button');
    exit.type = 'button';
    exit.className = 'theater-exit';
    exit.setAttribute('aria-label', '退出全屏');
    exit.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 4.5L7.5 12 15 19.5"/></svg>';
    exit.addEventListener('click', (event) => {
      event.stopPropagation();
      if (root.classList.contains('theater')) {
        void this.exitTheater();
        return;
      }
      // 放大页这个箭头就是唯一出口：回放中点它先退出回放再收回监控墙。
      this.collapseTile();
    });
    const fillToggle = document.createElement('button');
    fillToggle.type = 'button';
    fillToggle.className = 'theater-fill';
    fillToggle.textContent = '完整';
    fillToggle.addEventListener('click', (event) => {
      event.stopPropagation();
      this.toggleTheaterFill();
    });
    // 顶栏不再放倍数键：画面缩放交给双指捏合 / 单指拖动，档位按钮会和手势打架。
    bar.append(exit, label, fillToggle);
    this.exitNode = exit;
    this.fillNode = fillToggle;
    this.vuNode = vu;
    this.vuText = vuText;
    this.vuBar = vuBar;
    const pad = document.createElement('div');
    pad.className = 'pad hidden';
    const moves = [
      ['up', '↑', 'up'],
      ['left', '←', 'left'],
      ['right', '→', 'right'],
      ['down', '↓', 'down'],
    ];
    for (const [name, glyph] of moves) {
      const key = document.createElement('button');
      key.className = `key ${name}`;
      key.type = 'button';
      key.textContent = glyph;
      key.addEventListener('click', (event) => {
        event.stopPropagation();
        if (this.ptzHook) this.ptzHook(name);
      });
      pad.append(key);
    }
    // 方向盘中心留个装饰圆点，像官方的圆盘，不至于中间空一块。
    const hub = document.createElement('span');
    hub.className = 'pad-hub';
    pad.append(hub);
    this.padNode = pad;
    const acts = document.createElement('div');
    acts.className = 'acts hidden';
    const full = document.createElement('button');
    full.type = 'button';
    full.className = 'tool full';
    full.setAttribute('aria-label', '全屏');
    full.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5V4h5.5M20 9.5V4h-5.5M4 14.5V20h5.5M20 14.5V20h-5.5"/></svg>';
    full.addEventListener('click', (event) => {
      event.stopPropagation();
      void this.toggleFullscreen();
    });
    // 云台在图标行里只负责开合方向盘，方向键仍然放在画面下方单独一排，
    // 避免手指按方向时误触到别的按钮。
    const ptz = document.createElement('button');
    ptz.type = 'button';
    ptz.className = 'tool ptz';
    ptz.setAttribute('aria-label', '云台');
    ptz.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="6.4" r="3.1"/><path d="M12 9.5v5.2M8.4 21l3.6-4.6 3.6 4.6z"/></svg>';
    ptz.addEventListener('click', (event) => {
      event.stopPropagation();
      this.ptzOpen = !this.ptzOpen;
      this.paintPad();
    });
    // 实时画面录制：和回放下载走同一套后端 remux，停止时直接写系统相册，
    // 用户在相册/微信里就能看到，不用再找文件或分享。
    const liveRec = document.createElement('button');
    liveRec.type = 'button';
    liveRec.className = 'tool live-rec';
    liveRec.setAttribute('aria-label', '录制实时画面');
    liveRec.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><circle class="dot" cx="12" cy="12" r="3.6"/></svg>';
    const liveRecTime = document.createElement('b');
    liveRecTime.className = 'rec-time';
    liveRecTime.textContent = '0:00';
    liveRec.append(liveRecTime);
    liveRec.addEventListener('click', (event) => {
      event.stopPropagation();
      event.preventDefault();
      void this.toggleLiveRecord();
    });
    // 放大页照官方米家 App：画面下方是一排圆形图标（声音 / 对讲 / 云台 / 录制 / 清晰度 / 全屏），
    // 再往下是白卡片式的功能列表（回放 / 画面设置）。
    const toolRow = document.createElement('div');
    toolRow.className = 'tool-row';
    toolRow.append(sound, mic, ptz, liveRec, hd, full);
    acts.append(toolRow);
    const cards = document.createElement('div');
    cards.className = 'page-cards hidden';
    const rec = document.createElement('button');
    rec.type = 'button';
    rec.className = 'page-card rec';
    const recIcon = document.createElement('span');
    recIcon.className = 'pc-ico';
    recIcon.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10.5 9.4l5 2.6-5 2.6z"/></svg>';
    const recBody = document.createElement('span');
    recBody.className = 'pc-body';
    const recLabel = document.createElement('b');
    recLabel.textContent = '回放';
    const recSub = document.createElement('i');
    recSub.textContent = '查看存储卡录像';
    recBody.append(recLabel, recSub);
    const recGo = document.createElement('span');
    recGo.className = 'pc-go';
    recGo.textContent = '›';
    rec.append(recIcon, recBody, recGo);
    rec.addEventListener('click', (event) => {
      event.stopPropagation();
      void this.togglePlayback();
    });
    // 不再单独放「画面设置 / 清晰度」卡片：顶栏那颗 HD 按钮已经显示当前清晰度、
    // 点一下就能切，两张卡做同一件事反而让用户以为有两个不同的开关。
    cards.append(rec);
    const clips = document.createElement('div');
    clips.className = 'clips hidden';
    // 列表内滚动/点选都不要冒泡到 root，否则会误触"放大/还原"把整格收起。
    clips.addEventListener('click', (event) => event.stopPropagation());
    this.actsNode = acts;
    this.recNode = rec;
    this.recLabelNode = recLabel;
    this.recSubNode = recSub;
    this.cardsNode = cards;
    this.ptzNode = ptz;
    this.fullNode = full;
    this.clipsNode = clips;
    root.append(bar, video, state, acts, cards, pad, clips);
    this.soundNode = sound;
    this.hdNode = hd;
    this.micNode = mic;
    this.liveRecNode = liveRec;
    this.liveRecTimeNode = liveRecTime;
    root.addEventListener('click', () => {
      // 全屏时点画面只收起/展开控制层，不改变放大状态，否则会退出放大却仍留在全屏里。
      if (root.classList.contains('theater')) {
        this.theaterHidden = !this.theaterHidden;
        root.classList.toggle('chrome-hidden', this.theaterHidden);
        // 收起控制层后画面区变高，原生层要重新贴一次。
        this.reflowTheater();
        return;
      }
      // 回放中点画面什么都不做：以前这里会取消放大状态，连带把回放页收起来，
      // 看起来就是“点一下画面退回九宫格”，但代码流都还在跑。
      // 退出回放只能点回放页左上角的返回键。
      if (this.playbackMode) return;
      root.classList.toggle('expanded');
      // 放大页是整屏视图，底部「监控 / 看板」标签栏要让开。
      document.body.classList.toggle('tile-open', root.classList.contains('expanded'));
      this.paintPad();
      if (nativeHevc) {
        if (root.classList.contains('expanded')) this.hideNative();
        else if (this.live) this.showNative();
      }
    });

    this.root = root;
    this.video = video;
    this.stateNode = state;
    this.stateTextNode = stateText;
    this.retryNode = retry;
    this.attachVideoEvents();
    // 捏合/拖动过的手势不要再当成「点一下」（否则一拖就退出放大页）。
    root.addEventListener('click', (event) => {
      if (!this.gestureMoved) return;
      this.gestureMoved = false;
      event.stopPropagation();
      event.preventDefault();
    }, true);

    const distance = (touches) => Math.hypot(
      touches[0].clientX - touches[1].clientX,
      touches[0].clientY - touches[1].clientY,
    );
    const zoomable = () => root.classList.contains('expanded') || root.classList.contains('theater');
    video.addEventListener('touchstart', (event) => {
      if (!zoomable()) return;
      if (event.touches.length === 2) {
        this.pinchStart = distance(event.touches);
        this.pinchBase = this.zoom;
        this.gestureMoved = true;
        return;
      }
      if (event.touches.length === 1 && this.zoom > 1.02) {
        this.dragStartX = event.touches[0].clientX;
        this.dragStartY = event.touches[0].clientY;
        this.dragBaseX = this.zoomX;
        this.dragBaseY = this.zoomY;
        this.gestureMoved = true;
      }
    }, { passive: true });
    video.addEventListener('touchmove', (event) => {
      if (!zoomable()) return;
      if (event.touches.length === 2 && this.pinchStart > 0) {
        const ratio = distance(event.touches) / this.pinchStart;
        this.zoom = Math.min(4, Math.max(1, this.pinchBase * ratio));
        this.clampPan();
        this.applyZoom();
        event.preventDefault();
        return;
      }
      if (event.touches.length === 1 && this.zoom > 1.02) {
        this.zoomX = this.dragBaseX + (event.touches[0].clientX - this.dragStartX);
        this.zoomY = this.dragBaseY + (event.touches[0].clientY - this.dragStartY);
        this.clampPan();
        this.applyZoom();
        event.preventDefault();
      }
    }, { passive: false });
    const endGesture = () => {
      this.pinchStart = 0;
      this.dragStartX = 0;
      this.dragStartY = 0;
      if (this.zoom < 1.05 && !this.zoomX && !this.zoomY) this.resetZoom();
      window.setTimeout(() => { this.gestureMoved = false; }, 60);
    };
    video.addEventListener('touchend', endGesture);
    video.addEventListener('touchcancel', endGesture);

    // 横竖屏切换、系统 UI 变化后画面区尺寸会变，全屏时原生层要跟着重贴。
    window.addEventListener('resize', () => this.reflowTheater());
    window.addEventListener('orientationchange', () => this.reflowTheater());
  }

  /// 记录摄像头真实画面比例，例如 1920×1080 → 16:9、2560×1440 → 16:9、4:3 机型 → 1.333。
  /// 只有比例真的变了才触发布局，避免播放器每秒发 resize 事件时反复重排。
  setAspect(width, height) {
    if (this.destroyed) return;
    const w = Number(width);
    const h = Number(height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return;
    const next = w / h;
    if (!Number.isFinite(next) || next < 0.2 || next > 5) return;
    if (Math.abs(next - this.aspect) < 0.005) return;
    this.aspect = next;
    if (this.root) {
      this.root.style.setProperty('--tile-aspect', `${w} / ${h}`);
    }
    this.onAspectChange?.();
  }

  syncAspect() {
    const video = this.video;
    if (!video || this.destroyed) return;
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      this.setAspect(video.videoWidth, video.videoHeight);
    }
  }

  attachVideoEvents() {
    const video = this.video;
    video.addEventListener('loadedmetadata', () => {
      this.syncAspect();
      this.resume();
    });
    video.addEventListener('resize', () => this.syncAspect());
    video.addEventListener('canplay', () => {
      this.syncAspect();
      this.resume();
    });
    video.addEventListener('playing', () => {
      this.playError = '';
    });
    video.addEventListener('error', () => {
      const error = video.error;
      this.mediaError = error ? `media${error.code}` : 'media';
    });
  }

  /// 格子已经挂进页面后再创建播放器。老 WebView 在游离节点上创建 MSE
  /// 可能不报错但永远不出画，这是安卓 11 全黑的关键差异之一。
  start() {
    if (this.destroyed) return;
    this.attachVideoEvents();
    if (nativeHevc) {
      // HEVC 交给原生层；等第一帧事件到达时再显示对应原生画面。
      this.video.style.visibility = 'hidden';
      this.updateNativeBounds(false);
      return;
    }
    if (!this.player) this.player = this.buildPlayer();
    this.resume();
    if (this.queue.length && this.push) {
      const pending = this.queue.splice(0);
      for (const item of pending) this.push(item);
    }
  }

  updateNativeBounds(visible) {
    if (!nativeHevc || this.destroyed) return;
    // 量位置时必须先把自己的 transform 摘掉：带着缩放读 rect 得到的是放大后的矩形，
    // 原生裁切框会跟着撑大、顶到工具行上（1.3.66 的溢出）。读完立刻恢复，不触发重绘。
    const video = this.video;
    const savedTransform = video.style.transform;
    if (savedTransform) video.style.transform = 'none';
    const rect = video.getBoundingClientRect();
    if (savedTransform) video.style.transform = savedTransform;
    if (!rect.width || !rect.height) {
      // 格子还没完成布局时不要把 nativeVisible 留在 true，否则后续每一帧
      // 都会以为已经定位过，原生层永远停在 1x1。
      this.nativeVisible = false;
      return;
    }
    const layoutWidth = video.offsetWidth || rect.width;
    const layoutHeight = video.offsetHeight || rect.height;
    void invoke('mobile_native_bounds', {
      id: this.nativeId,
      left: rect.left,
      top: rect.top,
      width: layoutWidth,
      height: layoutHeight,
      visible: Boolean(visible),
      // 原生 SurfaceView 吃不到 CSS transform，双指缩放要把倍数和平移一起交给它。
      scale: this.root.classList.contains('expanded') || this.root.classList.contains('theater')
        ? (this.zoom || 1)
        : 1,
      panX: this.zoomX || 0,
      panY: this.zoomY || 0,
      // 全屏用自己的填充方式（默认完整、不裁切），墙模式仍跟随「铺满/完整」开关。
      cover: this.root.classList.contains('theater')
        ? this.theaterFill === 'cover'
        : wallFill === 'cover',
    }).catch(() => {});
  }

  showNative() {
    this.nativeVisible = true;
    this.updateNativeBounds(true);
  }

  hideNative() {
    this.nativeVisible = false;
    this.updateNativeBounds(false);
  }

  resume() {
    const video = this.video;
    if (!video || this.destroyed || this.playPending) return;
    if (!video.paused) return;
    this.playPending = true;
    const playing = video.play();
    if (playing && typeof playing.catch === 'function') {
      playing
        .catch((error) => {
          this.playError = error?.message || String(error);
        })
        .finally(() => {
          this.playPending = false;
        });
    } else {
      this.playPending = false;
    }
  }

  makeVideoElement() {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.autoplay = true;
    return video;
  }

  buildPlayer() {
    const tile = this;
    class IpcLoader {
      constructor() {
        this._status = 0;
        this.type = 'mijia-session';
        this.offset = 0;
        this.detach = undefined;
        this.needStashBuffer = false;
      }
      get status() {
        return this._status;
      }
      isWorking() {
        return this._status === 2;
      }
      open() {
        this._status = 2;
        tile.push = (buffer) => {
          if (this._status !== 2 || tile.destroyed) return;
          const start = this.offset;
          this.offset += buffer.byteLength;
          this.onDataArrival(buffer, start, this.offset);
        };
      }
      abort() {
        this._status = 4;
        tile.push = undefined;
      }
      destroy() {
        this.abort();
      }
    }
    const player = mpegts.createPlayer(
      { type: 'mpegts', isLive: true, hasAudio: false, hasVideo: true, url: 'session' },
      {
        customLoader: IpcLoader,
        enableWorker: false,
        enableStashBuffer: false,
        lazyLoad: false,
        liveBufferLatencyChasing: true,
        liveBufferLatencyMaxLatency: 2,
        liveBufferLatencyMinRemain: 0.5,
        autoCleanupSourceBuffer: true,
        autoCleanupMaxBackwardDuration: 30,
        autoCleanupMinBackwardDuration: 15,
      },
    );
    player.on(mpegts.Events.ERROR, (type, detail) => {
      this.mediaError = `${type}:${detail}`;
      // 旧版遇到瞬时 MSE 错误后继续接收后续分片，等关键帧恢复；不要第一次错误就
      // 永久停喂把整格锁成黑屏。重试按钮仍由请求重试路径单独打开。
      this.setState('error', '画面中断，正在重连');
      console.warn('mpegts', type, detail);
    });
    player.attachMediaElement(this.video);
    player.load();
    this.resume();
    return player;
  }

  /// 直播切回放、回放切直播都是换了一路 TS 流，旧播放器里的
  /// PAT/PMT 和 PES 时间轴已经对不上，只 load() 会卡在最后一帧，
  /// 必须把 mpegts 实例整个重建。
  /// 同时换掉 <video> 节点：Android WebView 的 MSE 在同一个元素上反复
  /// attach/detach 会残留旧的 SourceBuffer，几次之后就可能黑屏甚至把
  /// WebView 渲染进程拖崩。换新节点能让旧解码器彻底释放。
  rebuildPlayer(force = false) {
    if (this.destroyed) return;
    const now = Date.now();
    if (!force && now - (this.lastRebuildAt || 0) < 900) return;
    if (!force) {
      this.rebuildTimes = this.rebuildTimes.filter((at) => now - at < 60000);
      if (!this.thumbBurst && this.rebuildTimes.length >= 5) {
        this.feedSuspended = true;
        this.showRetry('画面反复中断，请点重试');
        return;
      }
      this.rebuildTimes.push(now);
    } else {
      // 只有用户点重试、回放起播这类明确动作才强制重建，顺便重置预算。
      this.feedSuspended = false;
      this.suspendedByError = false;
      this.rebuildTimes = [];
      this.rebuildTimes.push(now);
    }
    this.lastRebuildAt = now;
    this.pendingRebuild = false;
    if (this.player) {
      try {
        this.player.pause();
        this.player.unload();
        this.player.detachMediaElement();
        this.player.destroy();
      } catch {
        /* 播放器可能已经释放 */
      }
      // 销毁后必须断开引用：mpegts 内部还有异步队列，实例留着会被后续
      // load/attach 打到已释放的对象上（报 reading 'emit' 之类）。
      this.player = undefined;
    }
    this.push = undefined;
    this.queue = [];
    this.waitingKeyframe = true;
    const previous = this.video;
    const video = this.makeVideoElement();
    previous.replaceWith(video);
    this.video = video;
    this.attachVideoEvents();
    try {
      previous.pause();
      previous.removeAttribute('src');
      previous.load();
    } catch {
      /* 旧节点可能已经被 WebView 回收 */
    }
    this.player = this.buildPlayer();
  }

  feed(buffer, revision, keyframe, codec) {
    if (this.destroyed) return;
    if (nativeHevc && codec === 'hevc' && !this.playbackMode) {
      this.codecName = 'hevc';
      this.frameCount += 1;
      // 只在第一次出图时定位原生层；后续每一帧都 invoke 一次 bounds 会把
      // JNI/主线程刷爆，反而让视频卡顿。
      if (!this.nativeVisible) this.showNative();
      return;
    }
    if (nativeHevc) {
      // 这个型号/清晰度如果是 H.264，仍然走原来的 mpegts 路径。
      this.hideNative();
      // start() 在原生模式下把 <video> 藏起来了，切到 H.264/回放时要恢复，
      // 否则 MSE 明明在播，画面仍然是一块黑的。
      this.video.style.visibility = 'visible';
      if (!this.player) {
        this.player = this.buildPlayer();
        this.resume();
      }
    }
    if (this.feedSuspended) return;
    if (codec) this.codecName = String(codec);
    this.frameCount += 1;
    // stream_revision 变化 = 摄像头真的换了流（清晰度切换、回放→直播、重连）。
    // 先别急着拆旧播放器：等新流的关键帧到了再换，旧画面就能一直留在屏幕上，
    // 不会出现“一点回放先黑几秒”的空窗。
    if (revision !== undefined && revision !== null) {
      if (this.streamRevision === undefined) {
        this.streamRevision = revision;
      } else if (revision !== this.streamRevision) {
        this.streamRevision = revision;
        this.pendingRebuild = true;
        this.pendingSince = Date.now();
        this.waitingKeyframe = true;
      }
    }
    if (this.pendingRebuild) {
      // 关键帧最多等 4 秒；有些固件关键帧标记不完整，不能让画面永远停在旧流。
      if (keyframe !== true && Date.now() - this.pendingSince < 4000) return;
      const oldPlayer = this.player;
      // 这是摄像头真正换了一路流（切清晰度/回放切直播/重连），不是故障重试。
      // 用 force 重置重建预算：用户连续切几次清晰度时，不能因为 60 秒内
      // 重建次数到上限就把这一路永久卡在最后一帧。
      this.rebuildPlayer(true);
      if (this.player === oldPlayer) {
        // 理论上 force 不会被节流；保留兜底，下一帧再试。
        this.pendingRebuild = true;
        return;
      }
      this.pendingRebuild = false;
      if (this.feedSuspended) return;
      // 手上这一帧就是新流的第一帧（优先关键帧），直接喂，别再丢一次。
      this.waitingKeyframe = false;
    }
    // 刚重建完的 MSE 必须从关键帧开始喂。若第一批里混进了旧流的 P 帧，
    // Android 的硬件解码器可能直接崩掉，表现为黑屏后闪退。
    if (this.waitingKeyframe) {
      // 有些固件的回放流关键帧标记不完整，等不到就永远停在“正在载入录像”。
      // 3.5 秒还没关键帧就接受普通帧，先让画面出来。
      const waited = Date.now() - (this.waitingKeyframeSince || 0);
      if (keyframe !== true && waited < 3500) return;
      if (keyframe !== true) this.pbNote(`等关键帧超时 ${waited}ms，先用普通帧起播`);
      this.waitingKeyframe = false;
    }
    this.frameSeq = (this.frameSeq || 0) + 1;
    if (this.playbackMode && this.frameSeq === (this.playbackFrameBase || 0) + 1) {
      this.pbNote(`回放首帧 codec=${codec ?? '未知'} keyframe=${keyframe === true}`);
      // 帧已经到了：立刻撤掉“正在载入录像”的遮罩，别让它继续盖着画面。
      // 后端在回放期间仍可能报 live，setState 会拦掉，所以这里直接按“出帧”切状态。
      if (this.stateName === 'waiting-frame') this.setState('playing', '');
    }
    if (!this.push) {
      if (this.queue.length < 24) this.queue.push(buffer);
      return;
    }
    this.push(buffer);
    if (this.queue.length) {
      const pending = this.queue.splice(0);
      for (const item of pending) this.push(item);
    }
    if (this.video.paused) this.resume();
  }

  setState(state, text) {
    if (this.destroyed) return;
    // 回放期间任何「回到直播」的状态回调一律忽略：以前回放刚起播、后端状态又报 live，
    // 画面会突然跳回实时，看起来像点了没跳过去。退出回放时才把 playbackMode 置 false。
    if (this.playbackMode && state === 'live') return;
    // 后端可能还认为这一路是 live，但本格已经因为反复重建/解码失败主动停喂。
    // 这时不能被下一轮 live 状态把黑屏和重试按钮盖掉。
    if (state === 'live' && this.feedSuspended) {
      if (this.suspendedByError) {
        this.live = false;
        this.root.classList.remove('live');
        this.root.classList.add('error');
        this.stateName = 'error';
        this.stateTextNode.textContent = '视频解码失败，点重试';
        this.stateNode.classList.add('with-retry');
        this.retryNode.classList.remove('hidden');
        return;
      }
      // 手动重试的换流已经成功：允许这一路恢复喂帧。
      this.feedSuspended = false;
    }
    const wasLive = this.live;
    this.stateName = state;
    this.live = state === 'live';
    this.root.classList.toggle('live', this.live);
    // 回放出了第一帧也要把遮罩收掉：回放不是 live，靠 .live 收不掉。
    this.root.classList.toggle('pb-frame', state === 'live' || state === 'playing');
    this.root.classList.toggle('error', state === 'error');
    if (nativeHevc && this.codecName === 'hevc') {
      if (this.live) this.showNative();
      else if (['error', 'closed', 'offline'].includes(state)) this.hideNative();
    }
    if (!this.live) this.stateTextNode.textContent = text || '';
    if (this.live) {
      if (!wasLive) {
        this.retrying = false;
        this.resetRetryState();
      }
    } else if (!['error', 'closed', 'offline'].includes(state)) {
      this.hideRetry();
    }
  }

  /// 单路彻底连不上时停在黑屏，只留一个明确的重试按钮。
  /// 这里只改 UI，不触发任何自动重连；点按钮才走 requestRetry。
  showRetry(text) {
    if (this.destroyed) return;
    this.retrying = false;
    this.setState('error', text || '连接失败');
    this.stateNode.classList.add('with-retry');
    this.retryNode.classList.remove('hidden');
  }

  hideRetry() {
    if (!this.retryNode) return;
    this.retryNode.classList.add('hidden');
    this.stateNode.classList.remove('with-retry');
  }

  requestRetry() {
    if (this.destroyed || this.retrying) return;
    this.retrying = true;
    this.hideRetry();
    this.setState('connecting', '正在重新连接…');
    // 用户明确点了重试：清掉解码错误锁，允许这一路重新拉流。
    this.suspendedByError = false;
    this.feedSuspended = true;
    this.rebuildTimes = [];
    this.waitingKeyframe = true;
    if (this.manualRetryHook) this.manualRetryHook();
    else this.retryHook?.();
  }

  resetRetryState() {
    this.retrying = false;
    this.feedSuspended = false;
    this.rebuildTimes = [];
    this.hideRetry();
  }

  setQualities(list) {
    if (!list || !list.length) return;
    // 只保留两档：最低档「流畅」和最高档「全分辨率」，中间档位一律不显示。
    const two = list.length > 2 ? [list[0], list[list.length - 1]] : list.slice();
    const wanted = two.map((item, index) => ({
      id: item.id,
      label: two.length === 1 || index > 0 ? '全分辨率' : '流畅',
    }));
    this.qualities = wanted;
    if (this.currentQualityId && !wanted.some((item) => item.id === this.currentQualityId)) {
      this.currentQualityId = wanted[0].id;
      if (this.hdNode) this.hdNode.textContent = wanted[0].label;
      this.setQualityLabel(wanted[0].label);
    }
    if (!this.currentQualityId) {
      this.currentQualityId = this.qualities[0].id;
      if (this.hdNode) this.hdNode.textContent = this.qualities[0].label;
      this.setQualityLabel(this.qualities[0].label);
    }
  }

  /// 只有支持云台的镜头，放大后才显示方向键。
  setFeatures(features) {
    if (!features) return;
    const lens = Array.isArray(features.lenses)
      ? features.lenses.find((item) => item.id === this.lens)
      : undefined;
    this.ptzSupported = lens ? Boolean(lens.ptz) : Boolean(features.ptz);
    this.playbackSupported = Boolean(features.playback);
    this.listenSupported = features.listen !== false;
    this.talkSupported = Boolean(features.talk);
    this.talkFormat = features.talkFormat;
    if (!this.listenSupported && !this.audioMuted) {
      this.audioMuted = true;
      this.paintSound();
    }
    this.paintPad();
  }

  paintPad() {
    if (!this.padNode) return;
    const open = this.root.classList.contains('expanded');
    const theater = this.root.classList.contains('theater');
    if (!open && !theater && (this.zoom || 1) > 1.001) this.resetZoom();
    this.padNode.classList.toggle('hidden', !open || theater || !this.ptzSupported || !this.ptzOpen);
    if (this.ptzNode) this.ptzNode.classList.toggle('hidden', !this.ptzSupported);
    if (this.actsNode) this.actsNode.classList.toggle('hidden', !open);
    if (this.cardsNode) this.cardsNode.classList.toggle('hidden', !open || theater);
    if (this.recNode) this.recNode.classList.toggle('hidden', !this.playbackSupported);
    if (this.soundNode) this.soundNode.classList.toggle('hidden', !this.listenSupported);
    if (this.micNode) this.micNode.classList.toggle('hidden', !this.talkSupported);
    if (this.hdNode) this.hdNode.classList.toggle('hidden', !this.qualities.length);
    if (!open && this.clipsNode) {
      this.clipsNode.classList.add('hidden');
      this.root.classList.remove('clips-open', 'playing');
    }
  }

  /// 「画面设置」卡片下面那行小字显示当前清晰度。
  setQualityLabel(label) {
    // 「画面设置」卡片已经去掉，清晰度只留顶栏那颗 HD 键，这里把全名写进它的提示。
    if (this.hdNode && label) this.hdNode.title = `清晰度 · ${label}`;
  }

  /// 放大页「回放」卡片的标题/副标题：回放过程中显示成「直播」，点一下切回实时画面。
  setRecLabel(label, sub) {
    if (this.recLabelNode) this.recLabelNode.textContent = label;
    if (this.recSubNode && sub) this.recSubNode.textContent = sub;
  }

  /// 回放：先取存储卡录像索引，点一段开始播，再点一次回到直播。
  async togglePlayback() {
    if (!this.playbackHook || !this.liveHook) return;
    if (this.playbackMode) {
      // 先把位置记下来再清 activeClip，下次进回放才能回到这一段。
      this.savePbMemory();
      this.playbackMode = false;
      // 退出回放就把倍速归位：下次进来从 1× 正常速度开始，避免按钮显示 4× 而实际按 1× 播。
      // 切片段属于同一次回放，不走这里，所以选好的倍速在换段时会一直续着。
      this.playbackSpeed = 1;
      if (this.downloading) await this.stopDownload();
      this.activeClip = undefined;
      this.downloadSaved = '';
      this.paintDownload();
      this.paintTools();
      this.setRecLabel('回放', '查看存储卡录像');
      this.recNode?.classList.remove('on');
      this.clipsNode.classList.add('hidden');
      this.root.classList.remove('clips-open', 'playing');
      this.setState('waiting-frame', '正在切回直播…');
      // 不要在这里立刻重建播放器：直播流真正到达时 stream_revision 会变，
      // feed() 里只重建这一次。以前这里先重建、revision 变化又重建，
      // 连续两次销毁/创建 MSE，Android WebView 会黑屏甚至闪退。
      // 先丢掉回放残留帧，避免它们被塞进下一路直播。
      this.queue = [];
      this.frameSeq = 0;
      window.clearTimeout(this.playbackRebuildTimer);
      const before = this.streamRevision;
      try {
        await this.liveHook();
      } catch (error) {
        flash(`返回直播失败：${error?.message || error}`);
      }
      // 个别型号收到切回指令后根本不换流，5 秒还没新版本就整路重连一次。
      window.setTimeout(() => {
        if (this.destroyed || this.playbackMode) return;
        if (this.streamRevision === before) this.retryHook?.();
      }, 5000);
      return;
    }
    this.setRecLabel('加载中', '正在读取存储卡');
    // 直播录制和回放下载共用后端的录制槽位，进回放前先把直播录制收尾。
    if (this.liveRecording) await this.stopLiveRecord(true);
    try {
      // 原生模式下平时 <video> 是隐藏的；回放走 WebView/MSE，必须先恢复，
      // 并在有回放流时补建播放器。
      if (nativeHevc) {
        this.video.style.visibility = 'visible';
        if (!this.player) this.player = this.buildPlayer();
      }
      const clips = await this.playbackHook();
      this.setRecLabel('回放', '查看存储卡录像');
      if (!clips || !clips.length) {
        this.setState('error', '存储卡里没有找到录像');
        setTimeout(() => this.setState(this.live ? 'live' : 'waiting-frame', ''), 2500);
        return;
      }
      this.renderClips(clips);
    } catch (error) {
      this.setRecLabel('回放', '查看存储卡录像');
      this.setState('error', `回放不可用：${error?.message || error}`);
    }
  }

  /// 回放页：照官方米家排成「顶部返回条 → 日期翻页 → 24 小时时间轴 → 片段网格」。
  /// 存储卡按分钟存段，一天上千段，所以时间轴用 canvas 画（点哪跳哪），
  /// 网格分批渲染，避免安卓 WebView 一次插上千个节点卡死。
  renderClips(clips) {
    const box = this.clipsNode;
    // 原生视频层在最上面，回放页会被它盖住；打开先收起原生层。
    if (nativeHevc) this.hideNative();
    box.replaceChildren();
    this.clipList = clips.slice().sort((a, b) => a.start - b.start);
    const two = (value) => String(value).padStart(2, '0');
    const dayOf = (start) => {
      const d = new Date(start * 1000);
      return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
    };
    const days = [];
    for (const clip of this.clipList) {
      const key = dayOf(clip.start);
      if (!days.includes(key)) days.push(key);
    }
    this.clipDays = days.sort().reverse();
    // 上次退出看的是哪一天就还停在哪一天，只有那天已经不在列表里才退到最新。
    const memory = this.readPbMemory();
    if (memory?.day && this.clipDays.includes(memory.day)) this.clipDay = memory.day;
    else if (!this.clipDays.includes(this.clipDay)) this.clipDay = this.clipDays[0];

    // 顶部：返回 + 标题 + 声音
    const head = document.createElement('div');
    head.className = 'pb-head';
    const title = document.createElement('span');
    title.className = 'pb-title';
    title.textContent = '存储卡回放';
    const clipSound = document.createElement('button');
    clipSound.type = 'button';
    clipSound.className = 'pb-sound';
    clipSound.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.2L12 5.8v12.4L7.2 14.5H4z"/><path d="M15.6 9.2a4 4 0 0 1 0 5.6"/></svg>';
    clipSound.addEventListener('click', (event) => {
      event.stopPropagation();
      event.preventDefault();
      this.toggleAudio();
      this.paintClipSound(clipSound);
    });
    this.clipSoundNode = clipSound;
    this.paintClipSound(clipSound);
    // 下载：参照桌面端的回放下载，直接把这一段码流存成 mp4。
    const download = document.createElement('button');
    download.type = 'button';
    download.className = 'pb-download';
    download.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4.5v9"/><path d="M8.1 10.1L12 14l3.9-3.9"/><path d="M5.6 16.6v1.9c0 .8.7 1.5 1.5 1.5h9.8c.8 0 1.5-.7 1.5-1.5v-1.9"/></svg>';
    download.setAttribute('aria-label', '下载当前回放');
    download.addEventListener('click', (event) => {
      event.stopPropagation();
      event.preventDefault();
      void this.toggleDownload();
    });
    this.downloadNode = download;
    this.paintDownload();
    // 倍速：米家协议只支持 1× 和 4×，放在标题右边，切的时候不重建播放会话。
    const speed = document.createElement('button');
    speed.type = 'button';
    speed.className = 'pb-speed';
    speed.setAttribute('aria-label', '回放倍速');
    speed.textContent = `${this.playbackSpeed || 1}×`;
    speed.addEventListener('click', (event) => {
      event.stopPropagation();
      event.preventDefault();
      void this.togglePlaybackSpeed();
    });
    this.speedNode = speed;
    head.append(title, speed, download, clipSound);

    // 日期翻页：‹ 12月21日 周日 · 128段 ›
    const dayBar = document.createElement('div');
    dayBar.className = 'pb-day';
    const prev = document.createElement('button');
    prev.type = 'button';
    prev.className = 'pb-arrow';
    prev.textContent = '‹';
    prev.setAttribute('aria-label', '前一天');
    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'pb-arrow';
    next.textContent = '›';
    next.setAttribute('aria-label', '后一天');
    const dayLabel = document.createElement('span');
    dayLabel.className = 'pb-daylabel';
    const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const dayClips = (key) => this.clipList.filter((clip) => dayOf(clip.start) === key);
    const paintDay = () => {
      const index = this.clipDays.indexOf(this.clipDay);
      const rows = dayClips(this.clipDay);
      const date = new Date(`${this.clipDay}T00:00:00`);
      dayLabel.textContent = `${date.getMonth() + 1}月${date.getDate()}日 ${week[date.getDay()] ?? ''} · ${rows.length}段`;
      prev.disabled = index >= this.clipDays.length - 1;
      next.disabled = index <= 0;
      this.clipShown = 0;
      drawTimeline();
      renderGrid(true);
    };
    const step = (delta) => {
      const index = this.clipDays.indexOf(this.clipDay) + delta;
      if (index < 0 || index >= this.clipDays.length) return;
      this.clipDay = this.clipDays[index];
      paintDay();
    };
    prev.addEventListener('click', (event) => {
      event.stopPropagation();
      step(1);
    });
    next.addEventListener('click', (event) => {
      event.stopPropagation();
      step(-1);
    });
    dayBar.append(prev, dayLabel, next);

    // 24 小时时间轴：底色是整天的刻度，蓝色=普通录像，橙色=移动侦测。
    const timeline = document.createElement('div');
    timeline.className = 'pb-timeline';
    const canvas = document.createElement('canvas');
    canvas.className = 'pb-canvas';
    timeline.append(canvas);
    const marker = document.createElement('i');
    marker.className = 'pb-marker hidden';
    timeline.append(marker);
    const tip = document.createElement('b');
    tip.className = 'pb-tip hidden';
    timeline.append(tip);

    const drawTimeline = () => {
      if (!canvas.isConnected) {
        themeRedrawHooks.delete(drawTimeline);
        return;
      }
      const width = timeline.clientWidth || box.clientWidth || 320;
      const height = 56;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const trackTop = 8;
      const trackHeight = 22;
      const themeColor = (name, fallback) => {
        const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
        return value || fallback;
      };
      ctx.fillStyle = themeColor('--pb-track-color', 'rgba(120, 130, 150, .16)');
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(0, trackTop, width, trackHeight, 6);
      else ctx.rect(0, trackTop, width, trackHeight);
      ctx.fill();
      // 存储卡按分钟存段，逐段画会变成一堆 2px 的细条；先把首尾相接的段并成一段
      // 连续录像，时间轴才像官方那样是一整条一条的色块。蓝色底条忽略侦测标记，
      // 移动侦测再把橙色细条盖在底条上，避免一分钟一格把底条切成碎条。
      const runs = [];
      const events = [];
      const dayRows = dayClips(this.clipDay);
      const showEvents = eventReliable(dayRows);
      for (const clip of dayRows) {
        const end = clip.start + Math.max(1, clip.duration || 60);
        const last = runs[runs.length - 1];
        if (last && clip.start - last.end <= 8) {
          last.end = Math.max(last.end, end);
        } else {
          runs.push({ start: clip.start, end });
        }
        if (!clip.event || !showEvents) continue;
        const tail = events[events.length - 1];
        if (tail && clip.start - tail.end <= 8) tail.end = Math.max(tail.end, end);
        else events.push({ start: clip.start, end });
      }
      for (const run of runs) {
        const x = (run.start % 86400) / 86400 * width;
        const w = Math.max(1.5, Math.min(width - x, (run.end - run.start) / 86400 * width));
        ctx.fillStyle = themeColor('--pb-run-color', '#3B7BF6');
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x, trackTop, w, trackHeight, 3);
        else ctx.rect(x, trackTop, w, trackHeight);
        ctx.fill();
      }
      // 移动侦测：24 小时轴上一分钟不到 0.3 像素，给个最小宽度才看得见。
      for (const run of events) {
        const x = (run.start % 86400) / 86400 * width;
        const w = Math.max(1.5, Math.min(width - x, (run.end - run.start) / 86400 * width));
        ctx.fillStyle = themeColor('--pb-event-color', '#F5A524');
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x, trackTop, w, trackHeight, 1.5);
        else ctx.rect(x, trackTop, w, trackHeight);
        ctx.fill();
      }
      // 刻度：0/6/12/18/24 点，时间朝下，和官方回放轴一致。
      ctx.fillStyle = themeColor('--pb-tick-color', 'rgba(140, 150, 168, .95)');
      ctx.font = '10px -apple-system, "Noto Sans SC", sans-serif';
      ctx.textBaseline = 'top';
      for (let hour = 0; hour <= 24; hour += 6) {
        const x = hour / 24 * width;
        ctx.fillRect(Math.min(width - 1, x), trackTop + trackHeight, 1, 4);
        const text = `${hour}`.padStart(2, '0');
        const textWidth = ctx.measureText(text).width;
        const left = Math.min(width - textWidth, Math.max(0, x - textWidth / 2));
        ctx.fillText(text, left, trackTop + trackHeight + 7);
      }
    };

    themeRedrawHooks.add(drawTimeline);

    const dayStartSeconds = () => Math.floor(new Date(`${this.clipDay}T00:00:00`).getTime() / 1000);
    // 拖动轴上的指针就能连续选时间：按住左右滑，指针跟手并显示时刻，
    // 松手才真正起播，避免拖动过程中反复建流。
    const locate = (clientX: number, commit: boolean) => {
      const rect = timeline.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const target = dayStartSeconds() + Math.round(ratio * 86400);
      marker.classList.remove('hidden');
      marker.style.left = `${ratio * 100}%`;
      const when = new Date(target * 1000);
      const clock = `${`${when.getHours()}`.padStart(2, '0')}:${`${when.getMinutes()}`.padStart(2, '0')}`;
      tip.textContent = clock;
      tip.style.left = `${Math.min(90, Math.max(10, ratio * 100))}%`;
      tip.classList.remove('hidden');
      if (!commit) return;
      tip.classList.add('hidden');
      const rows = dayClips(this.clipDay);
      if (!rows.length) return;
      // 找覆盖这一刻的段；点在没有录像的空档时退到最近的前一段。
      let pick = rows[0];
      for (const clip of rows) {
        if (clip.start <= target) pick = clip;
      }
      const offset = Math.max(0, Math.min(Math.max(1, pick.duration || 60) - 1, target - pick.start));
      void this.startPlayback(pick, offset);
    };
    let dragId = -1;
    timeline.addEventListener('pointerdown', (event) => {
      event.stopPropagation();
      event.preventDefault();
      dragId = event.pointerId;
      try {
        timeline.setPointerCapture(event.pointerId);
      } catch {
        /* 老 WebView 不支持捕获也不影响拖动 */
      }
      locate(event.clientX, false);
    });
    timeline.addEventListener('pointermove', (event) => {
      if (event.pointerId !== dragId) return;
      event.preventDefault();
      locate(event.clientX, false);
    });
    const endDrag = (event: PointerEvent) => {
      if (event.pointerId !== dragId) return;
      dragId = -1;
      try {
        timeline.releasePointerCapture(event.pointerId);
      } catch {
        /* 已经释放过就忽略 */
      }
      locate(event.clientX, true);
    };
    timeline.addEventListener('pointerup', endDrag);
    timeline.addEventListener('pointercancel', endDrag);

    // 片段列表：一行一分钟，播过的段会把封面缓存下来直接显示。
    const scroll = document.createElement('div');
    scroll.className = 'pb-scroll';
    this.pbScroll = scroll;
    const grid = document.createElement('div');
    grid.className = 'pb-grid pb-list';
    const empty = document.createElement('p');
    empty.className = 'pb-empty';
    empty.textContent = '这一天没有录像';
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'pb-more';
    more.textContent = '显示更多片段';
    more.addEventListener('click', (event) => {
      event.stopPropagation();
      this.clipShown = (this.clipShown || 0) + 60;
      renderGrid();
    });
    // keepScroll：点某个较早的片段时列表不能弹回最新那段，否则每点一次都要重新往下拉。
    // 只有切日期/换设备这种整批替换才回到顶部。
    const renderGrid = (resetScroll = false) => {
      const keepTop = resetScroll ? 0 : scroll.scrollTop;
      const dayRows = dayClips(this.clipDay);
      const showEvents = eventReliable(dayRows);
      const rows = dayRows.slice().sort((a, b) => b.start - a.start);
      const entries = [];
      grid.replaceChildren();
      this.gridEntries = entries;
      empty.classList.toggle('hidden', rows.length > 0);
      const shown = this.clipShown || 60;
      for (const clip of rows.slice(0, shown)) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'pb-card';
        const key = thumbKey(this.device.did, this.lens, clip.start);
        const isEvent = clip.event && showEvents;
        const thumb = document.createElement('span');
        thumb.className = isEvent ? 'pb-thumb event' : 'pb-thumb';
        thumb.dataset.key = key;
        const cached = thumbStore.get(key);
        if (cached) {
          const img = document.createElement('img');
          img.src = cached;
          img.alt = '';
          thumb.append(img);
        } else {
          const hourglass = document.createElement('i');
          hourglass.className = 'pb-glyph';
          thumb.append(hourglass);
        }
        // 一分钟一行：左边小封面，中间时段文字，右边下载键。
        // 大封面一格一格铺开在这个屏里太占地方，一屏只能看四五段，
        // 列表一屏能看到十几段，翻时间也快。
        const text = document.createElement('span');
        text.className = 'pb-rowtext';
        const range = document.createElement('span');
        range.className = 'pb-range';
        range.textContent = clipRange(clip);
        const sub = document.createElement('span');
        sub.className = 'pb-sub';
        const minutes = Math.max(1, Math.round((clip.duration || 60) / 60));
        sub.textContent = `${minutes}分`;
        if (isEvent) {
          const badge = document.createElement('u');
          badge.className = 'pb-badge inline';
          badge.textContent = '移动';
          sub.append(badge);
        }
        text.append(range, sub);
        card.append(thumb, text);
        card.addEventListener('click', (event) => {
          event.stopPropagation();
          for (const other of grid.children) other.classList.remove('on');
          card.classList.add('on');
          void this.startPlayback(clip, 0);
        });
        // 每格右下角一个下载键：点哪一格就下哪一格这一分钟起的那段，不用先播放再点顶部下载。
        const down = document.createElement('span');
        down.className = 'pb-carddown';
        down.setAttribute('role', 'button');
        down.setAttribute('aria-label', `下载 ${clipRange(clip)} 这一段`);
        down.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v8"/><path d="M8.6 10.2L12 13.6l3.4-3.4"/><path d="M6 17.4h12"/></svg>';
        down.addEventListener('click', (event) => {
          event.stopPropagation();
          event.preventDefault();
          for (const other of grid.children) other.classList.remove('on');
          card.classList.add('on');
          void this.startDownload(clip);
        });
        card.append(down);
        grid.append(card);
        entries.push({ clip, card });
      }
      more.classList.toggle('hidden', rows.length <= shown);
      scroll.scrollTop = keepTop;
      // 列表换了（进回放、切日期、显示更多）就自动补这一屏的封面。
      this.scheduleAutoThumbs();
    };
    this.paintClips = () => {
      drawTimeline();
      renderGrid();
    };
    // 工具条：生成当前可见片段的预览封面；下载完成后也在这里给「分享」。
    const tools = document.createElement('div');
    tools.className = 'pb-tools';
    const preview = document.createElement('button');
    preview.type = 'button';
    preview.className = 'pb-tool';
    preview.textContent = '生成预览';
    preview.title = '为当前屏幕内的片段抓一张封面';
    preview.addEventListener('click', (event) => {
      event.stopPropagation();
      event.preventDefault();
      void this.generateThumbs();
    });
    const toolInfo = document.createElement('span');
    toolInfo.className = 'pb-toolinfo';
    const diag = document.createElement('button');
    diag.type = 'button';
    diag.className = 'pb-tool pb-diag';
    diag.textContent = '诊断';
    diag.title = '复制回放/下载的日志，出问题时发出来即可定位';
    diag.addEventListener('click', (event) => {
      event.stopPropagation();
      event.preventDefault();
      void this.copyDiagnostics();
    });
    this.toolsNode = tools;
    this.previewNode = preview;
    this.toolInfoNode = toolInfo;
    tools.append(preview, toolInfo, diag);
    this.paintTools();
    scroll.append(grid, empty, more);
    box.append(head, dayBar, timeline, tools, scroll);
    paintDay();
    box.classList.remove('hidden');
    this.root.classList.add('clips-open');
    // 回到上次退出的位置：把那一行标成选中，列表滚到它附近。
    // 不自动起播，免得一进回放就吃流量。
    if (memory?.start) {
      const target = this.gridEntries?.find((entry) => entry.clip.start === memory.start);
      if (target) {
        for (const other of grid.children) other.classList.remove('on');
        target.card.classList.add('on');
        scroll.scrollTop = Math.max(0, target.card.offsetTop - 120);
      } else if (memory.top) {
        scroll.scrollTop = memory.top;
      }
    } else if (memory?.top) {
      scroll.scrollTop = memory.top;
    }
  }

  /// 上次退出回放时停在哪天、哪一段、列表滚到哪儿。
  /// 存本机 localStorage，按摄像头区分，换设备不会串。
  pbMemoryKey() {
    return `mehome.pb.pos.${this.device?.did || ''}`;
  }

  readPbMemory() {
    try {
      const raw = localStorage.getItem(this.pbMemoryKey());
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  savePbMemory() {
    try {
      localStorage.setItem(this.pbMemoryKey(), JSON.stringify({
        day: this.clipDay || '',
        start: this.activeClip?.start || 0,
        top: Math.round(this.pbScroll?.scrollTop || 0),
      }));
    } catch {
      /* 存不进去也不影响回放 */
    }
  }

  /// 回放页里已经画好的封面按段刷新：抓到新的一帧就换掉占位块，不用整页重绘。
  refreshClipThumbs() {
    if (!this.clipsNode) return;
    for (const node of this.clipsNode.querySelectorAll('.pb-thumb[data-key]')) {
      const key = node.dataset.key;
      const url = thumbStore.get(key);
      if (!url || node.querySelector('img')) continue;
      node.querySelector('.pb-glyph')?.remove();
      const img = document.createElement('img');
      img.src = url;
      img.alt = '';
      node.append(img);
    }
  }

  /// 回放走 WebView/MSE 解码，画面就在 <video> 里，可以直接抓一帧当封面。
  /// 只抓用户真的播过的那一小段，不给摄像头额外切流，避免反复重建播放器。
  async captureClipThumbnail(clip, force = false) {
    if (this.destroyed) return;
    const key = thumbKey(this.device.did, this.lens, clip.start);
    if (!force && thumbStore.has(key)) return;
    const video = this.video;
    if (!video) return;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !this.destroyed && this.playbackMode) {
      if (video.readyState >= 2 && video.videoWidth > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (video.readyState < 2 || !video.videoWidth || video.videoHeight <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, 600));
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 360;
      canvas.height = 203;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      // 等比裁切铺满 16:9 封面，4:3 的机型也不变形。
      const scale = Math.max(canvas.width / video.videoWidth, canvas.height / video.videoHeight);
      const width = video.videoWidth * scale;
      const height = video.videoHeight * scale;
      ctx.drawImage(video, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
      rememberThumb(key, canvas.toDataURL('image/jpeg', 0.55));
      this.refreshClipThumbs();
    } catch {
      /* 抓帧失败就继续显示时段占位，不影响回放 */
    }
  }

  /// 下载按钮状态：灰=没选段；蓝=可下载；按下后变成停止方块。
  paintDownload() {
    const node = this.downloadNode;
    if (!node) return;
    node.disabled = !this.downloading && (!this.activeClip || this.thumbBusy);
    node.classList.toggle('on', this.downloading);
    node.innerHTML = this.downloading
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2.4"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4.5v9"/><path d="M8.1 10.1L12 14l3.9-3.9"/><path d="M5.6 16.6v1.9c0 .8.7 1.5 1.5 1.5h9.8c.8 0 1.5-.7 1.5-1.5v-1.9"/></svg>';
    node.setAttribute('aria-label', this.downloading ? '停止下载' : '下载当前回放');
  }

  /// 工具条：左边生成预览，右边显示下载进度或已保存文件名（带分享入口）。
  paintTools() {
    const info = this.toolInfoNode;
    const preview = this.previewNode;
    if (!info || !preview) return;
    preview.disabled = this.downloading || this.thumbBusy;
    preview.textContent = this.thumbBusy ? '生成中…' : '生成预览';
    if (this.downloading) {
      info.textContent = this.downloadProgress >= 1
        ? '正在保存到相册…'
        : `正在下载回放 ${Math.round(this.downloadProgress * 100)}%`;
      info.classList.remove('warn');
    } else if (this.toolError) {
      info.textContent = this.toolError;
      info.classList.add('warn');
    } else if (this.downloadSaved) {
      info.textContent = `已保存 ${this.downloadSaved}`;
    } else {
      info.textContent = '';
      info.classList.remove('warn');
    }
    let share = this.toolsNode.querySelector('.pb-share');
    if (this.downloadSaved && !this.downloading) {
      if (!share) {
        share = document.createElement('button');
        share.type = 'button';
        share.className = 'pb-tool pb-share';
        share.textContent = '分享';
        share.addEventListener('click', (event) => {
          event.stopPropagation();
          event.preventDefault();
          void this.shareSaved();
        });
        this.toolsNode.append(share);
      }
    } else if (share) {
      share.remove();
    }
  }

  async toggleDownload() {
    if (this.downloading) {
      await this.stopDownload();
      return;
    }
    const clip = this.activeClip;
    if (!clip) {
      flash('先在下面点一段录像，再点下载');
      return;
    }
    await this.startDownload(clip);
  }

  /// 下一段：摄像头按分钟切段，本段播完就接着录下一段，才能凑满用户要的这一分钟。
  clipAfter(clip) {
    if (!clip) return undefined;
    const after = this.clipList
      .filter((item) => item.start > clip.start + 5)
      .sort((a, b) => a.start - b.start);
    return after[0];
  }

  /// 下载 = 从头播这一整段，同时让后端把码流直接 remux 成 mp4 落盘。
  /// 和桌面端同一套路：不重新编码，画质无损，也不用在手机上开编码器。
  async startDownload(clip) {
    if (this.downloading || !this.recordHook) return;
    if (this.liveRecording) await this.stopLiveRecord(true);
    if (this.thumbBusy) {
      // 用户明确要下载，自动预览让路，别占着通道让它一直转圈。
      this.thumbBusy = false;
      this.thumbBurst = false;
      await wait(150);
    }
    this.downloading = true;
    const token = (this.downloadToken = (this.downloadToken || 0) + 1);
    const alive = () => this.downloading && this.downloadToken === token;
    this.activeClip = clip;
    this.downloadProgress = 0;
    this.downloadSaved = '';
    this.paintDownload();
    this.paintTools();
    this.toolError = '';
    this.pbNote(`开始下载 start=${clip.start} channel=${clip.channel ?? 0}`);
    try {
      flash(`正在下载 ${clipRange(clip)} 这一段…`);
      await this.startPlayback(clip, 0);
      if (!alive()) return;
      // 录制是后端直接 remux 码流，得起播后等后端真的开始推流，否则录不到关键帧，
      // 停止时后端只能交出空文件，前端就表现为「下载失败」。
      await this.waitFirstFrame(12000);
      if (!alive()) return;
      await wait(600);
      if (!alive()) return;
      const video = this.video;
      if (!video || !video.videoWidth) {
        throw new Error('回放画面还没出图，下载没开始（等画面出来再点一次）');
      }
      this.pbNote(`画面已出图 ${video.videoWidth}x${video.videoHeight}`);
      const file = await this.recordHook(true, {
        width: video?.videoWidth || 0,
        height: video?.videoHeight || 0,
        lensId: this.lens,
      });
      // 后端在「开始录制」这一步只回状态，文件要等停止录制才生成；这里不能因为有文件才继续。
      this.pbNote(`后端已开始录制${file?.fileName ? ` ${file.fileName}` : ''}`);
      if (!alive()) {
        // 起录的同时用户已经点了停止：这里补一次收尾，别让后端录到关墙为止。
        this.pbNote('已取消，立即收尾');
        try {
          await this.recordHook?.(false, {});
        } catch {
          /* 收尾失败也不影响后续重试 */
        }
        return;
      }
      await video?.play?.().catch(() => {});
      // 让 remux 先拿到关键帧再开始计时，成品才不会比预期短一截。
      await wait(1200);
      // 默认下 2 分钟：存储卡按分钟切段，但码流是连续的，一直录到 120 秒为止；
      // 万一摄像头只肯给到本段末尾，就把已经录到的收下，不要判成失败。
      // 用户点的是哪一格就下哪一格：按这一段的真实长度（一般 60 秒）录，
      // 不再固定录 2 分钟——时间越短，中途断流的概率越低，也更快进相册。
      const total = Math.min(90, Math.max(45, Math.ceil(clip.duration || 60)));
      this.downloadStartedAt = Math.floor(Date.now() / 1000);
      const started = Date.now();
      const deadline = started + (total + 20) * 1000;
      // 摄像头一格只有一分钟，而且回放常以快进速度推送，本段很快就播完停流。
      // 只录本段会得到几十秒的短文件，所以在录制不停的前提下自动续播下一段，凑满目标时长。
      let lastPosition = video?.currentTime ?? 0;
      let lastProgressAt = Date.now();
      let continued = 0;
      while (this.downloading && Date.now() < deadline) {
        const seconds = (Date.now() - started) / 1000;
        this.downloadProgress = Math.min(0.999, seconds / total);
        this.paintTools();
        if (this.downloadIssue) {
          this.pbNote(`录制中途中断：${this.downloadIssue}`);
          break;
        }
        if (seconds >= total - 0.8) break;
        const position = video?.currentTime ?? 0;
        if (Math.abs(position - lastPosition) > 0.05) {
          lastPosition = position;
          lastProgressAt = Date.now();
        }
        // 画面停了 3 秒（本段播完或断流）：接着播下一段，录制不中断。
        if (video?.ended || Date.now() - lastProgressAt > 3000) {
          const next = this.clipAfter(this.activeClip);
          if (!next || continued >= 4) {
            this.pbNote(`没有下一段可续播（已续 ${continued} 段）`);
            break;
          }
          continued += 1;
          this.pbNote(`本段结束，续播 start=${next.start}（第 ${continued} 次）`);
          // 先认下这一段，startPlayback 才不会把它当成「换段」而停掉正在进行的下载。
          this.activeClip = next;
          lastProgressAt = Date.now();
          lastPosition = 0;
          await this.startPlayback(next, 0).catch((error) => {
            this.pbNote(`续播失败：${error?.message || error}`);
          });
          continue;
        }
        await wait(300);
      }
    } catch (error) {
      const reason = `${error?.message || error}`;
      this.pbNote(`下载失败：${reason}`);
      this.toolError = `下载失败：${reason}`;
      this.paintTools();
      flash(`下载回放：${reason}`);
    }
    await this.stopDownload();
  }

  async stopDownload() {
    if (!this.downloading) return;
    this.downloading = false;
    // 让还在 await 的旧流程作废，避免「停了又自己开始录」。
    this.downloadToken = (this.downloadToken || 0) + 1;
    this.paintDownload();
    this.paintTools();
    try {
      let file: { fileName?: string } | null | undefined = null;
      try {
        file = await this.recordHook?.(false, {});
      } catch (error) {
        this.pbNote(`结束录制报错：${error?.message || error}`);
      }
      this.downloadSaved = file?.fileName || '';
      if (!this.downloadSaved) {
        // 录制中途会话被重建时后端已经自动收尾落盘，这里按最近录像找回，
        // 免得用户「进度 100% 却没有视频」还要再下一遍。
        let recovered: string | null = null;
        for (let attempt = 0; attempt < 4 && !recovered; attempt += 1) {
          if (attempt > 0) await wait(1500);
          recovered = await invoke<string | null>('mobile_latest_recording', {
            since: this.downloadStartedAt,
          }).catch(() => null);
        }
        if (recovered) {
          this.downloadSaved = recovered;
          this.pbNote(`找回刚录好的文件 ${recovered}`);
        }
      }
      this.pbNote(`结束录制 ${this.downloadSaved || '无文件'}`);
      if (this.downloadSaved) {
        // 下载完直接写系统相册，用户在相册/微信里就能看到，不用再点分享。
        this.gallerySaved = '';
        this.galleryError = '';
        if (this.galleryHook) {
          try {
            this.gallerySaved = (await this.galleryHook(this.downloadSaved)) || '';
          } catch (error) {
            this.galleryError = `${error?.message || error}`;
          }
        }
      }
      if (!this.downloadSaved) {
        this.toolError = '这段没录到画面（摄像头中途断流），请再点一次下载';
        flash('回放没有存下来，请再点一次下载');
      }
      else if (this.gallerySaved) flash(`已存到相册：${this.gallerySaved}`);
      else flash(`回放已下载，但写入相册失败：${this.galleryError || '未知原因'}`);
    } catch (error) {
      const reason = `${error?.message || error}`;
      this.pbNote(`保存回放失败：${reason}`);
      this.toolError = `保存失败：${reason}`;
      flash(`保存回放失败：${reason}`);
    }
    this.paintTools();
  }

  /// 回放倍速：只能在没有录制任务、且回放真的在播时切，否则后端会拒绝。
  async togglePlaybackSpeed() {
    if (!this.playbackSpeedHook) {
      flash('这一路不支持倍速');
      return;
    }
    if (!this.activeClip) {
      flash('先点一段录像开始播放，再切倍速');
      return;
    }
    // 1× → 2× → 3× → 4× 循环。米家命令 0x10f 的 speed 是整数档，设备侧对 2、3 通常接受；
    // 个别固件只认 1 和 4，那时画面速度不会变，提示里已经说明用 4×。
    const speeds = [1, 2, 3, 4];
    const index = speeds.indexOf(this.playbackSpeed || 1);
    const next = speeds[(index < 0 ? 0 : index + 1) % speeds.length];
    try {
      await this.playbackSpeedHook(next);
    } catch (error) {
      flash(`切换倍速失败：${error?.message || error}`);
      return;
    }
    this.playbackSpeed = next;
    if (this.speedNode) this.speedNode.textContent = `${next}×`;
    if (next === 1) flash('恢复 1× 正常速度');
    else if (next === 4) flash('4× 快进播放');
    else flash(`${next}× 播放（部分老机型只认 1× 和 4×，没变化就用 4×）`);
  }

  /// 录制按钮上的状态：没录时是红点，录制中变成计时并整颗按钮变红。
  paintLiveRecord() {
    if (!this.liveRecNode) return;
    const on = this.liveRecording;
    this.liveRecNode.classList.toggle('on', on);
    if (!this.liveRecTimeNode) return;
    const seconds = on ? Math.max(0, Math.floor((Date.now() - this.liveRecordStartedAt) / 1000)) : 0;
    const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    this.liveRecTimeNode.textContent = clock;
  }

  /// 录实时画面：点一下开始，再点一下停止并直接写系统相册。
  async toggleLiveRecord() {
    if (this.playbackMode) {
      flash('回放中不能录直播，先返回直播再录');
      return;
    }
    if (this.liveRecordBusy) return;
    if (this.liveRecording) {
      this.liveRecordBusy = true;
      try {
        await this.stopLiveRecord(true);
      } finally {
        this.liveRecordBusy = false;
      }
      return;
    }
    if (!this.recordHook) {
      flash('这一路还没连上，稍后再试');
      return;
    }
    if (!this.live) {
      flash('画面还没出来，等实时画面出来再录');
      return;
    }
    // 原生 HEVC 时前端拿不到解码尺寸，用画面的宽高比推一个，实际分辨率由码流 SPS 决定。
    const video = this.video;
    let width = video?.videoWidth || 0;
    let height = video?.videoHeight || 0;
    if (width < 16 || height < 16) {
      const aspect = this.aspect && Number.isFinite(this.aspect) ? this.aspect : 16 / 9;
      width = 1920;
      height = Math.max(16, Math.round(1920 / aspect));
    }
    this.liveRecordBusy = true;
    try {
      await this.recordHook(true, { width, height, lensId: this.lens });
    } catch (error) {
      flash(`开始录制失败：${error?.message || error}`);
      return;
    } finally {
      this.liveRecordBusy = false;
    }
    this.liveRecording = true;
    this.liveRecordStartedAt = Date.now();
    this.paintLiveRecord();
    window.clearInterval(this.liveRecordTimer);
    this.liveRecordTimer = window.setInterval(() => this.paintLiveRecord(), 1000);
    flash('开始录制实时画面，再点一次停止');
  }

  /// 停止录制并落盘：后端停止时才生成文件，所以这里要自己按时间找回，
  /// 避免「录了半天相册里却没有」。
  async stopLiveRecord(notify = true) {
    if (!this.liveRecording) return;
    this.liveRecording = false;
    const since = Math.floor(this.liveRecordStartedAt / 1000) - 2;
    window.clearInterval(this.liveRecordTimer);
    this.liveRecordTimer = undefined;
    this.liveRecordStartedAt = 0;
    this.paintLiveRecord();
    let name = '';
    try {
      const file = await this.recordHook?.(false, {});
      name = file?.fileName || '';
      if (!name) {
        for (let attempt = 0; attempt < 3 && !name; attempt += 1) {
          if (attempt > 0) await wait(1200);
          name = (await invoke<string | null>('mobile_latest_recording', { since }).catch(() => null)) || '';
        }
      }
    } catch (error) {
      flash(`停止录制失败：${error?.message || error}`);
      return;
    }
    if (!name) {
      flash('这段没录到画面，相册里不会有文件');
      return;
    }
    let saved = '';
    try {
      saved = (await this.galleryHook?.(name)) || '';
    } catch (error) {
      flash(`录像已保存，但写相册失败：${error?.message || error}`);
      return;
    }
    if (notify) flash(saved ? `已存到相册：${saved}` : '录像已保存，但相册没写进去');
  }

  async shareSaved() {
    if (!this.downloadSaved) return;
    try {
      await this.shareHook?.(this.downloadSaved);
    } catch (error) {
      flash(`分享失败：${error?.message || error}`);
    }
  }

  async waitFirstFrame(timeout) {
    const video = this.video;
    if (!video) return;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && !this.destroyed) {
      if (video.readyState >= 2 && video.videoWidth > 0) return;
      await wait(120);
    }
  }

  /// 给当前屏幕里还没有封面的片段各抓一张预览。
  /// 存储卡录像没有服务端缩略图，只能逐段起播抓帧：一次只做一屏、串行进行，
  /// 中途用户点别的片段或开始下载就让位，避免两路切流撞在一起。
  async generateThumbs(auto = false) {
    if (this.thumbBusy || this.downloading) return;
    const pending = this.visibleClips().filter(
      (clip) => !thumbStore.has(thumbKey(this.device.did, this.lens, clip.start)),
    );
    if (!pending.length) {
      // 自动模式是后台补图，没有可补的就安静收工，不打扰用户。
      if (!auto) flash('当前屏幕的片段都有预览了');
      return;
    }
    const resume = this.playbackMode ? this.activeClip : undefined;
    this.thumbBusy = true;
    this.thumbBurst = true;
    this.thumbDriving = true;
    if (auto) this.pbNote(`自动生成预览 ${pending.length} 段`);
    this.paintTools();
    this.paintDownload();
    let done = 0;
    try {
      for (const clip of pending) {
        if (this.destroyed || this.downloading || !this.thumbBusy) break;
        await this.startPlayback(clip, 0, true);
        await this.waitFirstFrame(6000);
        await this.captureClipThumbnail(clip, true);
        done += 1;
        if (!auto) flash(`正在生成预览 ${done}/${pending.length}`);
        this.paintTools();
      }
    } catch (error) {
      flash(`生成预览：${error?.message || error}`);
    } finally {
      const interrupted = this.thumbInterrupted;
      this.thumbInterrupted = false;
      this.thumbBusy = false;
      this.thumbBurst = false;
      this.thumbDriving = false;
      this.paintTools();
      this.paintDownload();
      if (this.downloading) return;
      // 用户已经自己点了片段：既别抢回原来的段，也别把回放关掉退回直播。
      if (interrupted) {
        this.pbNote('自动预览已让位给用户选择');
        return;
      }
      if (resume && this.playbackMode) void this.startPlayback(resume, 0, true);
      else if (this.playbackMode) void this.togglePlayback();
    }
  }

  /// 自动补预览：进入回放页、切换日期、往下滚到新片段时，等 0.6 秒没有新动作
  /// 就给当前屏幕里还没封面的片段各抓一张，用户不用再点「生成预览」。
  scheduleAutoThumbs() {
    if (!this.playbackSupported || this.destroyed) return;
    if (this.autoThumbTimer) clearTimeout(this.autoThumbTimer);
    this.autoThumbTimer = window.setTimeout(() => {
      this.autoThumbTimer = 0;
      void this.autoThumbs();
    }, 600);
  }

  async autoThumbs() {
    if (this.destroyed || this.downloading || this.thumbBusy) return;
    if (Date.now() < (this.thumbSuppressUntil || 0)) return;
    if (!this.clipsNode || !this.clipsNode.isConnected) return;
    const pending = this.visibleClips().filter(
      (clip) => !thumbStore.has(thumbKey(this.device.did, this.lens, clip.start)),
    );
    if (!pending.length) return;
    await this.generateThumbs(true);
  }

  /// 网格里当前滚动到屏幕内的片段（最多 8 个），用于「生成预览」。
  visibleClips() {
    const scroll = this.clipsNode?.querySelector('.pb-scroll');
    if (!scroll) return [];
    const view = scroll.getBoundingClientRect();
    const out = [];
    for (const entry of this.gridEntries) {
      const rect = entry.card.getBoundingClientRect();
      if (rect.bottom > view.top + 6 && rect.top < view.bottom - 6) out.push(entry.clip);
    }
    return out.slice(0, 8);
  }

  /// 回放面板的顶边贴着画面底边：按 video 元素的真实位置写 CSS 变量。
  syncPlaybackTop() {
    const video = this.video;
    if (!video || !this.root) return;
    const rect = video.getBoundingClientRect();
    const base = this.root.getBoundingClientRect();
    if (!rect.height || !base.height) return;
    const top = Math.round(rect.bottom - base.top);
    if (top <= 0) return;
    this.root.style.setProperty('--pb-top', `${top}px`);
  }

  pbNote(text) {
    const stamp = new Date().toTimeString().slice(0, 8);
    this.pbLog.push(`${stamp} ${text}`);
    if (this.pbLog.length > 120) this.pbLog.shift();
  }

  pbDiagnostics() {
    const head = `版本=${APP_VERSION}\n摄像头 ${this.device?.name || ''} / ${this.device?.did || ''}\n播放支持=${this.playbackSupported} 回放模式=${this.playbackMode} 已录制=${this.downloading}`;
    return [head, ...this.pbLog].join('\n');
  }

  async copyDiagnostics() {
    const text = this.pbDiagnostics();
    try {
      await navigator.clipboard.writeText(text);
      flash('回放诊断日志已复制，可以直接粘出来');
    } catch {
      window.alert(text);
    }
  }

  async startPlayback(clip, offset = 0, fromThumbs = false) {
    if (!this.playHook) return;
    if (this.thumbBusy && !fromThumbs) {
      // 用户自己点了别的段：先把自动生成预览停掉，别两边抢同一路码流。
      // 以前这里只认 thumbDriving，自动预览驱动时用户点击完全插不进来，
      // 两边轮着起播，画面就一直在“正在载入录像”。
      this.thumbBusy = false;
      this.thumbBurst = false;
      this.thumbDriving = false;
      this.thumbInterrupted = true;
      this.paintTools();
      this.paintDownload();
    }
    if (!fromThumbs) this.thumbSuppressUntil = Date.now() + 20000;
    this.pbNote(`点片段 start=${clip.start} channel=${clip.channel ?? 0} dur=${clip.duration} offset=${offset}`);
    this.toolError = '';
    // 换到别的片段就把没结束的下载收尾，否则录的是半截另一段。
    if (this.downloading && clip !== this.activeClip) await this.stopDownload();
    this.activeClip = clip;
    this.savePbMemory();
    this.paintDownload();
    // 点选录像后先清掉旧直播缓冲并切到回放状态；否则新录像分片到达前，
    // 界面会一直停在上一段直播最后一帧，看起来像“点了没反应”。
    this.playbackMode = true;
    // 回放页是整屏盖层，会盖住画面；播放时把面板压到视频下面，画面才看得见。
    // 顶部位置按画面真实底边算：不同机型/画幅下 16:9 的假设会差几十像素，
    // 差一点就会压住画面底部。
    this.root.classList.add('playing');
    this.syncPlaybackTop();
    // 转屏/系统栏变化会改画面高度，面板要跟着重新贴边。
    if (!this.onViewportChange) {
      this.onViewportChange = () => {
        if (this.root.classList.contains('playing')) this.syncPlaybackTop();
      };
      window.addEventListener('resize', this.onViewportChange);
    }
    this.queue = [];
    this.pendingRebuild = false;
    this.waitingKeyframe = true;
    this.waitingKeyframeSince = Date.now();
    this.playbackFrameBase = this.frameSeq || 0;
    // 回放画面仍由 WebView/MSE 渲染；先把原生实时层藏掉，避免盖住回放。
    if (nativeHevc) this.hideNative();
    this.setState('waiting-frame', '正在载入录像…');
    // 先发命令前就销毁旧直播播放器；即使命令失败，也不会继续保留旧直播画面。
    this.rebuildPlayer(true);
    try {
      try {
        await this.playHook(clip, offset);
      } catch (error) {
        const reason = `${error?.message || error}`;
        // 连点两段时后端还在等上一项的确认，稍等一下重发即可，不必让用户看到报错。
        if (/正在等待上一项操作确认/.test(reason)) {
          this.pbNote('上一项操作还没确认，600ms 后重发');
          await wait(600);
          await this.playHook(clip, offset);
        } else if (/索引|播放位置无效/.test(reason)) {
          // 前端按天缓存片段、后端只保留一份索引：切过日期或通道重建过之后，
          // 这段就匹配不上。先重新拉一次索引（后端会重填），再试一次。
          this.pbNote(`索引不匹配，刷新索引后重试：${reason}`);
          const clips = await this.playbackHook?.();
          if (clips?.length && !this.clipsNode?.classList.contains('hidden')) this.renderClips(clips);
          await this.playHook(clip, offset);
        } else {
          throw error;
        }
      }
      this.pbNote('回放命令已下发');
      // 换片段等于重新开一路回放码流，后端速度默认回到 1×；用户上一段选的倍速要续到新会话上，
      // 否则每切一段都得重新点一次倍速（1.3.66 的实测反馈）。稍微等一下，别和起播命令抢确认。
      const keepSpeed = this.playbackSpeed || 1;
      if (keepSpeed !== 1 && this.playbackSpeedHook) {
        const target = clip;
        window.setTimeout(() => {
          if (this.destroyed || !this.playbackMode || this.activeClip !== target) return;
          void this.playbackSpeedHook
            ?.(keepSpeed)
            .catch((error) => this.pbNote(`续用 ${keepSpeed}× 失败：${error?.message || error}`));
        }, 450);
      }
      // 画面出第一帧后抓一张当这段的封面，回放网格下次就能显示缩略图。
      void this.captureClipThumbnail(clip);
      this.setRecLabel('直播', '点一下回到实时画面');
      this.recNode?.classList.add('on');
      // 面板保持打开：回放中可以直接点另一段换时间，不必先退出回放。
      this.clipsNode.classList.remove('hidden');
      this.syncPlaybackTop();
      window.setTimeout(() => this.syncPlaybackTop(), 180);
      window.setTimeout(() => this.syncPlaybackTop(), 600);
      // 回放是摄像头重新开一路码流，声音得在新码流上重新挂一次，
      // 否则按钮是开着的、回放却一直没声。
      if (!this.audioMuted) {
        this.audioCodec = undefined;
        this.audioRate = 0;
        this.audioNext = 0;
        this.audioHook?.(false);
        window.setTimeout(() => this.audioHook?.(true), 350);
      }
      window.clearTimeout(this.playbackRebuildTimer);
      const frameBase = this.playbackFrameBase;
      this.playbackRebuildTimer = window.setTimeout(() => {
        if (this.destroyed || !this.playbackMode || this.live) return;
        // 10 秒这一路连一帧都没来，说明回放没起来：必须给一个明确出口，
        // 不能让它永远停在“正在载入录像”。
        if ((this.frameSeq || 0) <= frameBase) this.showRetry('回放没有出画面，点重试');
      }, 10000);
    } catch (error) {
      const reason = `${error?.message || error}`;
      this.pbNote(`回放失败：${reason}`);
      this.toolError = `回放失败：${reason}`;
      this.paintTools();
      flash(`回放失败：${reason}`);
      this.setState('error', `回放失败：${reason}`);
    }
  }

  /// 全屏：优先用系统全屏 API；WebView 不支持时用 CSS 剧场模式兜底，
  /// 保证按一下一定铺满，再按一下退出。
  async toggleFullscreen() {
    if (this.root.classList.contains('theater')) {
      await this.exitTheater();
      return;
    }
    await this.enterTheater();
  }

  /// 进入全屏：画面默认完整显示，顶栏常驻退出键，底部控制区独占一行，
  /// 所有控件都在视频矩形之外，避免被原生 HEVC 层挡住或被系统栏吃掉。
  async enterTheater() {
    const root = this.root;
    this.theaterHidden = false;
    root.classList.remove('chrome-hidden');
    root.classList.add('theater');
    root.classList.toggle('fill-cover', this.theaterFill === 'cover');
    document.body.classList.add('theater-on');
    // 让原生返回键优先退出全屏，而不是直接退出应用。
    window.__miHomeTheater = true;
    window.__miHomeExitTheater = () => {
      void this.exitTheater();
    };
    theaterExitHook = () => {
      void this.exitTheater();
    };
    this.fullNode?.classList.add('on');
    if (this.fillNode) this.fillNode.textContent = this.theaterFill === 'cover' ? '铺满' : '完整';
    void invoke('mobile_set_orientation', { landscape: true }).catch((error) => {
      flash(`横屏切换失败：${error?.message || error}`);
    });
    try {
      if (!document.fullscreenElement && root.requestFullscreen) {
        await root.requestFullscreen();
      }
    } catch {
      /* WebView 不支持元素全屏，CSS 已经铺满 */
    }
    try {
      if (screen.orientation && screen.orientation.lock) {
        await screen.orientation.lock('landscape');
      }
    } catch {
      /* 不支持横屏锁定时保持竖屏铺满 */
    }
    // 放大页一直是 WebView 解码（原生层已藏起来），全屏沿用同一条渲染路径，
    // 不再把原生层叫回来，免得原生画面和 MSE 画面叠在一起重影。
    this.reflowTheater();
  }

  /// 从放大页收回监控墙。回放中先退出回放（切回直播），
  /// 不然面板关掉了码流还在回放，直播不会自己回来。
  collapseTile() {
    const root = this.root;
    // 录制键只在放大页看得到，收起时先收尾，否则用户没法停。
    if (this.liveRecording) void this.stopLiveRecord(true);
    if (this.playbackMode) void this.togglePlayback();
    root.classList.remove('expanded', 'theater', 'chrome-hidden', 'fill-cover');
    document.body.classList.remove('tile-open', 'theater-on');
    window.__miHomeTheater = false;
    this.paintPad();
    if (nativeHevc && this.live) this.showNative();
  }

  async exitTheater() {
    const root = this.root;
    if (!root.classList.contains('theater')) return;
    this.theaterHidden = false;
    root.classList.remove('theater', 'chrome-hidden', 'fill-cover');
    document.body.classList.remove('theater-on');
    window.__miHomeTheater = false;
    window.__miHomeExitTheater = undefined;
    theaterExitHook = undefined;
    this.fullNode?.classList.remove('on');
    void invoke('mobile_set_orientation', { landscape: false }).catch(() => {});
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
    } catch {
      /* 已经退出 */
    }
    try {
      if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock();
    } catch {
      /* 忽略 */
    }
    // 回到放大页：原生层保持放大页原有的隐藏策略，这里只重新贴一次尺寸。
    this.reflowTheater();
  }

  toggleTheaterFill() {
    this.theaterFill = this.theaterFill === 'cover' ? 'contain' : 'cover';
    this.root.classList.toggle('fill-cover', this.theaterFill === 'cover');
    if (this.fillNode) this.fillNode.textContent = this.theaterFill === 'cover' ? '铺满' : '完整';
    if (nativeHevc && this.nativeVisible) this.updateNativeBounds(true);
  }

  /// 横竖屏切换、控制层显隐后，视频区尺寸会变，原生层要跟着重贴一次。
  reflowTheater() {
    const apply = () => {
      if (this.destroyed || !this.root.classList.contains('theater')) return;
      if (nativeHevc && this.nativeVisible) this.updateNativeBounds(true);
    };
    apply();
    window.setTimeout(apply, 120);
    window.setTimeout(apply, 380);
  }

  /// 放大页 / 全屏的画面缩放：双指捏合、单指拖动、点顶栏倍数键循环。
  applyZoom() {
    const video = this.video;
    if (!video) return;
    const scale = this.zoom || 1;
    // 硬解 HEVC 的画面挂在原生层上，CSS transform 压不到它，缩放参数改由 updateNativeBounds 交给原生。
    // 这里必须清掉 video 自己的 transform：它一旦被放大，getBoundingClientRect() 返回的就是放大后的
    // 尺寸，原生裁切框会跟着撑大，画面就溢出到工具行和下面的卡片上（1.3.66 的实测 bug）。
    // 两条路都要给：网页渲染（回放/软解）靠这里的 transform；硬解画面挂在原生层上，
    // CSS 压不到它，靠 updateNativeBounds 把倍数传过去。只给原生那条路的话，
    // 一旦原生层没跟上，用户看到的就是「完全不能缩放」。
    if (scale <= 1.001 && !this.zoomX && !this.zoomY) {
      video.style.transform = '';
    } else {
      video.style.transformOrigin = 'center center';
      video.style.transform = `translate(${this.zoomX}px, ${this.zoomY}px) scale(${scale})`;
    }
    if (nativeHevc) this.updateNativeBounds(this.nativeVisible);
  }

  /// 平移不要拖出画面边界，否则放大后一拖就跑成黑屏。
  clampPan() {
    const width = this.video?.clientWidth || 0;
    const height = this.video?.clientHeight || 0;
    const maxX = Math.max(0, ((this.zoom || 1) - 1) * width / 2);
    const maxY = Math.max(0, ((this.zoom || 1) - 1) * height / 2);
    this.zoomX = Math.min(maxX, Math.max(-maxX, this.zoomX || 0));
    this.zoomY = Math.min(maxY, Math.max(-maxY, this.zoomY || 0));
  }

  resetZoom() {
    this.zoom = 1;
    this.zoomX = 0;
    this.zoomY = 0;
    this.pinchStart = 0;
    this.pinchBase = 1;
    this.dragStartX = 0;
    this.dragStartY = 0;
    this.applyZoom();
  }

  cycleQuality() {
    if (!this.qualities.length || !this.qualityHook) return;
    const index = this.qualities.findIndex((item) => item.id === this.currentQualityId);
    const next = this.qualities[(index + 1) % this.qualities.length];
    this.currentQualityId = next.id;
    if (this.hdNode) this.hdNode.textContent = next.label || next.id;
    this.setQualityLabel(next.label || next.id);
    this.qualityHook(next.id);
  }

  toggleTalk() {
    if (!this.talkSupported) return;
    if (!this.talkHook) return;
    this.talking = !this.talking;
    if (this.micNode) this.micNode.classList.toggle('on', this.talking);
    this.talkHook(this.talking);
    this.applyTalkAudio();
  }

  stopTalk() {
    if (!this.talking) return;
    this.talking = false;
    if (this.micNode) this.micNode.classList.remove('on');
    if (this.talkHook) this.talkHook(false);
    this.applyTalkAudio();
  }

  /// 对讲是半双工：按住说话时关掉本机喇叭，避免现场声音再次被麦克风收进去形成回音。
  /// echoMuted 由整墙统一控制，避免一格格子分别静音时其他格子的声音继续从喇叭放出来。
  applyTalkAudio() {
    if (!this.audioGain) return;
    this.audioGain.gain.value = this.talking || this.audioMuted || this.echoMuted ? 0 : 1;
  }

  setEchoMuted(enabled) {
    this.echoMuted = Boolean(enabled);
    this.applyTalkAudio();
  }

  restart() {
    this.queue = [];
    try {
      this.player.unload();
      this.player.load();
    } catch {
      /* 播放器已经释放 */
    }
  }

  toggleAudio() {
    if (!this.listenSupported) return;
    this.audioMuted = !this.audioMuted;
    this.audioNext = 0;
    this.audioPackets = 0;
    this.audioCodec = undefined;
    this.audioRate = 0;
    if (!this.audioMuted) {
      this.ensureAudio();
      this.hooks.hint('正在打开现场声音…');
    } else if (this.audioGain) {
      // 关闭时立刻把扬声器输出压到 0，不等待下一包音频。
      this.audioGain.gain.value = 0;
    }
    this.paintSound();
    this.applyTalkAudio();
    if (this.audioHook) this.audioHook(!this.audioMuted);
  }

  /// 顶部条上的声音状态：显示后端推下来的真实编码，便于确认音频到底有没有到。
  paintClipSound(node) {
    if (!node) return;
    node.classList.toggle('on', !this.audioMuted);
    node.setAttribute('aria-label', this.audioMuted ? '打开声音' : '关闭声音');
  }

  paintSound() {
    if (!this.soundNode) return;
    this.soundNode.classList.toggle('on', !this.audioMuted);
    this.soundNode.setAttribute('aria-label', this.audioMuted ? '打开声音' : '关闭声音');
    this.paintClipSound(this.clipSoundNode);
    if (!this.vuNode) return;
    if (this.audioMuted) {
      this.vuNode.classList.add('hidden');
      return;
    }
    this.vuNode.classList.remove('hidden');
    const now = Date.now();
    if (now - (this.vuPaintAt || 0) < 150) return;
    this.vuPaintAt = now;
    const codec = this.audioCodec;
    const rate = this.audioRate ? `${Math.round(this.audioRate / 1000)}k` : '';
    this.vuText.textContent = codec ? `${rate}${codec === 'opus' ? ' opus' : ''}` : '无音';
    this.vuBar.style.width = `${Math.round(this.audioLevel * 100)}%`;
  }

  ensureAudio() {
    if (this.audioCtx) {
      if (this.audioCtx.state === 'suspended') void this.audioCtx.resume();
      return;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) {
      this.hooks.hint('此手机浏览器不支持音频播放');
      return;
    }
    this.audioCtx = new Ctx();
    this.audioGain = this.audioCtx.createGain();
    this.applyTalkAudio();
    this.audioGain.connect(this.audioCtx.destination);
    this.audioNext = 0;
    if (this.audioCtx.state === 'suspended') void this.audioCtx.resume();
  }

  /// 统一的 PCM 排程：8k/16k/48k 都交给 AudioContext 重采样。
  playPcm(pcm, rate) {
    if (!this.audioCtx || !pcm || !pcm.length) return;
    const ctx = this.audioCtx;
    if (ctx.state === 'suspended') void ctx.resume();
    let peak = 0;
    for (let i = 0; i < pcm.length; i += 8) {
      const value = Math.abs(pcm[i]);
      if (value > peak) peak = value;
    }
    this.audioLevel = Math.max(this.audioLevel * 0.7, Math.min(1, peak * 1.6));
    const buffer = ctx.createBuffer(1, pcm.length, rate || 8000);
    buffer.copyToChannel(pcm, 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.audioGain);
    const now = ctx.currentTime;
    // 留一点抖动缓冲，避免每个包都从“现在”开始导致断音和咔哒声。
    if (this.audioNext < now + 0.05) this.audioNext = now + 0.1;
    else if (this.audioNext > now + 0.8) this.audioNext = now + 0.1;
    source.start(this.audioNext);
    this.audioNext += buffer.duration;
  }

  /// 新版摄像头用 Opus，浏览器只有 WebCodecs 能解；没有就明确告诉用户。
  ensureOpus() {
    if (this.opusBroken) return undefined;
    if (this.opusDecoder) return this.opusDecoder;
    const Decoder = window.AudioDecoder;
    if (!Decoder) {
      this.opusBroken = true;
      return undefined;
    }
    const head = new Uint8Array(19);
    head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // OpusHead
    head[8] = 1;
    head[9] = 1;
    const view = new DataView(head.buffer);
    view.setUint16(10, 0, true);
    view.setUint32(12, 48000, true);
    view.setUint16(16, 0, true);
    head[18] = 0;
    const decoder = new Decoder({
      output: (data) => {
        try {
          const pcm = new Float32Array(data.numberOfFrames);
          data.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
          this.playPcm(pcm, data.sampleRate || 48000);
        } catch {
          /* 单帧解码失败不影响后续 */
        } finally {
          data.close();
        }
      },
      error: () => {
        this.opusBroken = true;
      },
    });
    decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1, description: head });
    this.opusDecoder = decoder;
    this.opusTs = 0;
    return decoder;
  }

  pushAudio(event, bytes) {
    if (this.audioMuted || !bytes.length) return;
    // 默认未静音时 AudioContext 还没建；音频包到达时先补建并恢复，否则整路音频会被静默丢弃。
    if (!this.audioCtx) this.ensureAudio();
    if (!this.audioCtx) return;
    const codec = normalizeCodec(event.codec);
    this.audioPackets += 1;
    this.audioCodec = codec || 'unknown';
    this.audioRate = event.sampleRate || 0;
    if (codec === 'opus') {
      const decoder = this.ensureOpus();
      if (decoder && decoder.state === 'configured') {
        try {
          decoder.decode(
            new EncodedAudioChunk({
              type: 'key',
              timestamp: this.opusTs,
              duration: 20000,
              data: bytes,
            }),
          );
          this.opusTs += 20000;
        } catch {
          this.opusBroken = true;
        }
      }
      this.paintSound();
      return;
    }
    const pcm = decodeAudio(codec, bytes);
    if (pcm && pcm.length) this.playPcm(pcm, event.sampleRate || 8000);
    this.paintSound();
  }

  destroy() {
    this.destroyed = true;
    // 格子被移除时（切家庭、换分屏档位、断线重建）一定要把全屏状态一起收掉，
    // 否则页面会留在 theater-on 里，顶栏和底栏都看不见。
    if (this.root?.classList.contains('theater')) {
      this.root.classList.remove('theater', 'chrome-hidden', 'fill-cover');
      document.body.classList.remove('theater-on');
      window.__miHomeTheater = false;
      theaterExitHook = undefined;
    }
    if (nativeHevc) {
      void invoke('mobile_native_close', { id: this.nativeId }).catch(() => {});
    }
    this.queue = [];
    window.clearTimeout(this.playbackRebuildTimer);
    if (this.opusDecoder) {
      try {
        this.opusDecoder.close();
      } catch {
        /* 已经释放 */
      }
      this.opusDecoder = null;
    }
    if (this.audioCtx) {
      try {
        void this.audioCtx.close();
      } catch {
        /* 已经关掉的音频上下文不再处理 */
      }
      this.audioCtx = null;
    }
    try {
      if (this.player) {
        this.player.pause();
        this.player.unload();
        this.player.detachMediaElement();
        this.player.destroy();
      }
    } catch {
      /* 已经释放过的播放器不再二次处理 */
    }
    this.player = undefined;
  }

  diag() {
    const video = this.video;
    let buffered = 0;
    try {
      if (video && video.buffered && video.buffered.length) {
        buffered = video.buffered.end(video.buffered.length - 1) - video.buffered.start(0);
      }
    } catch {
      /* 老 WebView 的 buffered 可能不可读 */
    }
    const mediaError = video?.error ? `m${video.error.code}` : '';
    return [
      (this.device?.name || this.device?.did || '?') + (this.lens ? '/副摄' : ''),
      `st=${this.stateName || '-'}`,
      `codec=${this.codecName || '-'}`,
      `f=${this.frameCount}`,
      `v=${video?.readyState ?? '-'}`,
      `${video?.videoWidth || 0}x${video?.videoHeight || 0}`,
      `buf=${buffered.toFixed(1)}`,
      video?.paused ? 'paused' : 'play',
      `err=${this.mediaError || this.playError || mediaError || '-'}`,
    ].join(' ');
  }
}

class Wall {
  constructor(hooks) {
    this.hooks = hooks;
    this.tiles = new Map();
    this.timer = undefined;
    this.paused = false;
    this.epoch = 0;
    this.failures = 0;
    this.retries = new Map();
    // 某一路放弃自动重连后记在这里，只有用户点格子里的“重试”才清除。
    this.retryStopped = new Set();
    this.retryBusy = new Set();
    this.retryTimers = new Map();
    this.manualRetryPending = new Set();
    // 连续点清晰度时不要并发发多条命令：只保留最后一次，避免摄像头
    // 连续换流、前端连续重建 MSE，最后卡死在某一帧。
    this.qualityBusy = new Set();
    this.qualityPending = new Map();
    // 当前正在对讲的摄像头。对讲是整机半双工：任何一路开麦时，所有格子的
    // 现场声音都要静音，否则其他格子的喇叭声会被手机麦克风收进去形成回音。
    this.talkDid = undefined;
    // 对讲代次：开麦要等 getUserMedia 授权，期间用户可能已经关掉对讲/切墙/登出，
    // 回来时必须复检代次，否则界面显示已关、麦克风还在采音往摄像头发（审查报告 S8）。
    this.talkEpoch = 0;
    // 横竖屏旋转或分屏区域变化时，按当前宽高重新计算完整模式的格子尺寸。
    window.addEventListener('resize', () => this.layoutTiles());
    this.diagNode = document.getElementById('diag');
    this.diagVisible = false;
    this.diagTaps = 0;
    this.diagTapTimer = 0;
    const title = document.querySelector('.top-row h1');
    title?.addEventListener('click', () => {
      this.diagTaps += 1;
      window.clearTimeout(this.diagTapTimer);
      this.diagTapTimer = window.setTimeout(() => {
        this.diagTaps = 0;
      }, 1500);
      if (this.diagTaps < 5) return;
      this.diagTaps = 0;
      this.diagVisible = !this.diagVisible;
      this.diagNode?.classList.toggle('hidden', !this.diagVisible);
      this.paintDiag();
    });
    window.setInterval(() => this.paintDiag(), 1000);
  }

  paintDiag() {
    if (!this.diagVisible || !this.diagNode) return;
    let mse = false;
    let avc = false;
    let hevc = false;
    try {
      mse = typeof MediaSource !== 'undefined';
      if (mse) {
        avc = MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"');
        hevc = MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"');
      }
    } catch {
      /* 只用于诊断 */
    }
    const ua = navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] || navigator.userAgent;
    const lines = [`${ua} MSE=${mse} avc=${avc} hevc=${hevc}`];
    for (const tile of this.tiles.values()) lines.push(tile.diag());
    this.diagNode.textContent = lines.join('\n');
  }

  layoutTiles() {
    const grid = this.hooks.grid;
    const tiles = [...this.tiles.values()];
    if (!grid) return;
    if (wallFill === 'contain') {
      this.layoutFitTiles(grid, tiles);
    } else {
      this.layoutCoverTiles(grid, tiles);
    }
    if (nativeHevc) {
      requestAnimationFrame(() => {
        for (const tile of tiles) {
          if (tile.nativeVisible) tile.updateNativeBounds(true);
        }
      });
    }
  }

  /// 铺满模式：保留分屏档位的固定行列，画面 cover 裁边填满每格。
  layoutCoverTiles(grid, tiles) {
    const { columns, rows } = monitorPresetGrid(wallPreset);
    grid.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
    grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
    for (const tile of tiles) {
      tile.root.style.removeProperty('--tile-w');
      tile.root.style.removeProperty('--tile-h');
      tile.root.style.height = '';
    }
  }

  /// 完整模式：格子宽度/高度按摄像头画面真实比例算出来，整幅画面完整显示。
  /// 同时根据可用区域试算列数，让画面尽可能大（竖屏手机看少量宽屏摄像头时
  /// 自动排成 2 列，而不是死守 3 列把每路挤成一小条）。格子不再是固定均分
  /// 高度，所以视频上下不会再有黑边；剩余空间由整个网格居中留白。
  layoutFitTiles(grid, tiles) {
    grid.style.gridTemplateColumns = '';
    grid.style.gridTemplateRows = '';
    if (!tiles.length) return;
    const width = Math.floor(grid.clientWidth);
    const height = Math.floor(grid.clientHeight);
    if (width <= 0 || height <= 0) {
      // 还没完成布局时先给个默认宽度，拿到真实尺寸后会再排一次。
      for (const tile of tiles) {
        tile.root.style.setProperty('--tile-w', `${Math.max(1, Math.floor((width || 360) / 3))}px`);
        tile.root.style.setProperty('--tile-h', `${Math.max(1, Math.floor((width || 360) / 3 / tile.aspect))}px`);
      }
      return;
    }
    const gap = 2;
    const count = tiles.length;
    // 以最高（最窄比例）的一路估算每行高度，保证整组格子能完整放进容器。
    const minAspect = Math.min(...tiles.map((tile) => tile.aspect || 16 / 9));
    let best = null;
    for (let cols = 1; cols <= count; cols += 1) {
      const rows = Math.ceil(count / cols);
      const cellWidth = Math.floor((width - (cols - 1) * gap) / cols);
      const cellHeight = Math.floor((height - (rows - 1) * gap) / rows);
      if (cellWidth <= 0 || cellHeight <= 0) continue;
      const byWidth = cellWidth;
      const byHeight = Math.floor(cellHeight * minAspect);
      const tileWidth = Math.max(1, Math.min(byWidth, byHeight));
      const tileHeight = Math.max(1, Math.floor(tileWidth / minAspect));
      const area = tileWidth * tileHeight;
      // 近似面积时偏向更能铺满宽度的排法，避免 4 路选成 1×4 细长一列。
      const coverage = Math.min(1, (tileWidth * cols) / width);
      const score = area * (0.85 + 0.15 * coverage);
      if (!best || score > best.score + 0.5) {
        best = { tileWidth, tileHeight, score };
      }
    }
    if (!best) return;
    for (const tile of tiles) {
      const aspect = tile.aspect || 16 / 9;
      const tileWidth = best.tileWidth;
      const tileHeight = Math.max(1, Math.floor(tileWidth / aspect));
      tile.root.style.setProperty('--tile-w', `${tileWidth}px`);
      tile.root.style.setProperty('--tile-h', `${tileHeight}px`);
    }
  }

  async open(homeId, devices) {
    // 调用方已经 wall.close() 并挂好新的格子，这里不能再清一遍，否则格子会被抹掉。
    this.homeId = homeId;
    this.devices = devices;
    this.epoch += 1;
    const epoch = this.epoch;
    const generation = (this.localGeneration = (this.localGeneration || 0) + 1);
    try {
      const id = await invoke('mobile_monitor_create', {
        homeId,
        generation,
        dids: devices.map((device) => device.did),
      });
      if (epoch !== this.epoch) return;
      this.id = id;
      this.generation = generation;
      this.hooks.ready(devices.length);
      this.schedule(0);
    } catch (error) {
      this.hooks.error(error);
      this.hooks.hint('无法建立监控会话，点“重连”重试');
    }
  }

  prepare(devices) {
    this.devices = devices;
  }

  /// 同一台设备可能有多个镜头（双摄），每个镜头单独一格。
  ensureTile(did, lens) {
    const key = `${did}|${lens}`;
    const existing = this.tiles.get(key);
    if (existing) return existing;
    const device = (this.devices || []).find((item) => item.did === did);
    if (!device) return undefined;
    const tile = new Tile(device, lens);
    tile.audioHook = (enabled) => {
      if (!this.id) return;
      invoke('mobile_monitor_listen', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
        did,
        enabled,
      }).catch(() => {});
    };
    tile.qualityHook = (quality) => void this.setQuality(did, quality);
    tile.talkHook = (enabled) => void this.setTalk(did, enabled);
    tile.ptzHook = (direction) => {

      if (!this.id) return;
      invoke('mobile_monitor_ptz', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
        did,
        direction,
      }).catch((error) => this.hooks.hint(`云台：${error?.message || error}`));
    };
    tile.playbackHook = () =>
      this.id
        ? invoke('mobile_recordings', {
            homeId: this.homeId,
            generation: this.generation,
            id: this.id,
            did,
          })
        : Promise.resolve([]);
    tile.playHook = (clip, offset = 0) =>
      this.id
        ? invoke('mobile_playback', {
            homeId: this.homeId,
            generation: this.generation,
            id: this.id,
            did,
            start: clip.start,
            channel: clip.channel ?? 0,
            offset,
          })
        : Promise.reject(new Error('未连接'));
    tile.liveHook = () =>
      this.id
        ? invoke('mobile_live', {
            homeId: this.homeId,
            generation: this.generation,
            id: this.id,
            did,
          })
        : Promise.resolve();
    tile.recordHook = (enabled, extra = {}) =>
      this.id
        ? invoke('mobile_record', {
            homeId: this.homeId,
            generation: this.generation,
            id: this.id,
            did,
            enabled,
            width: extra.width ?? null,
            height: extra.height ?? null,
            lensId: extra.lensId ?? null,
          })
        : Promise.reject(new Error('未连接'));
    tile.shareHook = (fileName) => invoke('mobile_share_recording', { fileName });
    tile.galleryHook = (fileName) => invoke('mobile_save_gallery', { fileName });
    tile.playbackSpeedHook = (speed) =>
      this.id
        ? invoke('mobile_playback_speed', {
            homeId: this.homeId,
            generation: this.generation,
            id: this.id,
            did,
            speed,
          })
        : Promise.reject(new Error('未连接'));
    tile.retryHook = () => this.retryDevice(did, true);
    tile.manualRetryHook = () => this.manualRetry(did);
    tile.onAspectChange = () => this.layoutTiles();
    this.tiles.set(key, tile);
    this.hooks.grid.append(tile.root);
    // 必须先把 video 挂进文档，再创建 MSE 播放器：Android 11 的 WebView 92
    // 在游离节点上 load() 可能永远不进入 playing，界面却是 live（全黑）。
    tile.start();
    requestAnimationFrame(() => this.layoutTiles());
    return tile;
  }

  tilesOf(did) {
    const prefix = `${did}|`;
    const found = [];
    for (const [key, tile] of this.tiles) if (key.startsWith(prefix)) found.push(tile);
    return found;
  }

  async setQuality(did, quality) {
    if (!this.id) return;
    this.qualityPending.set(did, quality);
    if (this.qualityBusy.has(did)) return;
    this.qualityBusy.add(did);
    try {
      while (this.qualityPending.has(did)) {
        const next = this.qualityPending.get(did);
        this.qualityPending.delete(did);
        await invoke('mobile_monitor_quality', {
          homeId: this.homeId,
          generation: this.generation,
          id: this.id,
          did,
          quality: next,
        });
      }
      // 不要在这里定时 rebuildPlayer。摄像头换清晰度后 stream_revision 会变，
      // feed() 会等新流的关键帧到了只重建一次；这里再定时重建会和 feed 的
      // 重建叠在一起，连续切几次分辨率就会把 MSE 播放器卡死在最后一帧。
    } catch (error) {
      this.hooks.hint(`清晰度切换失败：${error?.message || error}`);
    } finally {
      this.qualityBusy.delete(did);
      if (this.qualityPending.has(did)) void this.setQuality(did, this.qualityPending.get(did));
    }
  }

  async setTalk(did, enabled) {
    if (!this.id) return;
    const epoch = (this.talkEpoch += 1);
    const setAllEchoMuted = (muted) => {
      for (const tile of this.tiles.values()) tile.setEchoMuted(muted);
    };
    if (enabled) {
      // 同一时间只允许一路对讲：切换摄像头时先把其他格子的麦克风状态收掉，
      // 再统一静音整墙喇叭，保证半双工。
      this.talkDid = did;
      for (const tile of this.tiles.values()) {
        if (tile.device.did !== did && tile.talking) {
          tile.talking = false;
          tile.micNode?.classList.remove('on');
        }
      }
      setAllEchoMuted(true);
    } else if (this.talkDid === did) {
      this.talkDid = undefined;
      setAllEchoMuted(false);
    }
    try {
      await invoke('mobile_monitor_talk', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
        did,
        enabled,
      });
      if (epoch !== this.talkEpoch) return;
      if (enabled) await this.startMic(did, epoch);
      else this.stopMic();
    } catch (error) {
      this.hooks.hint(`对讲失败：${error?.message || error}`);
      if (this.talkDid === did) {
        this.talkDid = undefined;
        setAllEchoMuted(false);
      }
      for (const tile of this.tilesOf(did)) tile.stopTalk();
    }
  }

  async startMic(did, epoch) {
    const stale = () => epoch !== undefined && (epoch !== this.talkEpoch || this.talkDid !== did);
    this.stopMic();
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('系统未授予麦克风权限，请在设置里允许录音');
      }
      const tile = this.tilesOf(did)[0];
      const talk = tile?.talkFormat;
      const codec = normalizeCodec(talk?.codec || 'pcma');
      const rate = talk?.sampleRate === 16000 ? 16000 : 8000;
      if (!['opus', 'pcma'].includes(codec)) {
        throw new Error('此型号的对讲编码尚未支持。');
      }
      const AudioEncoder = window.AudioEncoder;
      const AudioData = window.AudioData;
      const opusConfig = {
        codec: 'opus',
        sampleRate: rate,
        numberOfChannels: 1,
        bitrate: 48000,
        opus: { frameDuration: 20000, application: 'voip', signal: 'voice', complexity: 10 },
      };
      if (codec === 'opus' && (!AudioEncoder || !AudioData || !(await AudioEncoder.isConfigSupported(opusConfig)).supported)) {
        throw new Error('当前系统不支持此摄像头需要的 Opus 对讲编码。');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          // 浏览器自带降噪/增益会吃掉轻声结尾、放大风扇噪音；这里改为代码内做降噪和电平控制。
          noiseSuppression: false,
          autoGainControl: false,
          sampleRate: 48000,
          sampleSize: 16,
        },
      });
      // 授权回来先看这次对讲是否还算数：不算就立刻释放麦克风，不建采集链路。
      if (stale()) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      if (ctx.state === 'suspended') await ctx.resume();
      const source = ctx.createMediaStreamSource(stream);
      const conditioning = new MicrophoneConditioning(rate);
      const queue = [];
      let sending = false;
      let encoder;
      let samples = 0;
      const enqueue = (bytes) => {
        if (!this.mic) return;
        queue.push(bytesToBase64(bytes));
        if (queue.length > 12) {
          this.stopMic();
          this.hooks.hint('麦克风发送积压，通话已结束。');
          return;
        }
        if (sending) return;
        sending = true;
        void (async () => {
          try {
            while (queue.length) {
              await invoke('mobile_monitor_mic', {
                homeId: this.homeId,
                generation: this.generation,
                id: this.id,
                did,
                packet: queue.shift(),
              });
            }
          } catch {
            /* 发送失败由对讲开关和重试流程兜底。 */
          } finally {
            sending = false;
          }
        })();
      };
      const frames = new CameraMicrophoneFrames(rate, (input) => {
        if (codec === 'pcma') {
          enqueue(encodePcma(input));
          return;
        }
        if ((encoder?.encodeQueueSize ?? 0) > 8) return;
        const frame = new AudioData({
          format: 'f32-planar',
          sampleRate: rate,
          numberOfFrames: input.length,
          numberOfChannels: 1,
          timestamp: Math.round((samples * 1_000_000) / rate),
          data: input,
        });
        samples += input.length;
        try {
          encoder.encode(frame);
        } finally {
          frame.close();
        }
      });
      if (codec === 'opus') {
        encoder = new AudioEncoder({
          output: (packet) => {
            const bytes = new Uint8Array(packet.byteLength);
            packet.copyTo(bytes);
            enqueue(bytes);
          },
          error: (error) => this.hooks.hint(`麦克风编码失败：${error?.message || error}`),
        });
        encoder.configure(opusConfig);
      }
      const processor = ctx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0);
        conditioning.process(input, event.inputBuffer.sampleRate);
        frames.push(input, event.inputBuffer.sampleRate);
      };
      source.connect(processor);
      processor.connect(ctx.destination);
      if (stale()) {
        try {
          processor.disconnect();
          source.disconnect();
          for (const track of stream.getTracks()) track.stop();
          void ctx.close();
        } catch {
          /* 已经关掉了，异常无意义 */
        }
        return;
      }
      this.mic = { stream, ctx, source, processor, encoder, conditioning, frames, queue };
      void invoke('mobile_audio_call', { enabled: true }).catch(() => {});
      this.hooks.hint('对讲已开启，对着手机说话');
    } catch (error) {
      this.hooks.hint(`麦克风不可用：${error?.message || error}`);
      for (const tile of this.tilesOf(did)) tile.stopTalk();
      throw error;
    }
  }

  stopMic() {
    if (!this.mic) return;
    void invoke('mobile_audio_call', { enabled: false }).catch(() => {});
    const mic = this.mic;
    this.mic = undefined;
    mic.queue.length = 0;
    try {
      mic.processor.disconnect();
      mic.source.disconnect();
      if (mic.encoder && mic.encoder.state !== 'closed') mic.encoder.close();
      for (const track of mic.stream.getTracks()) track.stop();
      void mic.ctx.close();
    } catch {
      /* 已经释放 */
    }
  }

  /// 只重连一路，并保证同一路不会有两个 launch 同时跑。
  /// rebuild 只在用户明确点重试/回放切直播兜底时为 true，避免自动重试也反复换播放器。
  retryDevice(did, rebuild = false) {
    // 已经放弃自动重连的这一路，除了用户点格子里的“重试”，任何兜底都不再拉。
    if (this.retryStopped.has(did)) return false;
    const timer = this.retryTimers.get(did);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(did);
    return this.attemptRetry(did, rebuild);
  }

  attemptRetry(did, rebuild) {
    if (!this.id || this.retryBusy.has(did)) return false;
    const epoch = this.epoch;
    this.retryBusy.add(did);
    if (rebuild) {
      // 强制重建前先停喂，避免旧 MSE 把新流的前几帧吃掉/解崩。
      for (const tile of this.tilesOf(did)) tile.feedSuspended = true;
    }
    invoke('mobile_monitor_retry', {
      homeId: this.homeId,
      generation: this.generation,
      id: this.id,
      did,
    })
      .then(() => {
        if (epoch !== this.epoch) return;
        if (rebuild) {
          setTimeout(() => {
            if (epoch !== this.epoch) return;
            for (const tile of this.tilesOf(did)) tile.rebuildPlayer(true);
          }, 1200);
        }
      })
      .catch((error) => {
        if (epoch !== this.epoch) return;
        // 重连命令本身失败时，把这一路停在黑屏 + 重试按钮，不进入无限循环。
        this.manualRetryPending.delete(did);
        this.retryStopped.add(did);
        const text = `重试失败：${error?.message || error}`;
        for (const tile of this.tilesOf(did)) tile.showRetry(text);
      })
      .finally(() => this.retryBusy.delete(did));
    return true;
  }

  /// 用户点了某一格的重试：只清这一路的放弃标记，重新拉取一次。
  manualRetry(did) {
    if (!this.id) return;
    this.retryStopped.delete(did);
    this.manualRetryPending.add(did);
    this.retries.set(did, 0);
    const timer = this.retryTimers.get(did);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(did);
    for (const tile of this.tilesOf(did)) {
      tile.resetRetryState();
      tile.retrying = true;
      tile.setState('connecting', '正在重新连接…');
    }
    if (!this.attemptRetry(did, true)) {
      // 上一轮 launch 还没结束；不要叠加，把界面交回下一次状态刷新。
      this.manualRetryPending.delete(did);
      for (const tile of this.tilesOf(did)) tile.feedSuspended = false;
    } else {
      // 等 1.2 秒后的强制重建换掉旧播放器，期间旧解码器不再接收新帧。
      for (const tile of this.tilesOf(did)) tile.feedSuspended = true;
    }
  }

  /// 自动重试最多 2 次；超过就停在这一路的黑屏上，只留手动“重试”。
  scheduleRetry(did, retryable = true) {
    if (!this.id || this.paused || this.retryStopped.has(did) || this.manualRetryPending.has(did)) return;
    // 轮询每 180ms 都会看到同一个 error；已经有定时器或正在 launch 时不能重复计数。
    if (this.retryTimers.has(did) || this.retryBusy.has(did)) return;
    const count = this.retries.get(did) || 0;
    if (!retryable || count >= 2) {
      this.retryStopped.add(did);
      const text = retryable ? '多次连接失败，点重试' : '这一路暂不可用，点重试';
      for (const tile of this.tilesOf(did)) tile.showRetry(text);
      return;
    }
    this.retries.set(did, count + 1);
    const epoch = this.epoch;
    const timer = this.retryTimers.get(did);
    if (timer) clearTimeout(timer);
    this.retryTimers.set(
      did,
      setTimeout(() => {
        this.retryTimers.delete(did);
        if (epoch !== this.epoch || !this.id || this.paused || this.retryStopped.has(did)) return;
        this.attemptRetry(did, false);
      }, 2500 + count * 3500),
    );
  }

  /// 摄像头重连后监听位会回到默认值，隔几秒重申一次，声音才不会断。
  keepAudio() {
    if (Date.now() - (this.audioPingAt || 0) < 6000) return;
    this.audioPingAt = Date.now();
    const dids = new Set();
    for (const tile of this.tiles.values()) {
      if (!tile.audioMuted && tile.device) dids.add(tile.device.did);
    }
    for (const did of dids) {
      invoke('mobile_monitor_listen', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
        did,
        enabled: true,
      }).catch(() => {});
    }
  }

  schedule(delay) {
    if (this.paused) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.poll(), delay);
  }

  async poll() {
    if (this.paused || !this.id) return;
    const epoch = this.epoch;
    try {
      const rows = await invoke('mobile_monitor_read', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
      });
      if (epoch !== this.epoch) return;
      this.failures = 0;
      for (const row of rows) {
        for (const event of row.events || []) {
          const tile = this.ensureTile(row.did, event.lensId ?? 0);
          if (!tile || !event.data) continue;
          try {
            if (event.state === 'audio') tile.pushAudio(event, new Uint8Array(base64ToBuffer(event.data)));
            else tile.feed(base64ToBuffer(event.data), event.streamRevision, event.keyframe, event.codec);
          } catch {
            /* 单帧损坏不影响整墙 */
          }
        }
        if (row.qualities && row.qualities.length) {
          // 只要两档：流畅（最低）和最高画质，避免中间档来回切。
          const list = row.qualities;
          const wanted = list.length > 2 ? [list[0], list[list.length - 1]] : list;
          for (const tile of this.tilesOf(row.did)) tile.setQualities(wanted);
        }
        if (row.features) {
          for (const tile of this.tilesOf(row.did)) tile.setFeatures(row.features);
        }
        // 录制写入的告警单独走一条通道：既不污染播放状态机，也要让回放页立刻收尾保存。
        if (row.state === 'record-warning') {
          const warning = row.error?.message || '';
          if (warning) (window as any).__pbStreamIssue?.(warning);
          continue;
        }
        const text = this.stateText(row);
        if (text && row.state === 'error') (window as any).__pbStreamIssue?.(text);
        for (const tile of this.tilesOf(row.did)) tile.setState(row.state, text);
        if (row.state === 'error') {
          this.scheduleRetry(row.did, row.error?.retryable !== false);
        } else if (row.state === 'closed' || row.state === 'offline') {
          // 休眠/离线不自动重连，只在这一格留一个手动重试按钮。
          const timer = this.retryTimers.get(row.did);
          if (timer) clearTimeout(timer);
          this.retryTimers.delete(row.did);
          this.retryStopped.add(row.did);
          for (const tile of this.tilesOf(row.did)) tile.showRetry(text || '这一路暂不可用，点重试');
        } else if (row.state === 'live' || row.state === 'connecting') {
          // 已经从失败里恢复，撤掉还没触发的旧定时器，别把健康画面再拉一次。
          const timer = this.retryTimers.get(row.did);
          if (timer) clearTimeout(timer);
          this.retryTimers.delete(row.did);
          this.manualRetryPending.delete(row.did);
          if (row.state === 'live') {
            // 只有真正出画面才清零重试次数；connecting 是每次重连的中间态，
            // 不能在这里清零，否则自动重试永远到不了上限。
            this.retryStopped.delete(row.did);
            this.retries.set(row.did, 0);
          }
          // 画面就绪后补订阅音频：Tile 默认未静音，错过格子创建时的首次命令也能在出画面后拿到音频流。
          const tile = this.ensureTile(row.did, row.events?.[0]?.lensId ?? 0);
          if (tile && tile.audioHook) tile.audioHook(true);
        }
      }
      this.hooks.hint('');
      this.keepAudio();
      this.schedule(this.devices.length >= 5 ? 180 : POLL_INTERVAL);
    } catch (error) {
      if (epoch !== this.epoch) return;
      this.failures += 1;
      if (this.failures >= 3) {
        this.hooks.error(error);
        this.hooks.hint('读取画面失败，正在重试');
      }
      this.schedule(Math.min(5000, 400 * this.failures));
    }
  }

  stateText(row) {
    if (row.state === 'offline') return '设备离线，点重试';
    if (row.state === 'closed') return '摄像机休眠中，点重试唤醒';
    if (row.state === 'connecting') return '连接中…';
    if (row.state === 'waiting-frame') return '已连上，等首帧';
    if (row.state === 'error') return row.error?.message || '播放失败，点重试';
    return '';
  }

  pause(value) {
    this.paused = value;
    if (value) {
      this.hiddenAt = Date.now();
      clearTimeout(this.timer);
      return;
    }
    // 切后台时系统会掐断 P2P，回来必须整组重建，接着旧会话只会一直读到失效帧。
    const away = Date.now() - (this.hiddenAt || 0);
    if (away > 1500) void this.reconnect();
    else this.schedule(0);
  }

  /// 回前台自动重连：停掉旧会话、丢掉播放器里的死流、重新拉起整墙。
  async reconnect() {
    if (!this.homeId || !this.devices || !this.devices.length) return;
    this.epoch += 1;
    const epoch = this.epoch;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.id) {
      void invoke('mobile_monitor_stop', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
      }).catch(() => {});
      this.id = undefined;
    }
    this.failures = 0;
    this.resetRetryBookkeeping();
    this.audioPingAt = 0;
    for (const tile of this.tiles.values()) tile.restart();
    const generation = (this.localGeneration = (this.localGeneration || 0) + 1);
    try {
      const id = await invoke('mobile_monitor_create', {
        homeId: this.homeId,
        generation,
        dids: this.devices.map((device) => device.did),
      });
      if (epoch !== this.epoch) return;
      this.id = id;
      this.generation = generation;
      this.hooks.hint('');
      this.schedule(0);
    } catch (error) {
      if (epoch !== this.epoch) return;
      this.hooks.hint('重连失败，正在再试一次');
      setTimeout(() => {
        if (epoch === this.epoch) void this.reconnect();
      }, 2500);
    }
  }

  resetRetryBookkeeping() {
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.retryStopped.clear();
    this.retryBusy.clear();
    this.manualRetryPending.clear();
    this.retries.clear();
  }

  close() {
    this.epoch += 1;
    // 让还在等授权的开麦请求作废，避免关墙后麦克风自己亮起来。
    this.talkEpoch += 1;
    this.talkDid = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.resetRetryBookkeeping();
    this.stopMic();
    if (this.id) {
      void invoke('mobile_monitor_stop', {
        homeId: this.homeId,
        generation: this.generation,
        id: this.id,
      }).catch(() => {});
    }
    this.id = undefined;
    for (const tile of this.tiles.values()) tile.destroy();
    this.tiles.clear();
    this.hooks.grid.replaceChildren();
  }
}

let hintTimer = 0;

const wall = new Wall({
  grid: el('grid'),
  ready(count) {
    el('summary').textContent = `${count} 路画面`;
  },
  error(error) {
    console.warn('wall', error);
  },
  hint(text) {
    const node = el('notice');
    if (!text) return;
    node.textContent = text;
    node.classList.remove('hidden');
    // 以前每次轮询都会把它清空，切清晰度/横屏的报错一闪就没了；
    // 现在统一停 4 秒再自动收起。
    window.clearTimeout(hintTimer);
    hintTimer = window.setTimeout(() => {
      node.textContent = '';
      node.classList.add('hidden');
    }, 4000);
  },
});

let pendingUpdate = null;
// 「跳过这个版本」：只认版本号，同一个版本不再打扰；装了更高版本自然又会提示。
const SKIPPED_VERSION_KEY = 'mijia.mobile.skipped-update';

function skippedVersion() {
  try {
    return localStorage.getItem(SKIPPED_VERSION_KEY) || '';
  } catch {
    return '';
  }
}
let updateChecking = false;

// 后端已经比过版本，这里再兜一层：万一清单源里混进「与当前同版本」的条目
// （例如刚发版、镜像还在同步），也不该弹更新窗让用户以为自己没装上。
function versionTuple(text) {
  const match = String(text || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function versionIsNewer(candidate, current) {
  const next = versionTuple(candidate);
  const now = versionTuple(current);
  if (!next || !now) return true;
  for (let i = 0; i < 3; i += 1) {
    if (next[i] !== now[i]) return next[i] > now[i];
  }
  return false;
}

async function checkUpdate(silent = false) {
  if (updateChecking) return;
  updateChecking = true;
  const button = el('update');
  if (button) button.classList.add('busy');
  try {
    const info = await invoke('mobile_check_update', { current: APP_VERSION });
    if (info.hasUpdate && info.version && info.version === skippedVersion()) {
      if (!silent) wall.hooks.hint(`已跳过 v${info.version}，要装的话可在浏览器里直接下载`);
      return;
    }
    if (!info.hasUpdate || !versionIsNewer(info.version, APP_VERSION)) {
      if (!silent) wall.hooks.hint(`已是最新版本 ${APP_VERSION}`);
      return;
    }
    pendingUpdate = info;
    // 顺手把「当前版本」写在标题里：装没装上、跑的是哪一版，一眼就能看出来。
    el('update-version').textContent = `v${info.version}（当前 v${APP_VERSION}）`;
    el('update-notes').textContent = info.notes || '有新版本可用。';
    el('update-status').textContent = info.size
      ? `安装包 ${(Number(info.size) / 1048576).toFixed(1)} MB`
      : '';
    el('update-mask').classList.remove('hidden');
  } catch (error) {
    if (!silent) wall.hooks.hint(`检查更新失败：${error?.message || error}`);
  } finally {
    updateChecking = false;
    if (button) button.classList.remove('busy');
  }
}

function showUpdateProgress(percent: number, downloaded: number, total: number) {
  const progress = el('update-progress');
  const bar = el('update-progress-bar');
  const status = el('update-status');
  progress.classList.remove('hidden');
  progress.setAttribute('aria-valuenow', String(percent));
  bar.style.width = `${percent}%`;
  const sizeText = total > 0
    ? `${(downloaded / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`
    : `${(downloaded / 1048576).toFixed(1)} MB`;
  status.textContent = `正在下载安装包… ${percent}%（${sizeText}）`;
}

function hideUpdateProgress() {
  const progress = el('update-progress');
  const bar = el('update-progress-bar');
  progress.classList.add('hidden');
  bar.style.width = '0';
  progress.setAttribute('aria-valuenow', '0');
}

async function installPendingUpdate() {
  if (!pendingUpdate) return;
  const status = el('update-status');
  const button = el('update-install');
  button.disabled = true;
  showUpdateProgress(0, 0, pendingUpdate.size || 0);
  let unlisten: (() => void) | undefined;
  try {
    unlisten = await listen<{ downloaded: number; total: number; percent: number }>(
      'mobile-update-progress',
      (event) => {
        const payload = event.payload;
        showUpdateProgress(payload.percent, payload.downloaded, payload.total);
      },
    );
    const path = await invoke('mobile_download_update', {
      url: pendingUpdate.apkUrl,
      pagesUrl: pendingUpdate.pagesUrl || null,
      fallbackUrl: pendingUpdate.githubUrl || null,
      expectedSha256: pendingUpdate.sha256 || null,
    });
    hideUpdateProgress();
    status.textContent = '下载完成，正在打开安装器…';
    await invoke('mobile_install_update', { path });
    status.textContent = '如果没弹出安装界面，请在系统设置里允许“安装未知应用”后，再点一次“下载并安装”。';
  } catch (error) {
    hideUpdateProgress();
    status.textContent = `更新失败：${error?.message || error}`;
  } finally {
    unlisten?.();
    button.disabled = false;
  }
}

el('update').addEventListener('click', () => void checkUpdate(false));
el('update-later').addEventListener('click', () => el('update-mask').classList.add('hidden'));
el('update-skip').addEventListener('click', () => {
  if (pendingUpdate?.version) {
    try {
      localStorage.setItem(SKIPPED_VERSION_KEY, pendingUpdate.version);
    } catch {
      /* 存储不可用时只跳过这一次 */
    }
    wall.hooks.hint(`已跳过 v${pendingUpdate.version}，不再提示这个版本`);
  }
  el('update-mask').classList.add('hidden');
});
el('update-mask').addEventListener('click', (event) => {
  if (event.target === el('update-mask')) el('update-mask').classList.add('hidden');
});
el('update-install').addEventListener('click', () => void installPendingUpdate());

async function enterWall() {
  const homes = await invoke('mobile_homes', { force: false });
  if (!homes.length) {
    show('empty');
    return;
  }
  currentHomeId = homes[0].id;
  fillHomes(homes);
  await loadThirdSnapshots();
  show('wall');
  await loadHome(homes[0].id);
}

let activeThirdProvider = '';
let wallThirdSignature = '';
let wallLoadedKey = '';
// 档位只决定一屏能看到几路，摄像头比格子多时就分页翻，不再直接截断。
let wallCandidates = [];
let wallPageIndex = 0;

function wallPerPage() {
  return Math.max(1, Math.min(MAX_PAGE, wallPreset));
}

function wallPageCount() {
  return Math.max(1, Math.ceil(wallCandidates.length / wallPerPage()));
}

function paintPager() {
  const pager = el('grid-pager');
  if (!pager) return;
  const pages = wallPageCount();
  pager.classList.toggle('hidden', pages <= 1);
  const info = el('page-info');
  if (info) info.textContent = `${wallPageIndex + 1} / ${pages}`;
  const prev = el('page-prev');
  if (prev) prev.disabled = wallPageIndex <= 0;
  const next = el('page-next');
  if (next) next.disabled = wallPageIndex >= pages - 1;
}

async function loadHome(homeId, provider = '') {
  currentHomeId = homeId;
  activeThirdProvider = provider || '';
  const clearButton = el('provider-clear');
  if (clearButton) clearButton.classList.toggle('hidden', !activeThirdProvider);
  const devices = activeThirdProvider
    ? await invoke('mobile_third_party_devices', { provider: activeThirdProvider })
    : await invoke('mobile_cameras', { homeId });
  const online = devices.filter((device) => device.online);
  wallCandidates = online.length ? online : devices;
  wallPageIndex = 0;
  await openWallPage();
}

/// 打开当前分页：只把这一屏的设备接入解码会话，翻页时重建这一屏。
async function openWallPage() {
  const per = wallPerPage();
  const total = wallCandidates.length;
  const pages = wallPageCount();
  if (wallPageIndex >= pages) wallPageIndex = pages - 1;
  const start = wallPageIndex * per;
  const chosen = wallCandidates.slice(start, start + per);
  wall.close();
  if (!chosen.length) {
    show('empty');
    return;
  }
  wall.prepare(chosen);
  for (const device of chosen) {
    wall.ensureTile(device.did, 0);
  }
  wall.layoutTiles();
  paintPager();
  wall.hooks.hint(pages > 1
    ? `第 ${wallPageIndex + 1} / ${pages} 屏 · 共 ${total} 路画面，左右滑动或点下方箭头翻页`
    : '');
  // 监控墙起流的同时后台预热看板清单，切到看板就不用再等云端。
  void invoke('mobile_overview', { homeId: currentHomeId, force: false }).catch(() => {});
  await wall.open(currentHomeId, chosen);
  wallThirdSignature = thirdSignature();
  wallLoadedKey = `${currentHomeId}|${activeThirdProvider}`;
}

async function goWallPage(delta) {
  const pages = wallPageCount();
  const next = wallPageIndex + delta;
  if (next < 0 || next >= pages || next === wallPageIndex) return;
  wallPageIndex = next;
  await openWallPage();
}

el('page-prev').addEventListener('click', () => void goWallPage(-1));
el('page-next').addEventListener('click', () => void goWallPage(1));

// 手机上直接左右滑动九宫格翻页；纵向滑动交给画面本身（云台/滚动）。
(() => {
  const grid = el('grid');
  let startX = 0;
  let startY = 0;
  let tracking = false;
  grid.addEventListener('touchstart', (event) => {
    // 云台方向盘、按钮上的滑动留给控件自己，不要触发整屏翻页。
    if (event.target instanceof Element && event.target.closest('button, input, .pad, .clips, .sheet')) {
      tracking = false;
      return;
    }
    if (event.touches.length !== 1) { tracking = false; return; }
    startX = event.touches[0].clientX;
    startY = event.touches[0].clientY;
    tracking = true;
  }, { passive: true });
  grid.addEventListener('touchend', (event) => {
    if (!tracking) return;
    tracking = false;
    const touch = event.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - startX;
    const dy = touch.clientY - startY;
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
    void goWallPage(dx < 0 ? 1 : -1);
  }, { passive: true });
})();

// ── 数据看板：五张统计卡 + 在线/离线筛选 ────────────────────────────────
// 判定口径与桌面端共用 src/device-categories.ts，两边不会各写一套正则。

function fillHomes(homes) {
  const options = homes.map((home) => {
    const option = document.createElement('option');
    option.value = home.id;
    option.textContent = home.name;
    return option;
  });
  const wallSelect = el('home');
  const dashSelect = el('dash-home');
  wallSelect.replaceChildren(...options.map((node) => node.cloneNode(true)));
  dashSelect.replaceChildren(...options);
  if (currentHomeId) {
    wallSelect.value = currentHomeId;
    dashSelect.value = currentHomeId;
  }
}

let dashDevices = [];
let dashMonitors = [];
let dashStates = new Map();
let sheetRefreshShortcuts = null;

function formatPower(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '--';
  if (value >= 1000) return `${(value / 1000).toFixed(2)} kW`;
  if (value >= 100) return `${Math.round(value)} W`;
  return `${value.toFixed(1)} W`;
}

/// 当前开机的设备功率合计（W）。全关时为 0，开机但读不到瓦特数时为 null。
function activePower(devices, states) {
  const working = devices.filter((device) => device.online && states.get(device.did)?.on === true);
  if (!working.length) return devices.some((device) => device.online) ? 0 : null;
  const readings = working
    .map((device) => states.get(device.did)?.power)
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
  return readings.length ? readings.reduce((sum, value) => sum + value, 0) : null;
}

function chip(label, value, extra, devices, kind, power) {
  const node = document.createElement(devices.length ? 'button' : 'div');
  node.className = 'dash-chip';
  if (devices.length) {
    node.type = 'button';
    node.addEventListener('click', () => openSheet(label, devices, kind));
  }
  const name = document.createElement('span');
  name.className = 'dash-chip-label';
  name.textContent = label;
  const strong = document.createElement('strong');
  strong.textContent = value;
  node.append(name, strong);
  if (extra) {
    const tail = document.createElement('span');
    tail.className = 'dash-chip-extra';
    tail.textContent = extra;
    node.append(tail);
  }
  if (power !== undefined) {
    const watts = document.createElement('span');
    watts.className = 'dash-chip-power';
    watts.textContent = power === null ? '实时功率 --' : `实时功率 ${formatPower(power)}`;
    node.append(watts);
  }
  return node;
}

function renderOverview(devices, monitors, states = dashStates) {
  dashRendered = true;
  dashDevices = devices;
  dashMonitors = monitors;
  dashStates = states;
  const counts = overviewCounts(devices, monitors.length);
  const lights = devices.filter(isLight);
  const airs = devices.filter(isAir);
  const plugs = devices.filter(isPlug);
  // 分类卡片只统计“正在工作”的设备：在线但关着的不算。
  const working = (device) => device.online && states.get(device.did)?.on === true;
  el('dash-overview').replaceChildren(
    chip('在线设备', String(counts.online), `/ ${counts.total} 台`, devices, 'online'),
    chip('灯光', String(lights.filter(working).length), '台工作中', lights, 'light'),
    chip('空调', String(airs.filter(working).length), '台工作中', airs, 'air', airs.length ? activePower(airs, states) : undefined),
    chip('插座', String(plugs.filter(working).length), '台工作中', plugs, 'plug', plugs.length ? activePower(plugs, states) : undefined),
    chip('监控', String(monitors.filter((device) => device.online).length), '台工作中', monitors, 'monitor'),
    gridChip(),
  );
}

// ── 电网用电：看板第六张卡（南方电网 / 国家电网，只读） ─────────────────
// 数据模型与文案口径复用桌面端 src/grid.ts，两侧算法一致。
let utilityState = null;
let utilityBusy = '';
let utilityError = '';
let utilityCodeSent = false;
let gridPanelOpen = false;
let gridLoginTab = 'csg';
let gridSelectedId = '';
let gridAddingAccount = false;
const gridForm = { csgPhone: '', csgCode: '', sgccAccount: '', sgccPassword: '' };

function gridAccountNow() {
  return pickAccount(utilityState?.accounts || [], gridSelectedId);
}

function gridChip() {
  const account = gridAccountNow();
  const summary = gridSummary(account);
  const card = node('button', 'dash-chip');
  card.type = 'button';
  card.append(node('span', 'dash-chip-label', account ? providerName(account.provider) : '电网'));
  let value = '未登录';
  if (account) {
    const money = summary.balance !== null ? summary.balance : summary.arrears;
    value = money !== null ? `¥ ${formatMoney(money)}` : '--';
  }
  card.append(node('strong', '', value));
  const bits = [];
  if (account) {
    if (summary.monthKwh !== null) bits.push(`本月 ${formatKwh(summary.monthKwh)} kWh`);
    const tail = String(account.accountNo || '').slice(-4);
    if (tail) bits.push(`户号尾号 ${tail}`);
  }
  const extra = accountsHint(account, bits);
  card.append(node('span', 'dash-chip-extra', extra));
  card.addEventListener('click', () => { void openGridPanel(); });
  return card;
}

function accountsHint(account, bits) {
  if (utilityError) return utilityError;
  if (!account) return utilityState === null ? '正在读取电网账号…' : '点这里登录电网账号';
  if (account.lastError) return account.lastError;
  return bits.join(' · ') || '点这里查看电网明细';
}

let dashRendered = false;

function refreshDashGrid() {
  if (!dashRendered || screens.dash.classList.contains('hidden')) return;
  renderOverview(dashDevices, dashMonitors, dashStates);
}

async function loadUtilityState() {
  try {
    const next = await invoke('utility_state');
    if (next) {
      utilityState = next;
      utilityError = '';
    }
  } catch (error) {
    utilityError = String(error?.message || error);
  }
  refreshDashGrid();
  if (gridPanelOpen) paintGridPanel();
}

function gridFormInput(key, placeholder, type = 'text', inputmode = 'text') {
  const input = node('input', 'field');
  input.type = type;
  input.inputMode = inputmode;
  input.placeholder = placeholder;
  input.autocomplete = type === 'password' ? 'current-password' : 'off';
  input.value = gridForm[key] || '';
  input.addEventListener('input', () => { gridForm[key] = input.value; });
  return input;
}

function gridMessage(text, kind = '') {
  const line = node('p', kind ? `grid-message ${kind}` : 'grid-message', text);
  return line;
}

function gridAccountCard(account) {
  const summary = gridSummary(account);
  const card = node('section', 'grid-account');
  const head = node('div', 'grid-account-head');
  head.append(node('strong', '', `${providerName(account.provider)} · ${accountLabel(account)}`));
  const tail = String(account.accountNo || '').slice(-4);
  head.append(node('span', 'grid-account-tail', tail ? `户号尾号 ${tail}` : ''));
  card.append(head);

  const bits = [];
  if (summary.balance !== null) bits.push(`余额 ¥${formatMoney(summary.balance)}`);
  if (summary.arrears !== null && summary.arrears > 0) bits.push(`欠费 ¥${formatMoney(summary.arrears)}`);
  if (summary.monthKwh !== null) bits.push(`本月 ${formatKwh(summary.monthKwh)} kWh`);
  if (summary.latest) bits.push(`${summary.headlineLabel} ${formatKwh(summary.latest.kwh)} kWh`);
  card.append(node('p', 'grid-account-meta', bits.join(' · ') || '暂无读数，点刷新重试'));
  if (account.updatedAt) {
    const stamp = new Date(account.updatedAt * 1000);
    const text = `${String(stamp.getMonth() + 1).padStart(2, '0')}/${String(stamp.getDate()).padStart(2, '0')} ${String(stamp.getHours()).padStart(2, '0')}:${String(stamp.getMinutes()).padStart(2, '0')} 更新`;
    card.append(node('p', 'grid-account-time', text));
  }
  if (account.lastError) card.append(node('p', 'grid-account-error', account.lastError));

  const actions = node('div', 'grid-account-actions');
  const refresh = node('button', 'outlined', utilityBusy === 'refresh' ? '刷新中…' : '刷新');
  refresh.type = 'button';
  refresh.disabled = Boolean(utilityBusy);
  refresh.addEventListener('click', () => { void utilityRefresh(); });
  const remove = node('button', 'outlined', '移除');
  remove.type = 'button';
  remove.disabled = Boolean(utilityBusy);
  remove.addEventListener('click', () => { void utilityRemove(account.id); });
  actions.append(refresh, remove);
  card.append(actions);
  return card;
}

function gridLoginForm() {
  const wrap = node('div', 'grid-login');
  const tabs = node('div', 'third-tabs');
  for (const [mode, label] of [['csg', '南方电网'], ['sgcc', '国家电网']]) {
    const tab = node('button', mode === gridLoginTab ? 'is-active' : '', label);
    tab.type = 'button';
    tab.disabled = Boolean(utilityBusy);
    tab.addEventListener('click', () => {
      gridLoginTab = mode;
      utilityError = '';
      paintGridPanel();
    });
    tabs.append(tab);
  }
  wrap.append(tabs);

  if (gridLoginTab === 'csg') {
    const phone = gridFormInput('csgPhone', '南网在线手机号', 'tel', 'tel');
    phone.maxLength = 11;
    phone.disabled = Boolean(utilityBusy);
    const row = node('div', 'third-code-row');
    const code = gridFormInput('csgCode', '短信验证码', 'text', 'numeric');
    code.maxLength = 8;
    code.disabled = Boolean(utilityBusy);
    const send = node('button', 'outlined third-send', utilityBusy === 'send' ? '发送中…' : utilityCodeSent ? '重新发送' : '发送验证码');
    send.type = 'button';
    send.disabled = Boolean(utilityBusy);
    send.addEventListener('click', () => { void utilitySendCode(); });
    row.append(code, send);
    const login = node('button', 'filled third-submit', utilityBusy === 'csg' ? '登录中…' : '登录南网在线');
    login.type = 'button';
    login.disabled = Boolean(utilityBusy);
    login.addEventListener('click', () => { void utilityCsgLogin(); });
    wrap.append(phone, row, login);
    wrap.append(node('p', 'heater-login-tip', '用南网在线（95598.csg.cn）绑定了缴费户号的手机号收验证码登录；只读用电数据，不会做任何缴费操作。'));
  } else {
    const account = gridFormInput('sgccAccount', '网上国网账号（手机号）', 'tel', 'tel');
    account.maxLength = 11;
    account.disabled = Boolean(utilityBusy);
    const password = gridFormInput('sgccPassword', '网上国网登录密码', 'password', 'text');
    password.disabled = Boolean(utilityBusy);
    const login = node('button', 'filled third-submit', utilityBusy === 'sgcc' ? '登录中…' : '登录国家电网');
    login.type = 'button';
    login.disabled = Boolean(utilityBusy);
    login.addEventListener('click', () => { void utilitySgccLogin(); });
    wrap.append(account, password, login);
    wrap.append(node('p', 'heater-login-tip', '国网账号每天登录次数有限，失败别连续重试；密码只保存在本机的账号凭据库里。'));
  }
  if (utilityError) wrap.append(gridMessage(utilityError, 'is-error'));
  return wrap;
}

function paintGridPanel() {
  const body = el('grid-sheet-body');
  if (!body) return;
  const accounts = utilityState?.accounts || [];
  if (!accounts.length) {
    body.replaceChildren(
      node('p', 'grid-message', utilityState === null
        ? '正在读取电网账号…'
        : '还没有登录电网账号。下面可以登录南方电网或国家电网，登录后看板会显示余额和本月用电。'),
      gridLoginForm(),
    );
    return;
  }
  const parts = accounts.map((account) => gridAccountCard(account));
  const addArea = node('div', `grid-add-area${gridAddingAccount ? '' : ' hidden'}`);
  addArea.append(gridLoginForm());
  const more = node('button', 'outlined grid-add', gridAddingAccount ? '收起登录表单' : '添加其它电网账号');
  more.type = 'button';
  more.disabled = Boolean(utilityBusy);
  more.addEventListener('click', () => {
    gridAddingAccount = !gridAddingAccount;
    paintGridPanel();
  });
  parts.push(more, addArea);
  body.replaceChildren(...parts);
}

async function openGridPanel() {
  gridPanelOpen = true;
  utilityError = '';
  el('grid-sheet').classList.remove('hidden');
  paintGridPanel();
  await loadUtilityState();
}

function closeGridPanel() {
  gridPanelOpen = false;
  el('grid-sheet').classList.add('hidden');
}

async function runUtility(kind, action) {
  if (utilityBusy) return;
  utilityBusy = kind;
  utilityError = '';
  paintGridPanel();
  refreshDashGrid();
  try {
    const next = await action();
    if (next) {
      utilityState = next;
      utilityError = '';
    }
  } catch (error) {
    utilityError = String(error?.message || error);
  } finally {
    utilityBusy = '';
    paintGridPanel();
    refreshDashGrid();
  }
}

function utilitySendCode() {
  const phone = String(gridForm.csgPhone || '').trim();
  if (!validatePhone(phone)) {
    utilityError = '请输入 11 位手机号。';
    paintGridPanel();
    return;
  }
  if (utilityBusy) return;
  utilityBusy = 'send';
  utilityError = '';
  paintGridPanel();
  void (async () => {
    try {
      await invoke('utility_csg_send_code', { phone });
      utilityCodeSent = true;
    } catch (error) {
      utilityError = String(error?.message || error);
    } finally {
      utilityBusy = '';
      paintGridPanel();
    }
  })();
}

function utilityCsgLogin() {
  const phone = String(gridForm.csgPhone || '').trim();
  const code = String(gridForm.csgCode || '').trim();
  if (!validatePhone(phone)) {
    utilityError = '请输入 11 位手机号。';
    paintGridPanel();
    return;
  }
  if (!code) {
    utilityError = '请输入短信验证码。';
    paintGridPanel();
    return;
  }
  void runUtility('csg', async () => {
    const next = await invoke('utility_csg_login', { phone, code });
    gridForm.csgCode = '';
    utilityCodeSent = false;
    return next;
  });
}

function utilitySgccLogin() {
  const account = String(gridForm.sgccAccount || '').trim();
  const password = String(gridForm.sgccPassword || '');
  if (!validatePhone(account)) {
    utilityError = '请输入 11 位国网账号手机号。';
    paintGridPanel();
    return;
  }
  if (!password) {
    utilityError = '请输入国网登录密码。';
    paintGridPanel();
    return;
  }
  void runUtility('sgcc', async () => {
    const next = await invoke('utility_sgcc_login', { account, password });
    gridForm.sgccPassword = '';
    return next;
  });
}

function utilityRefresh() {
  void runUtility('refresh', () => invoke('utility_refresh'));
}

function utilityRemove(id) {
  void runUtility('remove', () => invoke('utility_remove_account', { id }));
}

el('grid-sheet-close').addEventListener('click', closeGridPanel);
el('grid-sheet').addEventListener('click', (event) => {
  if (event.target === el('grid-sheet')) closeGridPanel();
});

/// 看板缓存：上次的清单与开关状态先画出来，网络回来再刷新，
/// 这样再进看板不用干等云端。
const DASH_CACHE_KEY = 'mijia.mobile.dash.v1';
let dashSeq = 0;

function readDashCache(homeId) {
  try {
    const raw = window.localStorage.getItem(DASH_CACHE_KEY);
    if (!raw) return null;
    const cache = JSON.parse(raw);
    if (!cache || cache.homeId !== homeId || !Array.isArray(cache.devices)) return null;
    const states = new Map((cache.states || []).map((item) => [item.did, item]));
    return { devices: cache.devices, monitors: cache.monitors || [], states };
  } catch {
    return null;
  }
}

function writeDashCache(homeId, devices, monitors, states) {
  try {
    window.localStorage.setItem(
      DASH_CACHE_KEY,
      JSON.stringify({ homeId, devices, monitors, states: [...states.values()] }),
    );
  } catch {
    /* 存不下就算了，缓存只是加速，不影响功能。 */
  }
}

async function loadDashboard(homeId, force = false) {
  const notice = el('dash-notice');
  if (!homeId) return;
  // 电网数据是本地缓存，先回显再等云端设备清单，不必阻塞。
  void loadUtilityState();
  const seq = ++dashSeq;
  // 先拿缓存秒开，用户不用对着空白等云端。
  const cached = readDashCache(homeId);
  if (cached) {
    renderOverview(cached.devices, cached.monitors, cached.states);
    notice.textContent = '正在刷新…';
    notice.classList.remove('hidden');
  }
  try {
    // 一个命令取全设备与监控清单，不再分别拉两遍家庭设备表。
    const overview = await invoke('mobile_overview', { homeId, force });
    if (seq !== dashSeq) return;
    const devices = overview?.devices || [];
    const monitors = overview?.monitors || [];
    const keep = new Map();
    for (const device of devices) {
      const old = dashStates.get(device.did);
      if (old) keep.set(device.did, old);
    }
    renderOverview(devices, monitors, keep);
    const targets = devices.filter((device) => device.online && (isLight(device) || isAir(device) || isPlug(device)));
    if (targets.length) {
      try {
        const shortcuts = await invoke('mobile_shortcuts', {
          homeId,
          dids: targets.map((device) => device.did),
        });
        if (seq !== dashSeq) return;
        const states = new Map();
        for (const item of shortcuts) {
          const old = dashStates.get(item.did);
          // 读不到开关态时沿用上次读到的，别把“开”闪成“关”。
          states.set(item.did, item.on == null && old ? { ...item, on: old.on } : item);
        }
        writeDashCache(homeId, devices, monitors, states);
        renderOverview(devices, monitors, states);
      } catch {
        /* 读不到开关状态时分类统计按 0 台工作中显示，不影响设备清单。 */
        writeDashCache(homeId, devices, monitors, new Map());
      }
    } else {
      writeDashCache(homeId, devices, monitors, new Map());
    }
    notice.classList.add('hidden');
  } catch (error) {
    if (seq !== dashSeq) return;
    if (!cached) {
      renderOverview([], [], new Map());
      notice.textContent = `看板加载失败：${error?.message || error}`;
      notice.classList.remove('hidden');
    } else {
      notice.textContent = '刷新失败，显示的是上次的数据。';
      notice.classList.remove('hidden');
    }
  }
}

function isControlable(device) {
  return isLight(device) || isAir(device) || isPlug(device) || isCurtain(device);
}

function makeShortcutToggle(device, shortcut) {
  const toggle = document.createElement('span');
  // 先定好基础类名再同步开关态：直接赋值 className 会把前面加上的 is-on 一起清掉，
  // 结果读到的“开”永远被画成“关”。
  toggle.className = 'ctl-switch' + (device.online ? '' : ' is-locked');
  const sync = () => toggle.classList.toggle('is-on', shortcut.on === true);
  sync();
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-checked', String(shortcut.on === true));
  toggle.tabIndex = 0;
  const knob = document.createElement('span');
  knob.className = 'knob';
  toggle.append(knob);
  toggle.addEventListener('click', async (event) => {
    event.stopPropagation();
    if (!device.online || toggle.classList.contains('is-busy')) return;
    const next = !toggle.classList.contains('is-on');
    toggle.classList.add('is-busy');
    try {
      await invoke('mobile_set_property', {
        homeId: currentHomeId,
        did: device.did,
        siid: shortcut.siid,
        piid: shortcut.piid,
        value: next,
      });
      shortcut.on = next;
      shortcut.power = undefined;
      sync();
      toggle.setAttribute('aria-checked', String(next));
      if (dashStates.has(device.did)) {
        dashStates.set(device.did, shortcut);
        renderOverview(dashDevices, dashMonitors, dashStates);
      }
      sheetRefreshShortcuts?.(new Map([[device.did, shortcut]]));
      if (next) scheduleShortcutRefresh(device);
    } catch (error) {
      panelStatus(`操作失败：${error?.message || error}`);
    } finally {
      toggle.classList.remove('is-busy');
    }
  });
  return toggle;
}

/// 开机后等设备上报再补一次实时功率，避免刚切换时一直显示“--”。
function scheduleShortcutRefresh(device) {
  const homeId = currentHomeId;
  setTimeout(() => {
    if (currentHomeId !== homeId) return;
    void invoke('mobile_shortcuts', { homeId, dids: [device.did] })
      .then((list) => {
        if (currentHomeId !== homeId || !list.length) return;
        const updated = list[0];
        const local = dashStates.get(device.did);
        if (local && updated.on !== local.on) return;
        const merged = {...updated, on: local?.on ?? updated.on};
        if (dashStates.has(device.did)) {
          dashStates.set(device.did, merged);
          renderOverview(dashDevices, dashMonitors, dashStates);
        }
        sheetRefreshShortcuts?.(new Map([[device.did, merged]]));
      })
      .catch(() => {});
  }, 1600);
}

function sheetRow(device, kind, shortcutMap) {
  const row = document.createElement('div');
  row.className = 'sheet-row';
  row.dataset.online = device.online ? 'true' : 'false';
  const dot = document.createElement('span');
  dot.className = 'sheet-dot';
  const main = document.createElement('div');
  main.className = 'sheet-main';
  const name = document.createElement('span');
  name.className = 'sheet-name';
  name.textContent = device.name || device.model;
  const meta = document.createElement('span');
  meta.className = 'sheet-meta';
  meta.textContent = [device.roomName, device.model].filter(Boolean).join(' · ');
  main.append(name, meta);
  const state = document.createElement('span');
  state.className = 'sheet-state';
  state.textContent = device.online ? '在线' : '离线';

  const shortcut = shortcutMap?.get(device.did);
  const power = shortcut?.on === true && typeof shortcut.power === 'number' && Number.isFinite(shortcut.power)
    ? shortcut.power
    : null;
  const watts = power === null ? null : document.createElement('span');
  if (watts) {
    watts.className = 'sheet-power';
    watts.textContent = formatPower(power);
  }
  if (shortcut && shortcut.writable && shortcut.on !== null && shortcut.on !== undefined) {
    row.append(dot, main);
    if (watts) row.append(watts);
    row.append(makeShortcutToggle(device, shortcut));
  } else if (shortcut) {
    // 读不到当前值就只显示状态文字，不要把“未知”画成一个关着的开关。
    state.textContent = shortcut.on === true ? '开' : shortcut.on === false ? '关' : '状态未知';
    row.append(dot, main);
    if (watts) row.append(watts);
    row.append(state);
  } else {
    row.append(dot, main, state);
  }
  const tappable = kind !== 'monitor' && isControlable(device);
  if (tappable) {
    row.classList.add('is-tappable');
    row.addEventListener('click', () => openPanel(device));
  }
  return row;
}

/// 打开设备清单。kind='online' 时多一条在线/离线勾选；可控制设备行可点进详情面板。
async function loadShortcutMap(devices) {
  const map = new Map();
  if (!devices.length) return map;
  try {
    const list = await invoke('mobile_shortcuts', {
      homeId: currentHomeId,
      dids: devices.map((device) => device.did),
    });
    for (const item of list) map.set(item.did, item);
  } catch {
    /* 拉不到主开关状态就退回普通清单行，不影响打开详情。 */
  }
  return map;
}

function openSheet(title, devices, kind) {
  el('sheet-title').textContent = title;
  const list = el('sheet-list');
  const count = el('sheet-count');
  const filterBar = el('sheet-filter');
  filterBar.replaceChildren();
  // 先按设备清单把弹层画出来，开关状态随后补：之前等整批云端读返回才显示，
  // 点一下卡片要等好几秒。
  let shortcutMap = new Map();
  let visible = devices;

  // 排序：正在开启的设备排最前，其次在线，离线和读不到状态的沉到最后。
  const rowRank = (device) => {
    const shortcut = shortcutMap.get(device.did);
    if (shortcut && shortcut.on === true) return 0;
    if (device.online) return 1;
    return 2;
  };

  const draw = (next) => {
    visible = next;
    const ordered = [...visible].sort((a, b) => rowRank(a) - rowRank(b));
    list.replaceChildren(...ordered.map((device) => sheetRow(device, kind, shortcutMap)));
    count.textContent = `${visible.length} / ${devices.length} 台`;
    if (!devices.length) {
      const empty = document.createElement('p');
      empty.className = 'sheet-empty';
      empty.textContent = '这个分类下暂时没有设备。';
      list.append(empty);
    } else if (!visible.length) {
      const empty = document.createElement('p');
      empty.className = 'sheet-empty';
      empty.textContent = '没有符合当前筛选条件的设备。';
      list.append(empty);
    }
  };

  if (kind === 'online') {
    const show = { online: true, offline: true };
    const makeToggle = (key, label, total) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'sheet-filter-item';
      item.setAttribute('role', 'checkbox');
      const sync = () => {
        item.classList.toggle('is-checked', show[key]);
        item.setAttribute('aria-checked', String(show[key]));
        item.textContent = `${show[key] ? '✓ ' : ''}${label} ${total}`;
      };
      item.addEventListener('click', () => {
        show[key] = !show[key];
        sync();
        draw(devices.filter((device) => (device.online ? show.online : show.offline)));
      });
      sync();
      return item;
    };
    filterBar.classList.remove('hidden');
    filterBar.append(
      makeToggle('online', '在线', devices.filter((device) => device.online).length),
      makeToggle('offline', '离线', devices.filter((device) => !device.online).length),
    );
  } else {
    filterBar.classList.add('hidden');
  }

  draw(devices);
  sheetRefreshShortcuts = (updates) => {
    for (const [did, item] of updates) shortcutMap.set(did, item);
    if (!el('sheet').classList.contains('hidden')) draw(visible);
  };
  el('sheet').classList.remove('hidden');
  // 开关状态异步补，回来后再按当前筛选重画一次。
  void loadShortcutMap(devices).then((map) => {
    if (!map.size) return;
    shortcutMap = map;
    if (el('sheet').classList.contains('hidden')) return;
    draw(visible);
  });
}

function closeSheet() {
  el('sheet').classList.add('hidden');
  sheetRefreshShortcuts = null;
}

let panelDevice = null;
// 面板请求序号：慢的 A 回来时如果已经打开了 B，A 的响应必须丢掉，
// 否则标题是 B、控件是 A 的 siid/piid，点下去会把 A 的属性写到 B 上（审查报告 S5）。
let panelSeq = 0;

function panelStatus(message) {
  const status = el('panel-status');
  if (message) {
    status.textContent = message;
    status.classList.remove('hidden');
  } else {
    status.classList.add('hidden');
  }
}

function isChinese(text) {
  return /[\u3400-\u9fff]/.test(text || '');
}

/// 只读信息一律折叠起来：面板首屏只放能下发的控件，避免刷一屏协议字段。
const READONLY_SERVICES = new Set(['device-information']);

function propertyLabel(property) {
  return devicePropertyLabel(property);
}

function choiceLabel(option) {
  return deviceChoiceLabel(String(option.description ?? option.value), undefined);
}

function formatValue(property) {
  if (property.value === null || property.value === undefined) return '—';
  if (typeof property.value === 'boolean') return property.value ? '开' : '关';
  const unit = deviceUnit(property.unit);
  if (property.value_list && property.value_list.length) {
    const hit = property.value_list.find((option) => String(option.value) === String(property.value));
    if (hit) return choiceLabel(hit);
  }
  return `${property.value}${unit ? ` ${unit}` : ''}`;
}

function readonlyRow(property) {
  const row = document.createElement('div');
  row.className = 'ctl-row';
  const label = document.createElement('span');
  label.className = 'ctl-label';
  label.textContent = propertyLabel(property);
  const value = document.createElement('span');
  value.className = 'ctl-value ctl-readonly';
  value.textContent = formatValue(property);
  row.append(label, value);
  return row;
}

function renderProperty(device, property, homeId) {
  const writable = (property.access || []).includes('write');
  if (!writable) return readonlyRow(property);

  const row = document.createElement('div');
  row.className = 'ctl-row';
  const label = document.createElement('span');
  label.className = 'ctl-label';
  label.textContent = propertyLabel(property);

  const invokeSet = (value) => invoke('mobile_set_property', {
    homeId: homeId || currentHomeId,
    did: device.did,
    siid: property.siid,
    piid: property.piid,
    value,
  });

  if (property.format === 'bool') {
    const on = property.value === true;
    const toggle = document.createElement('span');
    toggle.className = 'ctl-switch' + (on ? ' is-on' : '') + (device.online ? '' : ' is-locked');
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-checked', String(on));
    toggle.tabIndex = 0;
    const knob = document.createElement('span');
    knob.className = 'knob';
    toggle.append(knob);
    toggle.addEventListener('click', async () => {
      if (toggle.classList.contains('is-busy')) return;
      // 现值以最近一次成功回写为准：渲染时捕获的 on 只用于首屏，
      // 用它取反会让「开→关」之后的每一次点击都发同一个值（审查报告 S6）。
      const next = property.value !== true;
      toggle.classList.add('is-busy');
      try {
        await invokeSet(next);
        property.value = next;
        toggle.classList.toggle('is-on', next);
        toggle.setAttribute('aria-checked', String(next));
      } catch (error) {
        panelStatus(`操作失败：${error?.message || error}`);
      } finally {
        toggle.classList.remove('is-busy');
      }
    });
    row.append(label, toggle);
    return row;
  }

  if (property.value_list && property.value_list.length) {
    const seg = document.createElement('div');
    seg.className = 'ctl-seg';
    for (const opt of property.value_list) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'ctl-seg-item' + (String(opt.value) === String(property.value) ? ' is-on' : '');
      item.textContent = choiceLabel(opt);
      item.disabled = !device.online;
      item.addEventListener('click', async () => {
        try {
          await invokeSet(opt.value);
          property.value = opt.value;
          seg.querySelectorAll('.ctl-seg-item').forEach((node) => node.classList.remove('is-on'));
          item.classList.add('is-on');
        } catch (error) {
          panelStatus(`操作失败：${error?.message || error}`);
        }
      });
      seg.append(item);
    }
    row.append(label, seg);
    return row;
  }

  if (property.value_range && property.value_range.length >= 2) {
    const [min, max, step] = property.value_range;
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'ctl-slider';
    slider.min = min;
    slider.max = max;
    if (step) slider.step = step;
    const current = Number(property.value);
    slider.value = Number.isFinite(current) ? current : min;
    slider.disabled = !device.online;
    const value = document.createElement('span');
    value.className = 'ctl-value';
    value.textContent = formatValue(property);
    slider.addEventListener('change', async () => {
      const next = Number(slider.value);
      slider.disabled = true;
      try {
        await invokeSet(next);
        property.value = next;
        value.textContent = formatValue(property);
      } catch (error) {
        panelStatus(`操作失败：${error?.message || error}`);
      } finally {
        slider.disabled = !device.online;
      }
    });
    row.append(label, slider, value);
    return row;
  }

  // 可写但没有值域/枚举（如颜色 RGB）：按只读展示，避免误下发非法值。
  return readonlyRow(property);
}

// device/homeId 由 openPanel 捕获传进来，控件闭包不再读全局 panelDevice，
// 防止渲染期间切了设备后把属性写到新设备上（审查报告 S5）。
function renderPanel(panel, device, homeId) {
  const body = el('panel-body');
  body.replaceChildren();
  const readonly = [];

  for (const service of panel.services || []) {
    if (READONLY_SERVICES.has(service.name)) {
      for (const property of service.properties || []) {
        if (!property.unsupported_reason) readonly.push(property);
      }
      continue;
    }
    const controls = [];
    for (const property of service.properties || []) {
      if (property.unsupported_reason) continue;
      if (!(property.access || []).includes('write')) {
        readonly.push(property);
        continue;
      }
      controls.push(renderProperty(device, property, homeId));
    }
    for (const action of service.actions || []) {
      if (action.unsupported_reason) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ctl-action';
      btn.textContent = isChinese(action.description) ? action.description : (action.description || action.name);
      btn.disabled = !device?.online;
      btn.addEventListener('click', async () => {
        if (panelDevice?.did !== device?.did) {
          panelStatus('面板已切换，忽略这次动作。');
          return;
        }
        btn.disabled = true;
        try {
          await invoke('mobile_run_action', {
            homeId,
            did: device.did,
            siid: action.siid,
            aiid: action.aiid,
            inputs: [],
          });
        } catch (error) {
          panelStatus(`动作失败：${error?.message || error}`);
        } finally {
          btn.disabled = !device?.online;
        }
      });
      controls.push(btn);
    }
    if (!controls.length) continue;
    const serviceNode = document.createElement('div');
    serviceNode.className = 'ctl-service';
    const title = document.createElement('p');
    title.className = 'ctl-service-title';
    title.textContent = deviceServiceLabel(service);
    serviceNode.append(title, ...controls);
    body.append(serviceNode);
  }

  if (readonly.length) {
    const more = document.createElement('details');
    more.className = 'ctl-more';
    const summary = document.createElement('summary');
    summary.textContent = `只读信息（${readonly.length} 项）`;
    more.append(summary, ...readonly.map(readonlyRow));
    body.append(more);
  }

  if (!body.children.length) {
    const empty = document.createElement('p');
    empty.className = 'sheet-empty';
    empty.textContent = '该设备暂无可下发的控制项。';
    body.append(empty);
  }
}

async function openPanel(device) {
  const seq = ++panelSeq;
  panelDevice = device;
  el('panel-title').textContent = device.name || device.model;
  panelStatus('');
  const body = el('panel-body');
  body.replaceChildren();
  const loading = document.createElement('p');
  loading.className = 'sheet-empty';
  loading.textContent = '正在加载控制面板…';
  body.append(loading);
  el('panel').classList.remove('hidden');
  if (!device.online) {
    panelStatus('设备离线，当前状态可能不是最新；控制项不一定可下发。');
  }
  try {
    const homeId = currentHomeId;
    const panel = await invoke('mobile_panel', { homeId, did: device.did });
    if (seq !== panelSeq || panelDevice?.did !== device.did) return;
    renderPanel(panel, device, homeId);
  } catch (error) {
    body.replaceChildren();
    panelStatus(`控制面板加载失败：${error?.message || error}`);
  }
}

function closePanel() {
  el('panel').classList.add('hidden');
  panelDevice = null;
  panelSeq += 1;
}

el('panel-close').addEventListener('click', closePanel);
el('panel').addEventListener('click', (event) => {
  if (event.target === el('panel')) closePanel();
});

/* ---------- 海尔智家（热水器）：并入第三方页，只看当前温度和开关机 ---------- */
let haierSnapshot = null;
let haierLoading = false;
let haierLoadAgain = false;
let haierBusy = false;
let haierError = '';
let haierEventTimer = 0;
const haierForm = { phone: '', password: '' };

function haierErrorMessage(error) {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error ?? '操作失败');
}

function renderHeaterDevice(device, connected) {
  return renderHeaterCard(device, {
    connected,
    busy: haierBusy,
    onToggle: (deviceId, powerName, nextOn) => { void controlHaier(deviceId, { [powerName]: nextOn }); },
  });
}

/** 海尔卡片和第三方摄像头卡片同页，只有第三方页可见时才重绘。 */
function renderHaierIfVisible() {
  if (thirdScreenVisible) renderThird();
}

function bindHaierInput(key, placeholder, type = 'text', inputmode = 'text') {
  const input = node('input', 'field');
  input.type = type;
  input.inputMode = inputmode;
  input.placeholder = placeholder;
  input.autocomplete = type === 'password' ? 'current-password' : 'off';
  input.value = haierForm[key] || '';
  input.addEventListener('input', () => { haierForm[key] = input.value; });
  return input;
}

/** 第三方页里的海尔智家卡片：未登录显示账号密码表单，登录后列出热水器温度与开关机。 */
function haierCard() {
  const snap = haierSnapshot;
  const loading = snap === null;
  const loggedIn = !!snap?.loggedIn;
  const section = node('section', 'third-brand');
  const head = node('div', 'third-brand-head');
  head.append(node('span', 'third-brand-icon haier', '海'));
  const titles = node('div', 'third-brand-head-text');
  titles.append(
    node('h2', '', '海尔智家 / 热水器'),
    node('span', 'supporting', loading ? '正在读取…' : loggedIn ? (snap?.phone || '已登录') : '未登录'),
  );
  head.append(titles);
  if (loggedIn && !loading) {
    const actions = node('div', 'third-brand-head-actions');
    const refresh = node('button', 'third-mini', haierBusy ? '同步中' : '刷新');
    refresh.type = 'button';
    refresh.disabled = haierBusy;
    refresh.addEventListener('click', () => { void refreshHaier(true); });
    const logout = node('button', 'third-mini', '退出');
    logout.type = 'button';
    logout.disabled = haierBusy;
    logout.addEventListener('click', () => { void doHaierLogout(); });
    actions.append(refresh, logout);
    head.append(actions);
  }
  section.append(head);

  const message = haierError || snap?.error || '';
  if (message) section.append(node('p', 'third-error', message));

  if (loading) {
    section.append(node('p', 'third-account', '正在读取海尔账号…'));
    return section;
  }

  if (!loggedIn) {
    const phone = bindHaierInput('phone', '海尔智家手机号', 'tel', 'tel');
    phone.maxLength = 11;
    phone.disabled = haierBusy;
    const password = bindHaierInput('password', '海尔智家登录密码', 'password', 'text');
    password.disabled = haierBusy;
    password.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submitHaierLogin();
      }
    });
    const login = node('button', 'filled third-submit', haierBusy ? '登录中…' : '登录海尔智家');
    login.type = 'button';
    login.disabled = haierBusy;
    login.addEventListener('click', submitHaierLogin);
    section.append(phone, password, login, node('p', 'heater-login-tip', '用海尔智家 App 的手机号和密码登录，账号状态只保存在本机。'));
    return section;
  }

  const who = snap?.phone ? `账号 ${snap.phone}` : '已登录';
  const devices = haierHeaters(snap);
  const stateText = snap?.connected ? `已同步 ${devices.length} 台设备` : '正在连接海尔网关…';
  section.append(node('p', 'third-account', `${who} · ${stateText}`));
  if (!devices.length) {
    section.append(node('div', 'third-empty', snap?.connected ? '这个海尔账号下还没有热水器设备。' : '正在读取海尔热水器…'));
    return section;
  }
  const list = node('div', 'heater-devices');
  for (const device of devices) list.append(renderHeaterDevice(device, !!snap?.connected));
  section.append(list);
  return section;
}

function submitHaierLogin() {
  void doHaierLogin(String(haierForm.phone || '').trim(), String(haierForm.password || ''));
}

async function loadHaierSnapshot() {
  if (haierLoading) {
    haierLoadAgain = true;
    return;
  }
  haierLoading = true;
  try {
    do {
      haierLoadAgain = false;
      try {
        const next = await invoke('haier_snapshot');
        if (next) {
          haierSnapshot = next;
          haierError = next.error || '';
        }
      } catch (error) {
        if (!haierSnapshot) haierError = haierErrorMessage(error);
      }
    } while (haierLoadAgain);
  } finally {
    haierLoading = false;
    renderHaierIfVisible();
  }
}

async function refreshHaier(manual = false) {
  if (haierBusy) return;
  if (!haierSnapshot?.loggedIn) {
    await loadHaierSnapshot();
    return;
  }
  haierBusy = true;
  haierError = '';
  if (manual) renderHaierIfVisible();
  try {
    const next = await invoke('haier_refresh');
    if (next) {
      haierSnapshot = next;
      haierError = next.error || '';
    }
  } catch (error) {
    haierError = haierErrorMessage(error);
  } finally {
    haierBusy = false;
    renderHaierIfVisible();
  }
}

async function controlHaier(deviceId, values) {
  if (haierBusy) return;
  haierBusy = true;
  haierError = '';
  renderHaierIfVisible();
  try {
    await invoke('haier_set', { deviceId, values });
    // 网关下发后稍等一下再拉一次快照，让界面拿到设备确认后的状态。
    await new Promise(resolve => setTimeout(resolve, 700));
    const next = await invoke('haier_refresh');
    if (next) {
      haierSnapshot = next;
      haierError = next.error || '';
    }
  } catch (error) {
    haierError = haierErrorMessage(error);
  } finally {
    haierBusy = false;
    renderHaierIfVisible();
  }
}

async function doHaierLogin(phone, password) {
  if (haierBusy) return;
  if (!phone || !password) {
    haierError = '请输入海尔智家手机号和密码。';
    renderHaierIfVisible();
    return;
  }
  haierBusy = true;
  haierError = '';
  renderHaierIfVisible();
  try {
    const next = await invoke('haier_login', { phone, password });
    if (next) {
      haierSnapshot = next;
      haierError = next.error || '';
    }
    haierForm.password = '';
  } catch (error) {
    haierError = haierErrorMessage(error);
  } finally {
    haierBusy = false;
    renderHaierIfVisible();
  }
}

async function doHaierLogout() {
  if (haierBusy) return;
  haierBusy = true;
  haierError = '';
  renderHaierIfVisible();
  try {
    const next = await invoke('haier_logout');
    if (next) haierSnapshot = next;
    haierError = '';
    haierForm.password = '';
  } catch (error) {
    haierError = haierErrorMessage(error);
  } finally {
    haierBusy = false;
    renderHaierIfVisible();
  }
}

/* ---------- 第三方摄像头：小翼管家 / 和家亲 ---------- */
const thirdSnapshot = {
  xiaoyi: { loggedIn: false, account: '', connected: false, loading: false, error: '', devices: [], smsSent: false },
  hejiaqin: { loggedIn: false, account: '', connected: false, loading: false, error: '', devices: [], smsSent: false },
  unicom: { loggedIn: false, account: '', connected: false, loading: false, error: '', devices: [], smsSent: false },
};
const thirdBusy = { xiaoyi: '', hejiaqin: '', unicom: '' };
const thirdLocalError = { xiaoyi: '', hejiaqin: '', unicom: '' };
const thirdForm = {
  xiaoyiMobile: '', xiaoyiCode: '',
  hejiaqinPhone: '', hejiaqinCode: '', hejiaqinPassword: '',
  unicomToken: '',
};
let hejiaqinLoginMode = 'password';
let thirdEventTimer = 0;

function node(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text !== undefined) item.textContent = text;
  return item;
}

function normalizeThirdSnapshot(provider, raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  return {
    loggedIn: Boolean(value.loggedIn),
    account: value.account ? String(value.account) : value.mobile ? String(value.mobile) : '',
    connected: Boolean(value.connected),
    loading: Boolean(value.loading),
    error: value.error ? String(value.error) : '',
    devices: Array.isArray(value.devices) ? value.devices : [],
    smsSent: Boolean(value.smsSent),
  };
}

function thirdSignature() {
  const part = (provider) => {
    const snap = thirdSnapshot[provider];
    return `${snap.loggedIn ? 1 : 0}:${snap.devices.map((device) => `${device.id}:${device.online ? 1 : 0}`).join(',')}`;
  };
  return `${part('xiaoyi')}|${part('hejiaqin')}|${part('unicom')}`;
}

async function loadThirdSnapshots() {
  const [xiaoyi, hejiaqin, unicom] = await Promise.all([
    invoke('xiaoyi_snapshot').catch(() => null),
    invoke('hejiaqin_snapshot').catch(() => null),
    invoke('unicom_snapshot').catch(() => null),
  ]);
  if (xiaoyi) thirdSnapshot.xiaoyi = normalizeThirdSnapshot('xiaoyi', xiaoyi);
  if (hejiaqin) thirdSnapshot.hejiaqin = normalizeThirdSnapshot('hejiaqin', hejiaqin);
  if (unicom) thirdSnapshot.unicom = normalizeThirdSnapshot('unicom', unicom);
}

function thirdMessage(provider) {
  const snap = thirdSnapshot[provider];
  const busy = thirdBusy[provider];
  const local = thirdLocalError[provider];
  if (local) return local;
  if (snap.error) return snap.error;
  if (busy === 'send') return '正在发送验证码…';
  if (busy === 'login' || busy === 'password') return '正在登录…';
  if (busy === 'refresh') return '正在同步摄像头清单…';
  if (snap.smsSent && !snap.loggedIn) return '验证码已发送，请查收短信。';
  return '';
}

function bindThirdInput(key, placeholder, type = 'text', inputmode = 'text') {
  const input = node('input', 'field');
  input.type = type;
  input.inputMode = inputmode;
  input.placeholder = placeholder;
  input.autocomplete = type === 'password' ? 'current-password' : 'off';
  input.value = thirdForm[key] || '';
  input.addEventListener('input', () => { thirdForm[key] = input.value; });
  return input;
}

async function thirdAction(provider, kind, action) {
  if (thirdBusy[provider]) return;
  thirdBusy[provider] = kind;
  thirdLocalError[provider] = '';
  if (thirdScreenVisible) renderThird();
  try {
    const raw = await action();
    if (raw) thirdSnapshot[provider] = normalizeThirdSnapshot(provider, raw);
    if (kind === 'login' || kind === 'password') {
      if (provider === 'xiaoyi') {
        thirdForm.xiaoyiCode = '';
      } else if (provider === 'hejiaqin') {
        thirdForm.hejiaqinCode = '';
        thirdForm.hejiaqinPassword = '';
      }
    }
  } catch (error) {
    thirdLocalError[provider] = String(error?.message || error);
  } finally {
    thirdBusy[provider] = '';
    if (thirdScreenVisible) renderThird();
    syncWallAfterThirdChange();
  }
}

function validatePhone(value) {
  return /^\d{11}$/.test(String(value || '').trim());
}

function xiaoyiSendCode() {
  const mobile = String(thirdForm.xiaoyiMobile || '').trim();
  if (!validatePhone(mobile)) {
    thirdLocalError.xiaoyi = '请输入 11 位手机号。';
    renderThird();
    return;
  }
  void thirdAction('xiaoyi', 'send', () => invoke('xiaoyi_send_code', { mobile }));
}

function xiaoyiLogin() {
  const mobile = String(thirdForm.xiaoyiMobile || '').trim();
  const code = String(thirdForm.xiaoyiCode || '').trim();
  if (!validatePhone(mobile)) {
    thirdLocalError.xiaoyi = '请输入 11 位手机号。';
    renderThird();
    return;
  }
  if (!code) {
    thirdLocalError.xiaoyi = '请输入短信验证码。';
    renderThird();
    return;
  }
  void thirdAction('xiaoyi', 'login', () => invoke('xiaoyi_login', { mobile, code }));
}

function unicomLogin() {
  const token = String(thirdForm.unicomToken || '').trim();
  if (token.length < 16) {
    thirdLocalError.unicom = '请粘贴完整的 token_online。';
    renderThird();
    return;
  }
  void thirdAction('unicom', 'login', () => invoke('unicom_login', { tokenOnline: token }));
}

function hejiaqinSendCode() {
  const phone = String(thirdForm.hejiaqinPhone || '').trim();
  if (!validatePhone(phone)) {
    thirdLocalError.hejiaqin = '请输入 11 位手机号。';
    renderThird();
    return;
  }
  void thirdAction('hejiaqin', 'send', () => invoke('hejiaqin_send_code', { phone }));
}

function hejiaqinLogin() {
  const phone = String(thirdForm.hejiaqinPhone || '').trim();
  if (!validatePhone(phone)) {
    thirdLocalError.hejiaqin = '请输入 11 位手机号。';
    renderThird();
    return;
  }
  if (hejiaqinLoginMode === 'password') {
    const password = String(thirdForm.hejiaqinPassword || '');
    if (!password) {
      thirdLocalError.hejiaqin = '请输入登录密码。';
      renderThird();
      return;
    }
    void thirdAction('hejiaqin', 'password', () => invoke('hejiaqin_password_login', { phone, password }));
  } else {
    const code = String(thirdForm.hejiaqinCode || '').trim();
    if (!code) {
      thirdLocalError.hejiaqin = '请输入短信验证码。';
      renderThird();
      return;
    }
    void thirdAction('hejiaqin', 'login', () => invoke('hejiaqin_login', { phone, code }));
  }
}

function thirdCodeRow(provider, key, busyKind) {
  const row = node('div', 'third-code-row');
  const input = bindThirdInput(key, '短信验证码', 'text', 'numeric');
  input.maxLength = 8;
  row.append(input);
  const send = node('button', 'outlined third-send',
    thirdBusy[provider] === busyKind ? '发送中…' : thirdSnapshot[provider].smsSent ? '重新发送' : '发送验证码');
  send.type = 'button';
  send.disabled = Boolean(thirdBusy[provider]);
  send.addEventListener('click', () => { provider === 'xiaoyi' ? xiaoyiSendCode() : hejiaqinSendCode(); });
  row.append(send);
  return row;
}

/* ---------- 第三方摄像头：萤石 EZVIZ（云账号，只读设备清单） ---------- */
let ezvizState = {
  loggedIn: false, account: '', connected: false, loading: false, error: '',
  devices: [], codeRequired: false, codeChannel: '', smsSent: false,
};
let ezvizBusy = '';
let ezvizLocalError = '';
const ezvizForm = { account: '', password: '', code: '' };

function normalizeEzvizSnapshot(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const devices = Array.isArray(value.devices) ? value.devices : [];
  return {
    loggedIn: Boolean(value.loggedIn),
    account: value.account ? String(value.account) : '',
    connected: Boolean(value.connected),
    loading: Boolean(value.loading),
    error: value.error ? String(value.error) : '',
    codeRequired: Boolean(value.codeRequired),
    codeChannel: value.codeChannel === 'sms' ? 'sms' : value.codeChannel === 'trustedDevice' ? 'trustedDevice' : '',
    smsSent: Boolean(value.smsSent),
    devices: devices.map((device) => ({
      id: String(device.id || ''),
      name: String(device.name || '萤石设备'),
      categoryLabel: String(device.categoryLabel || ''),
      model: String(device.model || ''),
      firmware: String(device.firmware || ''),
      online: Boolean(device.online),
    })),
  };
}

async function loadEzvizSnapshot() {
  try {
    const raw = await invoke('ezviz_snapshot');
    if (raw) ezvizState = normalizeEzvizSnapshot(raw);
  } catch { /* 保持当前状态 */ }
}

async function ezvizAction(kind, action) {
  if (ezvizBusy) return;
  ezvizBusy = kind;
  ezvizLocalError = '';
  if (thirdScreenVisible) renderThird();
  try {
    const raw = await action();
    if (raw) ezvizState = normalizeEzvizSnapshot(raw);
    if (kind === 'login') ezvizForm.code = '';
    if (kind === 'send') ezvizState.smsSent = true;
  } catch (error) {
    ezvizLocalError = String(error?.message || error);
  } finally {
    ezvizBusy = '';
    if (thirdScreenVisible) renderThird();
  }
}

function bindEzvizInput(key, placeholder, type = 'text', inputmode = 'text') {
  const input = node('input', 'field');
  input.type = type;
  input.inputMode = inputmode;
  input.placeholder = placeholder;
  input.autocomplete = type === 'password' ? 'current-password' : 'off';
  input.value = ezvizForm[key] || '';
  input.addEventListener('input', () => { ezvizForm[key] = input.value; });
  return input;
}

function ezvizCard() {
  const state = ezvizState;
  const busy = Boolean(ezvizBusy);
  const section = node('section', 'third-brand');
  const head = node('div', 'third-brand-head');
  head.append(node('span', 'third-brand-icon ezviz', '石'));
  const titles = node('div', 'third-brand-head-text');
  titles.append(
    node('h2', '', '萤石 EZVIZ'),
    node('span', 'supporting', state.loggedIn ? (state.account || '已登录') : '未登录'),
  );
  head.append(titles);
  if (state.loggedIn) {
    const actions = node('div', 'third-brand-head-actions');
    const refresh = node('button', 'third-mini', ezvizBusy === 'refresh' ? '同步中' : '刷新');
    refresh.type = 'button';
    refresh.disabled = busy;
    refresh.addEventListener('click', () => { void ezvizAction('refresh', () => invoke('ezviz_refresh')); });
    const logout = node('button', 'third-mini', '退出');
    logout.type = 'button';
    logout.disabled = busy;
    logout.addEventListener('click', () => { void ezvizAction('logout', () => invoke('ezviz_logout')); });
    actions.append(refresh, logout);
    head.append(actions);
  }
  section.append(head);

  const message = ezvizLocalError
    || state.error
    || (ezvizBusy === 'login' ? '正在登录萤石账号…'
      : ezvizBusy === 'refresh' ? '正在同步萤石设备清单…'
        : ezvizBusy === 'send' ? '正在重新发送验证码…' : '');
  if (message) section.append(node('p', 'third-error', message));

  if (!state.loggedIn) {
    const account = bindEzvizInput('account', '萤石账号（手机号 / 邮箱）', 'text', 'text');
    account.disabled = busy;
    section.append(account);
    const password = bindEzvizInput('password', '萤石密码', 'password', 'text');
    password.disabled = busy;
    section.append(password);
    const row = node('div', 'third-code-row');
    const code = bindEzvizInput('code', '验证码（首次登录可能需要）', 'text', 'numeric');
    code.maxLength = 12;
    code.disabled = busy;
    const send = node('button', 'outlined third-send', ezvizBusy === 'send' ? '发送中…' : ezvizState.smsSent ? '重新发送' : '发送验证码');
    send.type = 'button';
    send.disabled = busy;
    send.addEventListener('click', () => {
      if (!String(ezvizForm.account || '').trim() || !String(ezvizForm.password || '')) {
        ezvizLocalError = '请先输入萤石账号和密码，再发送验证码。';
        renderThird();
        return;
      }
      void ezvizAction('send', () => invoke('ezviz_send_code'));
    });
    row.append(code, send);
    section.append(row);
    const login = node('button', 'filled third-submit', ezvizBusy === 'login' ? '登录中…' : '登录萤石 EZVIZ');
    login.type = 'button';
    login.disabled = busy;
    login.addEventListener('click', () => {
      const account = String(ezvizForm.account || '').trim();
      const password = String(ezvizForm.password || '');
      if (!account || !password) {
        ezvizLocalError = '请输入萤石账号和密码。';
        renderThird();
        return;
      }
      const code = String(ezvizForm.code || '').trim();
      void ezvizAction('login', () => invoke('ezviz_login', { account, password, code: code || null }));
    });
    section.append(login);
    section.append(node('p', 'heater-login-tip', state.codeRequired
      ? (state.codeChannel === 'sms'
        ? '账号开启了终端绑定，验证码已通过短信发到绑定手机，填好后点登录。'
        : '已向萤石 App 推送安全验证码（不是普通短信），请到萤石 App 的安全验证 / 消息里查看后填写。')
      : '用萤石云 App 的账号和密码登录，账号只保存在本机。安卓端目前读取设备清单与在线状态，暂不播放画面。'));
    return section;
  }

  const stateText = state.connected
    ? `已同步 ${state.devices.length} 台设备`
    : ezvizBusy === 'refresh'
      ? '正在同步设备清单…'
      : '账号已登录，点刷新获取设备';
  section.append(node('p', 'third-account', `${state.account || '已登录'} · ${stateText}`));
  if (state.devices.length) {
    const list = node('div', 'third-devices');
    for (const device of state.devices) {
      const row = node('div', 'third-device');
      const info = node('div', 'third-device-info');
      info.append(
        node('span', 'third-device-name', device.name || '萤石设备'),
        node('span', 'third-device-meta', [device.categoryLabel, device.model, device.firmware].filter(Boolean).join(' · ') || '萤石设备'),
      );
      row.append(info, node('span', `heater-badge${device.online ? ' is-online' : ''}`, device.online ? '在线' : '离线'));
      list.append(row);
    }
    section.append(list);
  } else {
    section.append(node('div', 'third-empty', '账号已登录，但暂时没有获取到设备。可以点上方「刷新」重试。'));
  }
  section.append(node('p', 'heater-login-tip', '萤石云账号用于读取设备清单与在线状态；安卓端暂不播放萤石画面。'));
  return section;
}

const THIRD_BRANDS = {
  xiaoyi: { icon: '翼', iconClass: '', title: '小翼管家 / 天翼看家' },
  hejiaqin: { icon: '亲', iconClass: ' hejiaqin', title: '和家亲 / 移动爱家' },
  unicom: { icon: '联', iconClass: ' unicom', title: '联通看家 / 联通智家' },
};

function thirdCard(provider) {
  const snap = thirdSnapshot[provider];
  const busy = Boolean(thirdBusy[provider]);
  const meta = THIRD_BRANDS[provider];
  const section = node('section', 'third-brand');
  const head = node('div', 'third-brand-head');
  head.append(
    node('span', `third-brand-icon${meta.iconClass}`, meta.icon),
  );
  const titles = node('div', 'third-brand-head-text');
  titles.append(
    node('h2', '', meta.title),
    node('span', 'supporting', snap.loggedIn ? (snap.account || '已登录') : '未登录'),
  );
  head.append(titles);
  if (snap.loggedIn) {
    const actions = node('div', 'third-brand-head-actions');
    const refresh = node('button', 'third-mini', thirdBusy[provider] === 'refresh' ? '同步中' : '刷新');
    refresh.type = 'button';
    refresh.disabled = busy;
    refresh.addEventListener('click', () => {
      void thirdAction(provider, 'refresh', () => invoke(`${provider}_refresh`));
    });
    const logout = node('button', 'third-mini', '退出');
    logout.type = 'button';
    logout.disabled = busy;
    logout.addEventListener('click', () => {
      void thirdAction(provider, 'logout', () => invoke(`${provider}_logout`));
    });
    actions.append(refresh, logout);
    head.append(actions);
  }
  section.append(head);

  const message = thirdMessage(provider);
  if (message) {
    section.append(node('p', provider === 'xiaoyi' ? 'third-error' : 'third-error', message));
  }

  if (!snap.loggedIn) {
    if (provider === 'xiaoyi') {
      const mobile = bindThirdInput('xiaoyiMobile', '手机号（小翼管家账号）', 'tel', 'tel');
      mobile.maxLength = 11;
      mobile.disabled = busy;
      section.append(mobile);
      const row = thirdCodeRow(provider, 'xiaoyiCode', 'send');
      for (const input of row.querySelectorAll('input')) input.disabled = busy;
      section.append(row);
      const login = node('button', 'filled third-submit', thirdBusy.xiaoyi === 'login' ? '登录中…' : '登录小翼管家');
      login.type = 'button';
      login.disabled = busy;
      login.addEventListener('click', xiaoyiLogin);
      section.append(login);
      section.append(node('p', 'heater-login-tip', '用绑定了天翼看家摄像头的小翼管家手机号接收短信验证码登录。'));
    } else if (provider === 'unicom') {
      const area = node('textarea', 'field third-token');
      area.rows = 3;
      area.placeholder = '在这里粘贴 token_online';
      area.spellcheck = false;
      area.value = String(thirdForm.unicomToken || '');
      area.disabled = busy;
      area.addEventListener('input', () => { thirdForm.unicomToken = area.value.trim(); });
      section.append(area);
      const login = node('button', 'filled third-submit', thirdBusy.unicom === 'login' ? '登录中…' : '登录联通看家');
      login.type = 'button';
      login.disabled = busy;
      login.addEventListener('click', unicomLogin);
      section.append(login);
      section.append(node('p', 'heater-login-tip', '联通看家没有账号密码登录：在联通智家 → 看家里（或 we.wo.cn 网页版）抓 loginxhm.10010.com/mobileService/onLine.htm 请求体中的 token_online 粘到这里，长期有效，只保存在本机。'));
    } else {
      const tabs = node('div', 'third-tabs');
      for (const [mode, label] of [['password', '密码登录'], ['sms', '验证码登录']]) {
        const tab = node('button', mode === hejiaqinLoginMode ? 'is-active' : '', label);
        tab.type = 'button';
        tab.disabled = busy;
        tab.addEventListener('click', () => { hejiaqinLoginMode = mode; thirdLocalError.hejiaqin = ''; renderThird(); });
        tabs.append(tab);
      }
      section.append(tabs);
      const phone = bindThirdInput('hejiaqinPhone', '手机号（和家亲账号）', 'tel', 'tel');
      phone.maxLength = 11;
      phone.disabled = busy;
      section.append(phone);
      if (hejiaqinLoginMode === 'password') {
        const password = bindThirdInput('hejiaqinPassword', '登录密码', 'password', 'text');
        password.disabled = busy;
        section.append(password);
      } else {
        const row = thirdCodeRow(provider, 'hejiaqinCode', 'send');
        for (const input of row.querySelectorAll('input')) input.disabled = busy;
        section.append(row);
      }
      const login = node('button', 'filled third-submit',
        thirdBusy.hejiaqin === 'login' || thirdBusy.hejiaqin === 'password' ? '登录中…' : '登录和家亲');
      login.type = 'button';
      login.disabled = busy;
      login.addEventListener('click', hejiaqinLogin);
      section.append(login);
      section.append(node('p', 'heater-login-tip', '使用中国移动和家亲 / 移动爱家账号登录，账号信息只保存在本机。'));
    }
    return section;
  }

  const stateText = snap.connected
    ? `已同步 ${snap.devices.length} 台摄像头`
    : snap.loading || thirdBusy[provider] === 'refresh'
      ? '正在同步摄像头清单…'
      : '账号已登录，点刷新获取摄像头';
  section.append(node('p', 'third-account', `${snap.account || '已登录'} · ${stateText}`));
  if (snap.devices.length) {
    const list = node('div', 'third-devices');
    for (const device of snap.devices) {
      const row = node('div', `third-device${device.shared ? ' is-shared' : ''}`);
      const info = node('div', 'third-device-info');
      info.append(
        node('span', 'third-device-name', device.name || '摄像头'),
        node('span', 'third-device-meta', [device.shared ? '共享' : '', device.model, device.channel ? `通道 ${device.channel}` : '', device.categoryLabel, device.firmware].filter(Boolean).join(' · ') || '第三方摄像头'),
      );
      row.append(info, node('span', `heater-badge${device.online ? ' is-online' : ''}`, device.online ? '在线' : '离线'));
      list.append(row);
    }
    section.append(list);
  } else {
    section.append(node('div', 'third-empty', '账号已登录，但暂时没有获取到摄像头。可以点上方「刷新」重试。'));
  }
  const actions = node('div', 'third-actions');
  const view = node('button', 'filled', `在九宫格查看（${snap.devices.length} 台）`);
  view.type = 'button';
  view.disabled = busy || !snap.devices.length;
  view.addEventListener('click', () => { void openThirdPartyWall(provider); });
  actions.append(view);
  section.append(actions);
  return section;
}

function renderThird() {
  const cards = el('third-cards');
  if (!cards) return;
  cards.replaceChildren(haierCard(), thirdCard('xiaoyi'), thirdCard('hejiaqin'), thirdCard('unicom'), ezvizCard());
}

async function openThird() {
  if (!thirdScreenVisible) return;
  await Promise.all([loadThirdSnapshots(), loadHaierSnapshot(), loadEzvizSnapshot()]);
  if (!thirdScreenVisible) return;
  renderThird();
  if (haierSnapshot?.loggedIn) void refreshHaier(false);
  const loggedIn = Object.keys(thirdSnapshot).filter((provider) => thirdSnapshot[provider].loggedIn && !thirdSnapshot[provider].connected && !thirdSnapshot[provider].loading);
  for (const provider of loggedIn) {
    void thirdAction(provider, 'refresh', () => invoke(`${provider}_refresh`));
  }
}

async function refreshThirdAll() {
  void refreshHaier(true);
  const providers = ['xiaoyi', 'hejiaqin', 'unicom'].filter((provider) => thirdSnapshot[provider].loggedIn);
  if (!providers.length) {
    await loadThirdSnapshots();
    if (thirdScreenVisible) renderThird();
    flash('还没有登录第三方摄像头账号');
    return;
  }
  await Promise.all(providers.map((provider) => thirdAction(provider, 'refresh', () => invoke(`${provider}_refresh`))));
}

async function openThirdPartyWall(provider) {
  if (!currentHomeId) {
    try {
      const homes = await invoke('mobile_homes', { force: false });
      if (homes.length) currentHomeId = homes[0].id;
    } catch { /* 保持当前状态 */ }
  }
  show('wall');
  await loadHome(currentHomeId, provider);
}

function syncWallAfterThirdChange() {
  if (screens.wall.classList.contains('hidden')) return;
  if (thirdSignature() === wallThirdSignature) return;
  const loadedKey = `${currentHomeId}|${activeThirdProvider}`;
  if (loadedKey !== wallLoadedKey && activeThirdProvider) return;
  window.clearTimeout(thirdEventTimer);
  thirdEventTimer = window.setTimeout(() => {
    if (!screens.wall.classList.contains('hidden') && currentHomeId && thirdSignature() !== wallThirdSignature) {
      void loadHome(currentHomeId, activeThirdProvider);
    }
  }, 300);
}

async function handleThirdChanged() {
  await loadThirdSnapshots();
  if (thirdScreenVisible) renderThird();
  syncWallAfterThirdChange();
}

el('third-refresh').addEventListener('click', () => void refreshThirdAll());
void listen('xiaoyi-changed', () => void handleThirdChanged()).catch(() => {});
void listen('hejiaqin-changed', () => void handleThirdChanged()).catch(() => {});
void listen('unicom-changed', () => void handleThirdChanged()).catch(() => {});
void listen('ezviz-changed', () => { void (async () => { await loadEzvizSnapshot(); if (thirdScreenVisible) renderThird(); })(); }).catch(() => {});

void listen('haier-changed', () => {
  if (!thirdScreenVisible) return;
  window.clearTimeout(haierEventTimer);
  haierEventTimer = window.setTimeout(() => {
    if (thirdScreenVisible && !haierBusy) void loadHaierSnapshot();
  }, 250);
}).catch(() => {});

el('tab-wall').addEventListener('click', () => {
  show('wall');
  const loadedKey = `${currentHomeId}|${activeThirdProvider}`;
  if (loadedKey !== wallLoadedKey || thirdSignature() !== wallThirdSignature) {
    void loadHome(currentHomeId, activeThirdProvider);
  }
});
el('tab-dash').addEventListener('click', () => {
  show('dash');
  void loadDashboard(currentHomeId);
});
el('tab-third').addEventListener('click', () => {
  show('third');
  void openThird();
});
el('dash-refresh').addEventListener('click', () => void loadDashboard(currentHomeId, true));
el('dash-home').addEventListener('change', (event) => {
  currentHomeId = event.target.value;
  activeThirdProvider = '';
  el('home').value = currentHomeId;
  void loadDashboard(currentHomeId);
});
el('sheet-close').addEventListener('click', closeSheet);
el('sheet').addEventListener('click', (event) => {
  if (event.target === el('sheet')) closeSheet();
});

/* ---------- 分屏档位：4 / 9 / 16 / 25 / 36，排布与桌面端一致 ---------- */
function updatePresetBtn() {
  el('preset-btn').textContent = `${wallPreset} 路`;
}
function renderPresetOptions() {
  const list = el('preset-list');
  list.innerHTML = '';
  for (const preset of monitorPresets) {
    const { columns, rows } = monitorPresetGrid(preset);
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'preset-option' + (preset === wallPreset ? ' is-active' : '');
    const title = document.createElement('span');
    title.textContent = `${preset} 路`;
    const desc = document.createElement('span');
    desc.className = 'preset-grid-desc';
    desc.textContent = `${columns} × ${rows}`;
    option.append(title, desc);
    option.addEventListener('click', () => {
      setWallPreset(preset);
      updatePresetBtn();
      closePresetSheet();
      void loadHome(currentHomeId, activeThirdProvider);
    });
    list.appendChild(option);
  }
}
function openPresetSheet() {
  renderPresetOptions();
  el('preset-sheet').classList.remove('hidden');
}
function closePresetSheet() {
  el('preset-sheet').classList.add('hidden');
}
el('preset-btn').addEventListener('click', openPresetSheet);
el('preset-close').addEventListener('click', closePresetSheet);
el('preset-sheet').addEventListener('click', (event) => {
  if (event.target === el('preset-sheet')) closePresetSheet();
});
updatePresetBtn();

/* ---------- 画面填充：铺满（裁边、格子间无缝）/ 完整（等比缩放、看全画面） ---------- */
const FILL_KEY = 'mijia.wall-fill.mobile';
// 默认用「完整」：格子贴合视频真实比例，既没有上下黑边也不裁切画面。
// 老用户之前手动选过的偏好（铺满/完整）继续保留。
let wallFill = localStorage.getItem(FILL_KEY) === 'cover' ? 'cover' : 'contain';
function applyFill() {
  el('grid').classList.toggle('fill-contain', wallFill === 'contain');
  el('fill-btn').textContent = wallFill === 'cover' ? '铺满' : '完整';
  try { localStorage.setItem(FILL_KEY, wallFill); } catch { /* 存储不可用时仅当次生效 */ }
  wall.layoutTiles();
}
el('fill-btn').addEventListener('click', () => {
  wallFill = wallFill === 'cover' ? 'contain' : 'cover';
  applyFill();
});
// 原生 HEVC 层拿到真实视频尺寸后回传，让对应格子和原生画面一起按比例贴合。
window.__mijiaNativeSize = (nativeId, width, height) => {
  for (const tile of wall.tiles.values()) {
    if (tile.nativeId === nativeId) tile.setAspect(width, height);
  }
};
applyFill();

let loginTimer;
let loginDeadline = 0;
// 会话已经拿到了，这一步只是读设备清单。它失败不能算“扫码失败”——那张二维码
// 的票据服务端已经用掉，再拿它轮询永远回不来，界面就会卡在二维码页进不去。
async function enterWallAfterLogin() {
  try {
    await enterWall();
    return true;
  } catch (error) {
    const message = String(error?.message || error);
    clearTimeout(loginTimer);
    el('login-status').textContent = `已登录，但读取设备失败：${message}（点「刷新二维码」可重新登录）`;
    show('login');
    return false;
  }
}
async function startLogin() {
  clearTimeout(loginTimer);
  el('login-status').textContent = '正在获取二维码…';
  try {
    const view = await invoke('mobile_start_login');
    el('qr').src = view.qrDataUrl;
    loginDeadline = Date.now() + Math.max(30, view.expiresAt * 1000 - Date.now() - 10000);
    el('login-status').textContent = '等待扫码…（在手机上确认后会自动进入）';
    pollLogin(view.attemptId);
  } catch (error) {
    el('login-status').textContent = `二维码获取失败：${error?.message || error}`;
    loginTimer = setTimeout(() => void startLogin(), 5000);
  }
}

async function pollLogin(attemptId) {
  if (loginDeadline && Date.now() > loginDeadline) {
    // 二维码寿命只剩十几秒时主动换一张，避免用户拿旧码去扫提示“已过期”。
    void startLogin();
    return;
  }
  try {
    const result = await invoke('mobile_poll_login', { attemptId });
    if (result.status === 'success') {
      el('login-status').textContent = '登录成功';
      clearTimeout(loginTimer);
      await enterWallAfterLogin();
      return;
    }
    if (result.status === 'expired') {
      el('login-status').textContent = '二维码已过期，正在换新码…';
      loginTimer = setTimeout(() => void startLogin(), 800);
      return;
    }
    el('login-status').textContent = '等待扫码…（在手机上确认后会自动进入）';
    loginTimer = setTimeout(() => pollLogin(attemptId), 1200);
  } catch (error) {
    const message = String(error?.message || error);
    const kind = String(error?.kind || '');
    // 长轮询还没返回时重复请求会被判 busy，这不是失败。
    if (message.includes('正在确认扫码结果')) {
      loginTimer = setTimeout(() => pollLogin(attemptId), 600);
      return;
    }
    // 终止性失败：票据已被服务端消耗、后端已丢弃这张二维码。再用同一个 attemptId
    // 轮询永远不会成功（之前就是这样一直卡在“正在重试”里出不来），直接换新码。
    const terminal = error?.retryable === false
      || kind === 'staleContext'
      || message.includes('请刷新二维码')
      || message.includes('已过期')
      || message.includes('无法识别');
    if (terminal) {
      el('login-status').textContent = `登录未完成：${message}（正在换新码）`;
      loginTimer = setTimeout(() => void startLogin(), 1500);
      return;
    }
    el('login-status').textContent = `确认失败：${message}${kind ? `［${kind}］` : ''}（正在重试）`;
    loginTimer = setTimeout(() => pollLogin(attemptId), 2000);
  }
}

let accountBusy = false;
async function accountLogin() {
  if (accountBusy) return;
  const user = String(el('acct-user').value || '').trim();
  const password = String(el('acct-pass').value || '');
  const captcha = String(el('acct-captcha').value || '').trim();
  if (!user || !password) {
    el('acct-status').textContent = '请填写小米账号和登录密码。';
    return;
  }
  accountBusy = true;
  el('acct-submit').disabled = true;
  el('acct-status').textContent = '正在登录…';
  try {
    const outcome = await invoke('mobile_password_login', {
      user,
      password,
      captcha: captcha ? captcha : undefined,
    });
    if (outcome.status === 'ok') {
      el('acct-status').textContent = '登录成功';
      clearTimeout(loginTimer);
      await enterWallAfterLogin();
      return;
    }
    if (outcome.status === 'needCaptcha') {
      el('acct-captcha-row').classList.remove('hidden');
      el('acct-captcha-img').src = outcome.image;
      el('acct-captcha').value = '';
      el('acct-status').textContent = '请输入右侧图形验证码，再点一次登录。';
      return;
    }
    el('acct-status').textContent = outcome.message || '登录未完成，请改用扫码登录。';
  } catch (error) {
    const message = String(error?.message || error);
    // 需要图形验证码时后端会返回带图片的结果，走到这里是网络或账号问题。
    el('acct-status').textContent = `登录失败：${message}`;
  } finally {
    accountBusy = false;
    el('acct-submit').disabled = false;
  }
}

el('acct-submit').addEventListener('click', () => void accountLogin());
el('login-web').addEventListener('click', async () => {
  el('login-status').textContent = '正在打开小米官方登录页…';
  clearTimeout(loginTimer);
  try {
    await invoke('mobile_web_login');
  } catch (error) {
    el('login-status').textContent = `打不开官方登录页：${error?.message || error}`;
    void startLogin();
  }
});

el('login-refresh').addEventListener('click', () => void startLogin());
el('reload').addEventListener('click', () => {
  const homeId = el('home').value;
  if (homeId) void loadHome(homeId, activeThirdProvider);
});
el('provider-clear').addEventListener('click', () => {
  if (currentHomeId) void loadHome(currentHomeId, '');
});
el('home').addEventListener('change', (event) => void loadHome(event.target.value, ''));
el('logout').addEventListener('click', async () => {
  wall.close();
  // 看板缓存与片段封面都是上一账号的设备和真实画面，退出时必须清干净，
  // 否则换账号/换人用同一台手机会先看到别人的家庭（审查报告 S11）。
  try {
    localStorage.removeItem(DASH_CACHE_KEY);
    localStorage.removeItem(THUMB_STORE_KEY);
    localStorage.removeItem('mijia.mobile.current-home');
    // 回放位置记忆是按摄像头 did 存的，里面还带着对方的日期和片段时刻，
    // 换账号后不该让下一个人看到上一家的回放足迹，这里一并清掉。
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('mehome.pb.pos.')) localStorage.removeItem(key);
    }
    thumbStore.clear();
  } catch {
    /* 存储不可用时没有可清的东西 */
  }
  // 表单里的手机号、验证码、密码、联通 token 也不留在内存和输入框里。
  for (const key of Object.keys(thirdForm)) thirdForm[key] = '';
  document
    .querySelectorAll<HTMLInputElement>('input[type="password"], textarea.third-token')
    .forEach((input) => {
      input.value = '';
    });
  try {
    await invoke('mobile_logout');
  } catch {
    /* 退出登录失败时仍然回到扫码页 */
  }
  closeSheet();
  show('login');
  void startLogin();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) wall.pause(true);
  else wall.pause(false);
});

(async () => {
  if (nativeHevc) {
    try {
      await invoke('mobile_native_mode', { enabled: true });
    } catch (error) {
      console.warn('native video', error);
    }
  }
  const params = new URLSearchParams(location.search);
  const loginFlag = params.get('login');
  if (loginFlag) history.replaceState(null, '', location.pathname);

  // 每次进入软件后自动静默检查更新：不依赖登录态，发现新版本直接弹更新窗。
  setTimeout(() => void checkUpdate(true), 1500);

  if (loginFlag === 'data') {
    show('login');
    el('login-status').textContent = '正在完成登录…';
    try {
      await invoke('mobile_web_login_finish', { payload: params.get('d') || '' });
      show('wall');
      await enterWall();
    } catch (error) {
      el('login-status').textContent = `登录未完成：${error?.message || error}`;
    }
    return;
  }

  try {
    const session = await invoke('mobile_session');
    if (session.loggedIn) {
      show('wall');
      try {
        await enterWall();
        return;
      } catch (error) {
        // 本地存着会话但云端已经不认（改密码、在别处退出、地区不对）：清掉会话
        // 回登录页，而不是停在一个永远读不出设备的监控墙上。
        console.warn('enterWall failed', error);
        try {
          await invoke('mobile_logout');
        } catch {}
        show('login');
        el('login-status').textContent = `上次的登录已失效：${error?.message || error}`;
        void startLogin();
        return;
      }
    }
  } catch (error) {
    console.warn('session', error);
  }
  show('login');
  if (loginFlag === 'fail') {
    el('login-status').textContent = '上次登录没有完成，请重新扫码';
  }
  void startLogin();
})();

