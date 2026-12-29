import {haierSwitchOn, haierValueText, type HaierAttribute, type HaierDevice, type HaierSnapshot} from '../haier';
import type {MideaControl, MideaDevice, MideaSnapshot} from '../midea';
import type {EzvizSnapshot} from '../ezviz';
import type {XiaoyiSnapshot} from '../xiaoyi';
import type {HejiaqinSnapshot} from '../hejiaqin';
import type {DiscoveredCamera, LanCameraSnapshot} from '../lan-camera';
import type {DaikinSnapshot, DiscoveredDaikin} from '../daikin';
import type {GreeSnapshot, DiscoveredGree} from '../gree';
import type {TclAcSnapshot, DiscoveredTclAc} from '../tcl-ac';
import type {NarwalSnapshot} from '../narwal';
import type {PanasonicTvSnapshot, PanasonicTvAction} from '../panasonic-tv';
import type {EcovacsSnapshot, EcovacsAction} from '../ecovacs';
import {element} from './dom';
import {icon, type IconName} from '../icons';
import {thirdPartyDiagnosticsButton} from './third-party-diagnostics';
import './third-party.css';

interface ControlHost {
  busy: () => boolean;
  control: (deviceId: string, values: Record<string, unknown>) => Promise<void>;
}

export interface ThirdPartyHost extends ControlHost {
  snapshot: () => HaierSnapshot | undefined;
  loading: () => boolean;
  error: () => string | undefined;
  login: (phone: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => void;
  openDevice: (id: string) => void;
  closeDevice: () => void;
}

export interface MideaHost extends ControlHost {
  snapshot: () => MideaSnapshot | undefined;
  loading: () => boolean;
  error: () => string | undefined;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => void;
  openDevice: (id: string) => void;
  closeDevice: () => void;
}

export interface EcovacsHost {
  snapshot: () => EcovacsSnapshot | undefined;
  loading: () => boolean;
  busy: () => boolean;
  error: () => string | undefined;
  login: (account: string, password: string, country?: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  control: (id: string, action: EcovacsAction) => Promise<void>;
}

export interface LanCameraHost {
  snapshot: () => LanCameraSnapshot | undefined;
  loading: () => boolean;
  busy: () => boolean;
  error: () => string | undefined;
  discovered: () => DiscoveredCamera[];
  save: (input: {name: string; host: string; port: number; username: string; password: string; streamPath: string; vendor: string}) => Promise<void>;
  remove: (id: string) => Promise<void>;
  probe: (id: string) => Promise<void>;
  discover: () => Promise<void>;
}

export interface DaikinHost {
  snapshot: () => DaikinSnapshot | undefined;
  loading: () => boolean;
  busy: () => boolean;
  error: () => string | undefined;
  discovered: () => DiscoveredDaikin[];
  refresh: () => Promise<void>;
  discover: () => Promise<void>;
  add: (host: string, name: string, port?: number) => Promise<void>;
  remove: (id: string) => Promise<void>;
  control: (id: string, patch: {power?: boolean; mode?: string; target?: number}) => Promise<void>;
}

export interface GreeHost {
  snapshot: () => GreeSnapshot | undefined;
  loading: () => boolean;
  busy: () => boolean;
  error: () => string | undefined;
  discovered: () => DiscoveredGree[];
  refresh: () => Promise<void>;
  discover: () => Promise<void>;
  add: (host: string, name: string, port?: number) => Promise<void>;
  remove: (id: string) => Promise<void>;
  control: (id: string, patch: {power?: boolean; mode?: string; target?: number}) => Promise<void>;
}

export interface TclAcHost {
  snapshot: () => TclAcSnapshot | undefined;
  loading: () => boolean;
  busy: () => boolean;
  error: () => string | undefined;
  discovered: () => DiscoveredTclAc[];
  refresh: () => Promise<void>;
  discover: () => Promise<void>;
  add: (host: string, name: string, port?: number) => Promise<void>;
  remove: (id: string) => Promise<void>;
  control: (id: string, patch: {power?: boolean; mode?: string; target?: number}) => Promise<void>;
}

export interface NarwalHost {
  snapshot: () => NarwalSnapshot | undefined;
  loading: () => boolean;
  busy: () => boolean;
  error: () => string | undefined;
  refresh: () => Promise<void>;
  add: (host: string, name: string, port?: number) => Promise<void>;
  remove: (id: string) => Promise<void>;
  control: (id: string, action: 'start' | 'pause' | 'resume' | 'dock' | 'locate' | 'stop') => Promise<void>;
}

export interface PanasonicTvHost {
  snapshot: () => PanasonicTvSnapshot | undefined;
  loading: () => boolean;
  busy: () => boolean;
  error: () => string | undefined;
  refresh: () => Promise<void>;
  add: (host: string, name: string, port?: number) => Promise<void>;
  remove: (id: string) => Promise<void>;
  control: (id: string, action: PanasonicTvAction, value?: number) => Promise<void>;
}

export interface EzvizHost {
  snapshot: () => EzvizSnapshot | undefined;
  loading: () => boolean;
  busy: () => boolean;
  error: () => string | undefined;
  login: (account: string, password: string, code?: string) => Promise<void>;
  sendCode: () => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => void;
  openDevice: (id: string) => void;
  closeDevice: () => void;
}

export interface XiaoyiMediaState {
  deviceId: string; url?: string; quality?: string; loading: boolean; error?: string;
}

export interface XiaoyiHost {
  snapshot: () => XiaoyiSnapshot | undefined;
  loading: () => boolean;
  busy: () => boolean;
  error: () => string | undefined;
  login: (mobile: string, code: string) => Promise<void>;
  sendCode: (mobile: string) => Promise<void>;
  qrStart: () => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  openDevice: (id: string) => void;
  closeDevice: () => void;
  media: () => XiaoyiMediaState | undefined;
  fetchMedia: (deviceId: string, quality?: string) => Promise<void>;
}

export interface HejiaqinHost {
  snapshot: () => HejiaqinSnapshot | undefined;
  loading: () => boolean;
  busy: () => boolean;
  error: () => string | undefined;
  login: (phone: string, code: string) => Promise<void>;
  passwordLogin: (phone: string, password: string) => Promise<void>;
  sendCode: (phone: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  openDevice: (id: string) => void;
  closeDevice: () => void;
  openLive: (id: string) => void;
}

const onlineBadge = (online: boolean): HTMLElement => element('span', `third-party-status${online ? ' is-online' : ''}`, online ? '在线' : '离线');

/** 卡片上的圆形电源快捷开关，和小米设备卡片右上角的开关一致。 */
function cardPowerSwitch(host: ControlHost, deviceId: string, online: boolean, name: string, on: boolean): HTMLButtonElement {
  const active = on && online;
  const toggle = element('button', `third-party-card-power${active ? ' is-on' : ''}`, icon('power'));
  toggle.type = 'button';
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-checked', String(active));
  toggle.setAttribute('aria-label', `${on ? '关闭' : '打开'}电源`);
  toggle.disabled = !online || host.busy();
  for (const event of ['pointerdown', 'pointerup', 'click', 'dblclick', 'contextmenu', 'keydown'] as const) toggle.addEventListener(event, e => e.stopPropagation());
  toggle.addEventListener('click', () => { void host.control(deviceId, {[name]: !on}); });
  return toggle;
}

function haierPowerAttribute(device: HaierDevice): HaierAttribute | undefined {
  const attrs = device.attributes.filter(attribute => attribute.kind === 'switch');
  return attrs.find(attribute => /电源|开关|power/i.test(`${attribute.name} ${attribute.desc}`)) ?? attrs[0];
}

function mideaPowerControl(device: MideaDevice): MideaControl | undefined {
  if (!device.supported) return undefined;
  const controls = device.controls.filter(control => control.kind === 'switch');
  return controls.find(control => /电源|开关|power/i.test(`${control.name} ${control.label}`)) ?? controls[0];
}

function cardShell(device: { id: string; name: string; online: boolean }, top: HTMLElement, model: string, summary: string, powerOn: boolean, onOpen: () => void): HTMLElement {
  const open = element('button', 'third-party-card-open'); open.type = 'button';
  open.setAttribute('aria-label', `打开 ${device.name}`);
  open.addEventListener('click', onOpen);
  const card = element('article', `third-party-card${device.online ? '' : ' is-offline'}${powerOn ? ' is-power-on' : ''}`, open,
    element('div', 'third-party-card-body',
      top,
      element('span', 'third-party-card-model', model),
      element('span', 'third-party-card-summary', summary)));
  return card;
}

function summaryValues(device: HaierDevice): string {
  const sensors = device.attributes.filter(attribute => attribute.kind === 'sensor').slice(0, 3);
  return sensors.map(attribute => `${attribute.desc} ${haierValueText(attribute)}`).join(' · ') || (device.productName || '海尔设备');
}

function mideaSummary(device: MideaDevice): string {
  return device.readings.slice(0, 3).map(reading => `${reading.label} ${reading.value}`).join(' · ') || (device.model || '美的设备');
}

/** 「第三方智能」房间页：海尔智家 + 美的美居 + 萤石云（放在房间栏末尾，和共享设备并列）。 */
export function thirdPartyRoom(host: ThirdPartyHost, midea?: MideaHost, ezviz?: EzvizHost, lanCamera?: LanCameraHost, daikin?: DaikinHost, gree?: GreeHost, tclAc?: TclAcHost, narwal?: NarwalHost, panasonicTv?: PanasonicTvHost, ecovacs?: EcovacsHost, xiaoyi?: XiaoyiHost, hejiaqin?: HejiaqinHost): HTMLElement {
  const room = element('section', 'third-party-room');
  const brands = ['海尔智家', ...(midea ? ['美的美居'] : []), ...(ezviz ? ['萤石 EZVIZ'] : []), ...(xiaoyi ? ['小翼管家 / 天翼看家'] : []), ...(hejiaqin ? ['和家亲 / 移动爱家'] : []), ...(lanCamera ? ['萤石/海康局域网摄像头'] : []), ...(daikin ? ['大金空调'] : []), ...(gree ? ['格力空调'] : []), ...(tclAc ? ['TCL 空调'] : []), ...(narwal ? ['云鲸扫地机器人'] : []), ...(panasonicTv ? ['松下电视'] : []), ...(ecovacs ? ['科沃斯扫地机器人'] : [])].join('、');
  room.append(
    element('header', 'third-party-heading',
      element('div', 'third-party-heading-text',
        element('h2', '', '第三方智能'),
        element('p', '', `已接入：${brands}。登录对应品牌账号后，设备会显示在这里。`))),
  );
  room.append(haierSection(host));
  if (midea) room.append(mideaSection(midea));
  if (ezviz) room.append(ezvizSection(ezviz));
  if (xiaoyi) room.append(xiaoyiSection(xiaoyi));
  if (hejiaqin) room.append(hejiaqinSection(hejiaqin));
  if (lanCamera) room.append(lanCameraSection(lanCamera));
  if (daikin) room.append(daikinSection(daikin));
  if (gree) room.append(greeSection(gree));
  if (tclAc) room.append(tclAcSection(tclAc));
  if (narwal) room.append(narwalSection(narwal));
  if (panasonicTv) room.append(panasonicTvSection(panasonicTv));
  if (ecovacs) room.append(ecovacsSection(ecovacs));
  return room;
}

/** 登录框默认收起，按品牌记住展开状态，避免重新渲染后又弹开占地方。 */
const expandedLoginForms = new Set<string>();

/**
 * 登录表单草稿。面板每次状态变化（登录返回需要验证码、点「重新发送验证码」、刷新出错）
 * 都会整段重建表单，不记住输入内容的话，用户刚填好的账号密码会被清空，必须重打一遍。
 * 草稿只留在内存里（不落盘、不进 localStorage），登录成功后立即丢弃。
 */
const loginDrafts = new Map<string, {username: string; password: string; code: string}>();

function clearLoginDraft(brand: string): void {
  loginDrafts.delete(brand);
}

function loginForm(options: {
  brand: string; dot: string; hint: string; usernamePlaceholder: string; passwordPlaceholder: string;
  busy: boolean; failure?: string; initiallyOpen?: boolean;
  verification?: {label: string; placeholder: string; sendLabel?: string; onSend?: () => void};
  onSubmit: (username: string, password: string, code?: string) => void;
}): HTMLElement {
  const username = document.createElement('input');
  username.type = 'text'; username.autocomplete = 'username'; username.placeholder = options.usernamePlaceholder; username.className = 'third-party-input';
  const password = document.createElement('input');
  password.type = 'password'; password.autocomplete = 'current-password'; password.placeholder = options.passwordPlaceholder; password.className = 'third-party-input';
  let verificationInput: HTMLInputElement | undefined;
  if (options.verification) {
    verificationInput = document.createElement('input');
    verificationInput.type = 'text'; verificationInput.inputMode = 'numeric'; verificationInput.autocomplete = 'one-time-code';
    verificationInput.placeholder = options.verification.placeholder; verificationInput.className = 'third-party-input';
  }
  // 重建表单时恢复上一次填的内容，否则一次状态刷新（登录要求验证码、重新发送验证码、
  // 后台刷新报错）就会把刚填好的账号密码清空。
  const draft = loginDrafts.get(options.brand) ?? {username: '', password: '', code: ''};
  username.value = draft.username;
  password.value = draft.password;
  if (verificationInput) verificationInput.value = draft.code;
  const rememberDraft = () => {
    loginDrafts.set(options.brand, {
      username: username.value,
      password: password.value,
      code: verificationInput?.value ?? '',
    });
  };
  username.addEventListener('input', rememberDraft);
  password.addEventListener('input', rememberDraft);
  verificationInput?.addEventListener('input', rememberDraft);
  const submit = element('button', 'button button-primary third-party-submit', options.busy ? '正在登录…' : '登录');
  submit.type = 'submit'; submit.disabled = options.busy;
  const message = element('p', 'third-party-error', options.failure ?? ''); message.hidden = !options.failure;
  const verificationField = options.verification && verificationInput
    ? element('label', 'third-party-field', element('span', '', options.verification.label), verificationInput,
        options.verification.onSend
          ? element('button', 'third-party-link', options.verification.sendLabel ?? '发送验证码')
          : null)
    : null;
  if (verificationField) {
    const send = verificationField.querySelector<HTMLButtonElement>('.third-party-link');
    if (send) {
      send.type = 'button'; send.disabled = options.busy;
      send.addEventListener('click', () => { if (!options.busy) options.verification?.onSend?.(); });
    }
  }
  const form = element('form', 'third-party-login',
    element('p', 'third-party-hint', options.hint),
    element('label', 'third-party-field', element('span', '', '账号'), username),
    element('label', 'third-party-field', element('span', '', '密码'), password),
    verificationField,
    message, submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (options.busy) return;
    rememberDraft();
    options.onSubmit(username.value.trim(), password.value, verificationInput?.value.trim());
  });
  // 初始收起；有登录错误或需要验证码时自动展开，方便直接看到提示。
  const key = options.brand;
  if (options.failure || options.initiallyOpen) expandedLoginForms.add(key);
  const expanded = expandedLoginForms.has(key);
  form.hidden = !expanded;
  const toggle = element('button', 'third-party-login-toggle',
    element('span', `third-party-brand-dot${options.dot ? ` ${options.dot}` : ''}`),
    element('span', 'third-party-login-brand', options.brand),
    element('span', 'third-party-login-action', expanded ? '收起' : '点击登录'),
    icon('chevron'));
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.setAttribute('aria-controls', `third-party-login-${key}`);
  form.id = `third-party-login-${key}`;
  const fold = element('section', `third-party-login-fold${expanded ? ' is-open' : ''}`, toggle, form);
  toggle.addEventListener('click', () => {
    const next = form.hidden;
    form.hidden = !next;
    fold.classList.toggle('is-open', next);
    toggle.setAttribute('aria-expanded', String(next));
    const action = toggle.querySelector<HTMLElement>('.third-party-login-action');
    if (action) action.textContent = next ? '收起' : '点击登录';
    if (next) { expandedLoginForms.add(key); username.focus({preventScroll: true}); }
    else expandedLoginForms.delete(key);
  });
  return fold;
}

function providerToolbar(account: string, status: HTMLElement, busy: boolean, onRefresh: () => void, onLogout: () => void): HTMLElement {
  const refresh = element('button', 'button button-small button-secondary', '刷新'); refresh.type = 'button'; refresh.disabled = busy; refresh.addEventListener('click', onRefresh);
  const logout = element('button', 'button button-small button-quiet', '退出登录'); logout.type = 'button'; logout.disabled = busy; logout.addEventListener('click', onLogout);
  return element('div', 'third-party-toolbar', element('span', 'third-party-account', account), status, element('span', 'third-party-toolbar-actions', refresh, logout));
}

function haierSection(host: ThirdPartyHost): HTMLElement {
  const section = element('section', 'third-party-provider brand-haier');
  const snapshot = host.snapshot();
  if (!snapshot && host.loading()) {
    section.append(element('p', 'third-party-loading', '正在读取海尔设备…'));
    return section;
  }
  const state = snapshot ?? {loggedIn: false, phone: null, connected: false, error: null, devices: []};
  const failure = host.error() ?? state.error ?? undefined;
  if (!state.loggedIn) {
    section.append(loginForm({
      brand: '海尔智家', dot: '', busy: host.busy(), failure,
      usernamePlaceholder: '海尔智家手机号', passwordPlaceholder: '海尔智家密码',
      hint: '用海尔智家 App 的手机号和密码登录。账号只保存在本机，登录后海尔设备会出现在这里，可查看状态并控制开关、模式、温度等。',
      onSubmit: (phone, password) => { void host.login(phone, password); },
    }));
    return section;
  }
  clearLoginDraft('海尔智家');
  const gateway = element('span', `third-party-gateway${state.connected ? ' is-online' : ''}`, state.connected ? '实时连接已建立' : '实时连接未建立（只能查看，暂时不能控制）');
  section.append(providerToolbar(`海尔智家 · ${state.phone ?? '已登录'}`, gateway, host.busy(), () => host.refresh(), () => { void host.logout(); }));
  if (failure) section.append(element('p', 'third-party-error', failure));
  if (!state.devices.length) {
    section.append(element('p', 'third-party-empty', host.loading() ? '正在读取海尔设备…' : '海尔账号下暂无设备。'));
    section.append(thirdPartyDiagnosticsButton('haier', () => state));
    return section;
  }
  const grid = element('div', 'third-party-grid');
  for (const device of state.devices) {
    const power = haierPowerAttribute(device);
    const powerOn = !!power && device.online && haierSwitchOn(power.value);
    const top = element('span', 'third-party-card-top', element('strong', 'third-party-card-name', device.name),
      power ? cardPowerSwitch(host, device.id, device.online, power.name, haierSwitchOn(power.value)) : onlineBadge(device.online));
    grid.append(cardShell(device, top, device.productName || device.productCode || '海尔设备', summaryValues(device), powerOn, () => host.openDevice(device.id)));
  }
  section.append(grid);
  return section;
}

function mideaSection(host: MideaHost): HTMLElement {
  const section = element('section', 'third-party-provider brand-midea');
  const snapshot = host.snapshot();
  if (!snapshot && host.loading()) {
    section.append(element('p', 'third-party-loading', '正在读取美的美居设备…'));
    return section;
  }
  const state = snapshot ?? {loggedIn: false, username: null, error: null, devices: []};
  const failure = host.error() ?? state.error ?? undefined;
  if (!state.loggedIn) {
    section.append(loginForm({
      brand: '美的美居', dot: 'is-midea', busy: host.busy(), failure,
      usernamePlaceholder: '美的美居账号（手机号/邮箱）', passwordPlaceholder: '美的美居密码',
      hint: '用美的美居 App 的账号和密码登录。账号只保存在本机；美的设备通过局域网直连（需与电脑在同一 Wi-Fi），刷新时会自动搜索局域网内的设备并读取状态。',
      onSubmit: (username, password) => { void host.login(username, password); },
    }));
    return section;
  }
  const anyOnline = state.devices.some(device => device.online);
  clearLoginDraft('美的美居');
  const gateway = element('span', `third-party-gateway${anyOnline ? ' is-online' : ''}`, anyOnline ? '局域网直连已建立' : '通过局域网自动发现设备');
  section.append(providerToolbar(`美的美居 · ${state.username ?? '已登录'}`, gateway, host.busy(), () => host.refresh(), () => { void host.logout(); }));
  if (failure) section.append(element('p', 'third-party-error', failure));
  if (!state.devices.length) {
    section.append(element('p', 'third-party-empty', host.loading() ? '正在读取美的美居设备…' : '美的美居账号下暂无设备。'));
    section.append(thirdPartyDiagnosticsButton('midea', () => state));
    return section;
  }
  const grid = element('div', 'third-party-grid');
  for (const device of state.devices) {
    const typeText = device.kind ? `美的 ${device.kind}${device.supported ? '' : '（暂不支持控制）'}` : '美的设备';
    const power = mideaPowerControl(device);
    const powerOn = !!power && device.online && !!power.on;
    const top = element('span', 'third-party-card-top', element('strong', 'third-party-card-name', device.name),
      power ? cardPowerSwitch(host, device.id, device.online, power.name, !!power.on) : onlineBadge(device.online));
    grid.append(cardShell(device, top, device.model || typeText, device.error && !device.online ? device.error : mideaSummary(device), powerOn, () => host.openDevice(device.id)));
  }
  section.append(grid);
  return section;
}

let lanCameraFormOpen = false;

function lanCameraSection(host: LanCameraHost): HTMLElement {
  const section = element('section', 'third-party-provider third-party-lan brand-lan-camera');
  const snapshot = host.snapshot();
  const state = snapshot ?? {cameras: [], error: null};
  const failure = host.error() ?? state.error ?? undefined;

  const nameInput = document.createElement('input'); nameInput.type = 'text'; nameInput.placeholder = '名称（可选）'; nameInput.className = 'third-party-input';
  const hostInput = document.createElement('input'); hostInput.type = 'text'; hostInput.placeholder = '摄像头 IP（如 192.168.1.64）'; hostInput.className = 'third-party-input';
  const portInput = document.createElement('input'); portInput.type = 'number'; portInput.min = '1'; portInput.max = '65535'; portInput.value = '554'; portInput.placeholder = '554'; portInput.className = 'third-party-input';
  const userInput = document.createElement('input'); userInput.type = 'text'; userInput.autocomplete = 'username'; userInput.placeholder = '摄像头用户名（可选）'; userInput.className = 'third-party-input';
  const passInput = document.createElement('input'); passInput.type = 'password'; passInput.autocomplete = 'current-password'; passInput.placeholder = '摄像头密码（可选）'; passInput.className = 'third-party-input';
  const pathInput = document.createElement('input'); pathInput.type = 'text'; pathInput.value = '/Streaming/Channels/101'; pathInput.placeholder = '/Streaming/Channels/101'; pathInput.className = 'third-party-input';
  const submit = element('button', 'button button-primary third-party-submit', host.busy() ? '正在保存…' : '保存摄像头'); submit.type = 'submit'; submit.disabled = host.busy();
  const form = element('form', 'third-party-login third-party-lan-form',
    element('p', 'third-party-hint', '填写萤石或海康摄像头的局域网 IP、账号密码和 RTSP 码流路径；海康默认路径为 /Streaming/Channels/101。密码只保存在本机。'),
    element('div', 'third-party-lan-fields',
      element('label', 'third-party-field', element('span', '', '名称'), nameInput),
      element('label', 'third-party-field', element('span', '', 'IP / 主机'), hostInput),
      element('label', 'third-party-field', element('span', '', '端口'), portInput),
      element('label', 'third-party-field', element('span', '', '用户名'), userInput),
      element('label', 'third-party-field', element('span', '', '密码'), passInput),
      element('label', 'third-party-field third-party-lan-path', element('span', '', 'RTSP 路径'), pathInput)),
    submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (host.busy()) return;
    const targetHost = hostInput.value.trim();
    if (!targetHost) return;
    lanCameraFormOpen = false;
    void host.save({
      name: nameInput.value.trim(), host: targetHost, port: Number(portInput.value) || 554,
      username: userInput.value.trim(), password: passInput.value, streamPath: pathInput.value.trim(), vendor: 'auto',
    });
  });
  form.hidden = !lanCameraFormOpen;
  const toggle = element('button', 'third-party-login-toggle',
    element('span', 'third-party-brand-dot is-ezviz'),
    element('span', 'third-party-login-brand', '添加萤石 / 海康摄像头'),
    element('span', 'third-party-login-action', lanCameraFormOpen ? '收起' : '点击添加'),
    icon('chevron'));
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(lanCameraFormOpen));
  toggle.setAttribute('aria-controls', 'lan-camera-add-form');
  form.id = 'lan-camera-add-form';
  const fold = element('section', `third-party-login-fold${lanCameraFormOpen ? ' is-open' : ''}`, toggle, form);
  toggle.addEventListener('click', () => {
    const next = form.hidden;
    lanCameraFormOpen = next;
    form.hidden = !next;
    fold.classList.toggle('is-open', next);
    toggle.setAttribute('aria-expanded', String(next));
    const action = toggle.querySelector<HTMLElement>('.third-party-login-action');
    if (action) action.textContent = next ? '收起' : '点击添加';
    if (next) hostInput.focus({preventScroll: true});
  });

  const discoverButton = element('button', 'button button-small button-secondary', host.busy() ? '正在扫描…' : '扫描局域网 ONVIF');
  discoverButton.type = 'button'; discoverButton.disabled = host.busy();
  discoverButton.addEventListener('click', () => { void host.discover(); });
  section.append(
    element('div', 'third-party-lan-head',
      element('div', '', element('h3', 'third-party-lan-title', '局域网摄像头（萤石 / 海康）'),
        element('span', 'third-party-lan-subtitle', 'RTSP / ONVIF · 适用于与电脑在同一局域网的摄像头')),
      discoverButton),
    fold);
  if (failure) section.append(element('p', 'third-party-error', failure));

  const discovered = host.discovered();
  if (discovered.length) {
    const list = element('div', 'third-party-discovered');
    for (const item of discovered) {
      const fill = element('button', 'button button-small button-secondary', '填入'); fill.type = 'button'; fill.disabled = host.busy();
      fill.addEventListener('click', () => {
        hostInput.value = item.host; portInput.value = String(item.port); nameInput.value = item.name;
        lanCameraFormOpen = true; form.hidden = false; fold.classList.add('is-open');
        toggle.setAttribute('aria-expanded', 'true');
        const action = toggle.querySelector<HTMLElement>('.third-party-login-action'); if (action) action.textContent = '收起';
        userInput.focus({preventScroll: true});
      });
      list.append(element('div', 'third-party-discovered-row',
        element('span', 'third-party-discovered-name', item.name || item.host),
        element('span', 'third-party-discovered-address', `${item.host}:${item.port}`), fill));
    }
    section.append(list);
  }

  if (!state.cameras.length) {
    section.append(element('p', 'third-party-empty', host.loading() ? '正在读取局域网摄像头…' : '还没有添加局域网摄像头。'));
    section.append(thirdPartyDiagnosticsButton('lan-camera', () => state));
    return section;
  }
  const grid = element('div', 'third-party-grid');
  for (const camera of state.cameras) {
    const probe = element('button', 'button button-small button-secondary', host.busy() ? '检测中…' : '检测'); probe.type = 'button'; probe.disabled = host.busy();
    probe.addEventListener('click', () => { void host.probe(camera.id); });
    const remove = element('button', 'button button-small button-quiet', '删除'); remove.type = 'button'; remove.disabled = host.busy();
    remove.addEventListener('click', () => { void host.remove(camera.id); });
    grid.append(element('article', `third-party-card third-party-lan-card${camera.online ? '' : ' is-offline'}`,
      element('div', 'third-party-card-body',
        element('span', 'third-party-card-top', element('strong', 'third-party-card-name', camera.name), onlineBadge(camera.online)),
        element('span', 'third-party-card-model', `${camera.host}:${camera.port}`),
        element('span', 'third-party-card-summary', `${camera.status} · ${camera.streamPath}`),
        element('span', 'third-party-lan-actions', probe, remove))));
  }
  section.append(grid);
  return section;
}

let daikinFormOpen = false;
const daikinModes = ['cool', 'heat', 'auto', 'dry', 'fan'];

function daikinSection(host: DaikinHost): HTMLElement {
  const section = element('section', 'third-party-provider third-party-daikin brand-daikin');
  const snapshot = host.snapshot();
  const state = snapshot ?? {devices: [], error: null};
  const failure = host.error() ?? state.error ?? undefined;

  const hostInput = document.createElement('input'); hostInput.type = 'text'; hostInput.placeholder = '空调 IP（如 192.168.1.50）'; hostInput.className = 'third-party-input';
  const portInput = document.createElement('input'); portInput.type = 'number'; portInput.min = '1'; portInput.max = '65535'; portInput.value = '80'; portInput.placeholder = '80'; portInput.className = 'third-party-input';
  const nameInput = document.createElement('input'); nameInput.type = 'text'; nameInput.placeholder = '名称（可选，如 客厅空调）'; nameInput.className = 'third-party-input';
  const submit = element('button', 'button button-primary third-party-submit', host.busy() ? '正在添加…' : '添加空调'); submit.type = 'submit'; submit.disabled = host.busy();
  const form = element('form', 'third-party-login third-party-daikin-form',
    element('p', 'third-party-hint', '添加与电脑在同一 Wi-Fi 下的大金 Wi-Fi 空调（BRP069 等经典适配器）。直接走局域网 HTTP 接口，不需要大金账号。'),
    element('div', 'third-party-daikin-fields',
      element('label', 'third-party-field', element('span', '', 'IP 地址'), hostInput),
      element('label', 'third-party-field', element('span', '', '端口'), portInput),
      element('label', 'third-party-field third-party-daikin-name', element('span', '', '名称'), nameInput)),
    submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (host.busy()) return;
    const targetHost = hostInput.value.trim();
    if (!targetHost) return;
    daikinFormOpen = false;
    void host.add(targetHost, nameInput.value.trim(), Number(portInput.value) || 80);
  });
  form.hidden = !daikinFormOpen;
  const toggle = element('button', 'third-party-login-toggle',
    element('span', 'third-party-brand-dot is-daikin'),
    element('span', 'third-party-login-brand', '添加大金空调'),
    element('span', 'third-party-login-action', daikinFormOpen ? '收起' : '点击添加'),
    icon('chevron'));
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(daikinFormOpen));
  toggle.setAttribute('aria-controls', 'daikin-add-form');
  form.id = 'daikin-add-form';
  const fold = element('section', `third-party-login-fold${daikinFormOpen ? ' is-open' : ''}`, toggle, form);
  toggle.addEventListener('click', () => {
    const next = form.hidden;
    daikinFormOpen = next;
    form.hidden = !next;
    fold.classList.toggle('is-open', next);
    toggle.setAttribute('aria-expanded', String(next));
    const action = toggle.querySelector<HTMLElement>('.third-party-login-action');
    if (action) action.textContent = next ? '收起' : '点击添加';
    if (next) hostInput.focus({preventScroll: true});
  });

  const scanButton = element('button', 'button button-small button-secondary', host.busy() ? '正在扫描…' : '扫描局域网大金');
  scanButton.type = 'button'; scanButton.disabled = host.busy();
  scanButton.addEventListener('click', () => { void host.discover(); });
  const refreshButton = element('button', 'button button-small button-secondary', '刷新状态');
  refreshButton.type = 'button'; refreshButton.disabled = host.busy();
  refreshButton.addEventListener('click', () => { void host.refresh(); });
  section.append(
    element('div', 'third-party-lan-head',
      element('div', '', element('h3', 'third-party-lan-title', '大金空调（局域网）'),
        element('span', 'third-party-lan-subtitle', '局域网 HTTP 直连 · 需与电脑在同一 Wi-Fi')),
      element('span', 'third-party-lan-actions', refreshButton, scanButton)),
    fold);
  if (failure) section.append(element('p', 'third-party-error', failure));

  const discovered = host.discovered();
  if (discovered.length) {
    const list = element('div', 'third-party-discovered');
    for (const item of discovered) {
      const addButton = element('button', 'button button-small button-primary', host.busy() ? '添加中…' : '添加');
      addButton.type = 'button'; addButton.disabled = host.busy();
      addButton.addEventListener('click', () => { void host.add(item.host, item.name, item.port); });
      list.append(element('div', 'third-party-discovered-row',
        element('span', 'third-party-discovered-name', item.name || '大金空调'),
        element('span', 'third-party-discovered-address', `${item.host}:${item.port}`), addButton));
    }
    section.append(list);
  }

  if (!state.devices.length) {
    section.append(element('p', 'third-party-empty', host.loading() ? '正在读取大金空调…' : '还没有添加大金空调，可点击「扫描局域网大金」自动发现，或手动填写 IP。'));
    section.append(thirdPartyDiagnosticsButton('daikin', () => state));
    return section;
  }
  const grid = element('div', 'third-party-grid');
  for (const device of state.devices) {
    const summary = device.online
      ? `${device.current != null ? `当前 ${device.current.toFixed(1)}℃ · ` : ''}${device.modeLabel || '—'}${device.target != null ? ` · 设定 ${device.target}℃` : ''}`
      : device.error || '离线（请检查空调是否通电并连接 Wi-Fi）';
    const controls = element('span', 'third-party-daikin-controls');
    const power = element('button', `button button-small ${device.power && device.online ? 'button-primary' : 'button-secondary'}`, device.power ? '已开机' : '已关机');
    power.type = 'button'; power.disabled = !device.online || host.busy();
    power.addEventListener('click', () => { void host.control(device.id, {power: !device.power}); });
    const cooler = element('button', 'button button-small button-secondary third-party-round', '−');
    cooler.type = 'button'; cooler.disabled = !device.online || host.busy() || device.target == null;
    cooler.setAttribute('aria-label', '降低温度');
    cooler.addEventListener('click', () => { if (device.target != null) void host.control(device.id, {target: Math.max(10, Math.round(device.target) - 1)}); });
    const warmer = element('button', 'button button-small button-secondary third-party-round', '＋');
    warmer.type = 'button'; warmer.disabled = !device.online || host.busy() || device.target == null;
    warmer.setAttribute('aria-label', '升高温度');
    warmer.addEventListener('click', () => { if (device.target != null) void host.control(device.id, {target: Math.min(32, Math.round(device.target) + 1)}); });
    const modeButton = element('button', 'button button-small button-secondary', `模式：${device.modeLabel || '—'}`);
    modeButton.type = 'button'; modeButton.disabled = !device.online || host.busy();
    modeButton.addEventListener('click', () => {
      const index = daikinModes.indexOf(device.mode);
      const next = daikinModes[(index + 1 + daikinModes.length) % daikinModes.length];
      void host.control(device.id, {mode: next});
    });
    controls.append(power, cooler, element('span', 'third-party-daikin-temp', device.target != null ? `${Math.round(device.target)}℃` : '--'), warmer, modeButton);
    const remove = element('button', 'button button-small button-quiet', '删除'); remove.type = 'button'; remove.disabled = host.busy();
    remove.addEventListener('click', () => { void host.remove(device.id); });
    grid.append(element('article', `third-party-card third-party-lan-card${device.online ? '' : ' is-offline'}`,
      element('div', 'third-party-card-body',
        element('span', 'third-party-card-top', element('strong', 'third-party-card-name', device.name), onlineBadge(device.online)),
        element('span', 'third-party-card-model', `大金空调 · ${device.host}`),
        element('span', 'third-party-card-summary', summary),
        controls,
        element('span', 'third-party-lan-actions', remove))));
  }
  section.append(grid);
  return section;
}


let greeFormOpen = false;
const greeModes = ['cool', 'heat', 'auto', 'dry', 'fan'];

function greeSection(host: GreeHost): HTMLElement {
  const section = element('section', 'third-party-provider third-party-gree brand-gree');
  const snapshot = host.snapshot();
  const state = snapshot ?? {devices: [], error: null};
  const failure = host.error() ?? state.error ?? undefined;

  const hostInput = document.createElement('input'); hostInput.type = 'text'; hostInput.placeholder = '空调 IP（如 192.168.1.60）'; hostInput.className = 'third-party-input';
  const portInput = document.createElement('input'); portInput.type = 'number'; portInput.min = '1'; portInput.max = '65535'; portInput.value = '7000'; portInput.placeholder = '7000'; portInput.className = 'third-party-input';
  const nameInput = document.createElement('input'); nameInput.type = 'text'; nameInput.placeholder = '名称（可选，如 客厅空调）'; nameInput.className = 'third-party-input';
  const submit = element('button', 'button button-primary third-party-submit', host.busy() ? '正在添加…' : '添加空调'); submit.type = 'submit'; submit.disabled = host.busy();
  const form = element('form', 'third-party-login third-party-daikin-form',
    element('p', 'third-party-hint', '添加与电脑在同一 Wi-Fi 下、已用 Gree+ App 配网的格力 Wi-Fi 空调。直接走局域网 UDP 7000 端口，不需要格力账号。'),
    element('div', 'third-party-daikin-fields',
      element('label', 'third-party-field', element('span', '', 'IP 地址'), hostInput),
      element('label', 'third-party-field', element('span', '', '端口'), portInput),
      element('label', 'third-party-field third-party-daikin-name', element('span', '', '名称'), nameInput)),
    submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (host.busy()) return;
    const targetHost = hostInput.value.trim();
    if (!targetHost) return;
    greeFormOpen = false;
    void host.add(targetHost, nameInput.value.trim(), Number(portInput.value) || 7000);
  });
  form.hidden = !greeFormOpen;
  const toggle = element('button', 'third-party-login-toggle',
    element('span', 'third-party-brand-dot is-gree'),
    element('span', 'third-party-login-brand', '添加格力空调'),
    element('span', 'third-party-login-action', greeFormOpen ? '收起' : '点击添加'),
    icon('chevron'));
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(greeFormOpen));
  toggle.setAttribute('aria-controls', 'gree-add-form');
  form.id = 'gree-add-form';
  const fold = element('section', `third-party-login-fold${greeFormOpen ? ' is-open' : ''}`, toggle, form);
  toggle.addEventListener('click', () => {
    const next = form.hidden;
    greeFormOpen = next;
    form.hidden = !next;
    fold.classList.toggle('is-open', next);
    toggle.setAttribute('aria-expanded', String(next));
    const action = toggle.querySelector<HTMLElement>('.third-party-login-action');
    if (action) action.textContent = next ? '收起' : '点击添加';
    if (next) hostInput.focus({preventScroll: true});
  });

  const scanButton = element('button', 'button button-small button-secondary', host.busy() ? '正在扫描…' : '扫描局域网格力');
  scanButton.type = 'button'; scanButton.disabled = host.busy();
  scanButton.addEventListener('click', () => { void host.discover(); });
  const refreshButton = element('button', 'button button-small button-secondary', '刷新状态');
  refreshButton.type = 'button'; refreshButton.disabled = host.busy();
  refreshButton.addEventListener('click', () => { void host.refresh(); });
  section.append(
    element('div', 'third-party-lan-head',
      element('div', '', element('h3', 'third-party-lan-title', '格力空调（局域网）'),
        element('span', 'third-party-lan-subtitle', '局域网 UDP 7000 直连 · 需与电脑在同一 Wi-Fi')),
      element('span', 'third-party-lan-actions', refreshButton, scanButton)),
    fold);
  if (failure) section.append(element('p', 'third-party-error', failure));

  const discovered = host.discovered();
  if (discovered.length) {
    const list = element('div', 'third-party-discovered');
    for (const item of discovered) {
      const addButton = element('button', 'button button-small button-primary', host.busy() ? '添加中…' : '添加');
      addButton.type = 'button'; addButton.disabled = host.busy();
      addButton.addEventListener('click', () => { void host.add(item.host, item.name, item.port); });
      list.append(element('div', 'third-party-discovered-row',
        element('span', 'third-party-discovered-name', item.model ? `${item.name} · ${item.model}` : item.name || '格力空调'),
        element('span', 'third-party-discovered-address', `${item.host}:${item.port}`), addButton));
    }
    section.append(list);
  }

  if (!state.devices.length) {
    section.append(element('p', 'third-party-empty', host.loading() ? '正在读取格力空调…' : '还没有添加格力空调，可点击「扫描局域网格力」自动发现，或手动填写 IP。'));
    section.append(thirdPartyDiagnosticsButton('gree', () => state));
    return section;
  }
  const grid = element('div', 'third-party-grid');
  for (const device of state.devices) {
    const summary = device.online
      ? `${device.current != null ? `当前 ${device.current.toFixed(1)}℃ · ` : ''}${device.modeLabel || '—'}${device.target != null ? ` · 设定 ${device.target}℃` : ''}`
      : device.error || '离线（请检查空调是否通电并连接 Wi-Fi）';
    const controls = element('span', 'third-party-daikin-controls');
    const power = element('button', `button button-small ${device.power && device.online ? 'button-primary' : 'button-secondary'}`, device.power ? '已开机' : '已关机');
    power.type = 'button'; power.disabled = !device.online || host.busy();
    power.addEventListener('click', () => { void host.control(device.id, {power: !device.power}); });
    const cooler = element('button', 'button button-small button-secondary third-party-round', '−');
    cooler.type = 'button'; cooler.disabled = !device.online || host.busy() || device.target == null;
    cooler.setAttribute('aria-label', '降低温度');
    cooler.addEventListener('click', () => { if (device.target != null) void host.control(device.id, {target: Math.max(16, Math.round(device.target) - 1)}); });
    const warmer = element('button', 'button button-small button-secondary third-party-round', '＋');
    warmer.type = 'button'; warmer.disabled = !device.online || host.busy() || device.target == null;
    warmer.setAttribute('aria-label', '升高温度');
    warmer.addEventListener('click', () => { if (device.target != null) void host.control(device.id, {target: Math.min(30, Math.round(device.target) + 1)}); });
    const modeButton = element('button', 'button button-small button-secondary', `模式：${device.modeLabel || '—'}`);
    modeButton.type = 'button'; modeButton.disabled = !device.online || host.busy();
    modeButton.addEventListener('click', () => {
      const index = greeModes.indexOf(device.mode);
      const next = greeModes[(index + 1 + greeModes.length) % greeModes.length];
      void host.control(device.id, {mode: next});
    });
    controls.append(power, cooler, element('span', 'third-party-daikin-temp', device.target != null ? `${Math.round(device.target)}℃` : '--'), warmer, modeButton);
    const remove = element('button', 'button button-small button-quiet', '删除'); remove.type = 'button'; remove.disabled = host.busy();
    remove.addEventListener('click', () => { void host.remove(device.id); });
    grid.append(element('article', `third-party-card third-party-lan-card${device.online ? '' : ' is-offline'}`,
      element('div', 'third-party-card-body',
        element('span', 'third-party-card-top', element('strong', 'third-party-card-name', device.name), onlineBadge(device.online)),
        element('span', 'third-party-card-model', `格力空调 · ${device.host}`),
        element('span', 'third-party-card-summary', summary),
        controls,
        element('span', 'third-party-lan-actions', remove))));
  }
  section.append(grid);
  return section;
}

let tclAcFormOpen = false;
const tclAcModes = ['cool', 'heat', 'auto', 'dry', 'fan'];

/** TCL 空调（局域网 UDP 10075 · 传统 XML 协议）。 */
function tclAcSection(host: TclAcHost): HTMLElement {
  const section = element('section', 'third-party-provider third-party-tcl-ac brand-tcl-ac');
  const snapshot = host.snapshot();
  const state = snapshot ?? {devices: [], error: null};
  const failure = host.error() ?? state.error ?? undefined;

  const hostInput = document.createElement('input'); hostInput.type = 'text'; hostInput.placeholder = '空调 IP（如 192.168.1.70）'; hostInput.className = 'third-party-input';
  const portInput = document.createElement('input'); portInput.type = 'number'; portInput.min = '1'; portInput.max = '65535'; portInput.value = '10075'; portInput.placeholder = '10075'; portInput.className = 'third-party-input';
  const nameInput = document.createElement('input'); nameInput.type = 'text'; nameInput.placeholder = '名称（可选，如 客厅空调）'; nameInput.className = 'third-party-input';
  const submit = element('button', 'button button-primary third-party-submit', host.busy() ? '正在添加…' : '添加空调'); submit.type = 'submit'; submit.disabled = host.busy();
  const form = element('form', 'third-party-login third-party-daikin-form',
    element('p', 'third-party-hint', '添加与电脑在同一 Wi-Fi 下的 TCL Wi-Fi 空调（传统 UDP 协议机型，端口 10075/10074）。直接走局域网控制，不需要 TCL 账号；采用 TCL+ 云端专用协议的新机型暂不支持。'),
    element('div', 'third-party-daikin-fields',
      element('label', 'third-party-field', element('span', '', 'IP 地址'), hostInput),
      element('label', 'third-party-field', element('span', '', '端口'), portInput),
      element('label', 'third-party-field third-party-daikin-name', element('span', '', '名称'), nameInput)),
    submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (host.busy()) return;
    const targetHost = hostInput.value.trim();
    if (!targetHost) return;
    tclAcFormOpen = false;
    void host.add(targetHost, nameInput.value.trim(), Number(portInput.value) || 10075);
  });
  form.hidden = !tclAcFormOpen;
  const toggle = element('button', 'third-party-login-toggle',
    element('span', 'third-party-brand-dot is-tcl'),
    element('span', 'third-party-login-brand', '添加 TCL 空调'),
    element('span', 'third-party-login-action', tclAcFormOpen ? '收起' : '点击添加'),
    icon('chevron'));
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(tclAcFormOpen));
  toggle.setAttribute('aria-controls', 'tcl-ac-add-form');
  form.id = 'tcl-ac-add-form';
  const fold = element('section', `third-party-login-fold${tclAcFormOpen ? ' is-open' : ''}`, toggle, form);
  toggle.addEventListener('click', () => {
    const next = form.hidden;
    tclAcFormOpen = next;
    form.hidden = !next;
    fold.classList.toggle('is-open', next);
    toggle.setAttribute('aria-expanded', String(next));
    const action = toggle.querySelector<HTMLElement>('.third-party-login-action');
    if (action) action.textContent = next ? '收起' : '点击添加';
    if (next) hostInput.focus({preventScroll: true});
  });

  const scanButton = element('button', 'button button-small button-secondary', host.busy() ? '正在扫描…' : '扫描局域网 TCL');
  scanButton.type = 'button'; scanButton.disabled = host.busy();
  scanButton.addEventListener('click', () => { void host.discover(); });
  const refreshButton = element('button', 'button button-small button-secondary', '刷新状态');
  refreshButton.type = 'button'; refreshButton.disabled = host.busy();
  refreshButton.addEventListener('click', () => { void host.refresh(); });
  section.append(
    element('div', 'third-party-lan-head',
      element('div', '', element('h3', 'third-party-lan-title', 'TCL 空调（局域网）'),
        element('span', 'third-party-lan-subtitle', '局域网 UDP 10075 直连 · 需与电脑在同一 Wi-Fi')),
      element('span', 'third-party-lan-actions', refreshButton, scanButton)),
    fold);
  if (failure) section.append(element('p', 'third-party-error', failure));

  const discovered = host.discovered();
  if (discovered.length) {
    const list = element('div', 'third-party-discovered');
    for (const item of discovered) {
      const addButton = element('button', 'button button-small button-primary', host.busy() ? '添加中…' : '添加');
      addButton.type = 'button'; addButton.disabled = host.busy();
      addButton.addEventListener('click', () => { void host.add(item.host, item.name, item.port); });
      list.append(element('div', 'third-party-discovered-row',
        element('span', 'third-party-discovered-name', item.name || 'TCL 空调'),
        element('span', 'third-party-discovered-address', `${item.host}:${item.port}`), addButton));
    }
    section.append(list);
  }

  if (!state.devices.length) {
    section.append(element('p', 'third-party-empty', host.loading() ? '正在读取 TCL 空调…' : '还没有添加 TCL 空调，可点击「扫描局域网 TCL」自动发现，或手动填写 IP。'));
    section.append(thirdPartyDiagnosticsButton('tcl-ac', () => state));
    return section;
  }
  const grid = element('div', 'third-party-grid');
  for (const device of state.devices) {
    const summary = device.online
      ? `${device.current != null ? `当前 ${device.current.toFixed(1)}℃ · ` : ''}${device.modeLabel || '—'}${device.target != null ? ` · 设定 ${device.target}℃` : ''}`
      : device.error || '离线（请检查空调是否通电并连接 Wi-Fi）';
    const controls = element('span', 'third-party-daikin-controls');
    const power = element('button', `button button-small ${device.power && device.online ? 'button-primary' : 'button-secondary'}`, device.power ? '已开机' : '已关机');
    power.type = 'button'; power.disabled = !device.online || host.busy();
    power.addEventListener('click', () => { void host.control(device.id, {power: !device.power}); });
    const cooler = element('button', 'button button-small button-secondary third-party-round', '−');
    cooler.type = 'button'; cooler.disabled = !device.online || host.busy() || device.target == null;
    cooler.setAttribute('aria-label', '降低温度');
    cooler.addEventListener('click', () => { if (device.target != null) void host.control(device.id, {target: Math.max(16, Math.round(device.target) - 1)}); });
    const warmer = element('button', 'button button-small button-secondary third-party-round', '＋');
    warmer.type = 'button'; warmer.disabled = !device.online || host.busy() || device.target == null;
    warmer.setAttribute('aria-label', '升高温度');
    warmer.addEventListener('click', () => { if (device.target != null) void host.control(device.id, {target: Math.min(31, Math.round(device.target) + 1)}); });
    const modeButton = element('button', 'button button-small button-secondary', `模式：${device.modeLabel || '—'}`);
    modeButton.type = 'button'; modeButton.disabled = !device.online || host.busy();
    modeButton.addEventListener('click', () => {
      const index = tclAcModes.indexOf(device.mode);
      const next = tclAcModes[(index + 1 + tclAcModes.length) % tclAcModes.length];
      void host.control(device.id, {mode: next});
    });
    controls.append(power, cooler, element('span', 'third-party-daikin-temp', device.target != null ? `${Math.round(device.target)}℃` : '--'), warmer, modeButton);
    const remove = element('button', 'button button-small button-quiet', '删除'); remove.type = 'button'; remove.disabled = host.busy();
    remove.addEventListener('click', () => { void host.remove(device.id); });
    grid.append(element('article', `third-party-card third-party-lan-card${device.online ? '' : ' is-offline'}`,
      element('div', 'third-party-card-body',
        element('span', 'third-party-card-top', element('strong', 'third-party-card-name', device.name), onlineBadge(device.online)),
        element('span', 'third-party-card-model', `TCL 空调 · ${device.host}`),
        element('span', 'third-party-card-summary', summary),
        controls,
        element('span', 'third-party-lan-actions', remove))));
  }
  section.append(grid);
  return section;
}

let narwalFormOpen = false;

/** 云鲸扫地机器人（局域网 WebSocket 9002 · 本地协议）。 */
function narwalSection(host: NarwalHost): HTMLElement {
  const section = element('section', 'third-party-provider third-party-narwal brand-narwal');
  const snapshot = host.snapshot();
  const state = snapshot ?? {devices: [], error: null};
  const failure = host.error() ?? state.error ?? undefined;

  const hostInput = document.createElement('input'); hostInput.type = 'text'; hostInput.placeholder = '机器人 IP（如 192.168.1.80）'; hostInput.className = 'third-party-input';
  const portInput = document.createElement('input'); portInput.type = 'number'; portInput.min = '1'; portInput.max = '65535'; portInput.value = '9002'; portInput.placeholder = '9002'; portInput.className = 'third-party-input';
  const nameInput = document.createElement('input'); nameInput.type = 'text'; nameInput.placeholder = '名称（可选，如 客厅扫地机）'; nameInput.className = 'third-party-input';
  const submit = element('button', 'button button-primary third-party-submit', host.busy() ? '正在添加…' : '添加机器人'); submit.type = 'submit'; submit.disabled = host.busy();
  const form = element('form', 'third-party-login third-party-daikin-form',
    element('p', 'third-party-hint', '添加与电脑在同一 Wi-Fi 下、支持 9002 端口本地协议的云鲸机型（Flow / Flow 2 / Freo Z10 / X10 Pro / Freo 20 / JX 等）。不需要云鲸账号；同一时间只能有一个客户端连接，添加前请先关闭云鲸 App。'),
    element('div', 'third-party-daikin-fields',
      element('label', 'third-party-field', element('span', '', 'IP 地址'), hostInput),
      element('label', 'third-party-field', element('span', '', '端口'), portInput),
      element('label', 'third-party-field third-party-daikin-name', element('span', '', '名称'), nameInput)),
    submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (host.busy()) return;
    const targetHost = hostInput.value.trim();
    if (!targetHost) return;
    narwalFormOpen = false;
    void host.add(targetHost, nameInput.value.trim(), Number(portInput.value) || 9002);
  });
  form.hidden = !narwalFormOpen;
  const toggle = element('button', 'third-party-login-toggle',
    element('span', 'third-party-brand-dot is-narwal'),
    element('span', 'third-party-login-brand', '添加云鲸扫地机器人'),
    element('span', 'third-party-login-action', narwalFormOpen ? '收起' : '点击添加'),
    icon('chevron'));
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(narwalFormOpen));
  toggle.setAttribute('aria-controls', 'narwal-add-form');
  form.id = 'narwal-add-form';
  const fold = element('section', `third-party-login-fold${narwalFormOpen ? ' is-open' : ''}`, toggle, form);
  toggle.addEventListener('click', () => {
    const next = form.hidden;
    narwalFormOpen = next;
    form.hidden = !next;
    fold.classList.toggle('is-open', next);
    toggle.setAttribute('aria-expanded', String(next));
    const action = toggle.querySelector<HTMLElement>('.third-party-login-action');
    if (action) action.textContent = next ? '收起' : '点击添加';
    if (next) hostInput.focus({preventScroll: true});
  });

  const refreshButton = element('button', 'button button-small button-secondary', host.busy() ? '正在读取…' : '刷新状态');
  refreshButton.type = 'button'; refreshButton.disabled = host.busy();
  refreshButton.addEventListener('click', () => { void host.refresh(); });
  section.append(
    element('div', 'third-party-lan-head',
      element('div', '', element('h3', 'third-party-lan-title', '云鲸扫地机器人（局域网）'),
        element('span', 'third-party-lan-subtitle', '局域网 WebSocket 9002 直连 · 需与电脑在同一 Wi-Fi')),
      element('span', 'third-party-lan-actions', refreshButton)),
    fold);
  if (failure) section.append(element('p', 'third-party-error', failure));

  if (!state.devices.length) {
    section.append(element('p', 'third-party-empty', host.loading() ? '正在读取云鲸机器人…' : '还没有添加云鲸扫地机器人，可手动填写机器人 IP。'));
    section.append(thirdPartyDiagnosticsButton('narwal', () => state));
    return section;
  }
  const grid = element('div', 'third-party-grid');
  for (const device of state.devices) {
    const minutes = device.elapsed != null ? `${Math.floor(device.elapsed / 60)} 分 ${device.elapsed % 60} 秒` : '';
    const summary = device.online
      ? `电量 ${device.battery != null ? `${device.battery}%` : '--'} · ${device.stateLabel || '待机'}${device.charging ? ' · 充电中' : ''}${device.area != null && device.area > 0 ? ` · 已扫 ${device.area}㎡` : ''}${minutes ? ` · ${minutes}` : ''}`
      : device.error || '离线（请检查机器人是否通电并连接 Wi-Fi）';
    const controls = element('span', 'third-party-daikin-controls');
    const makeButton = (label: string, action: 'start' | 'pause' | 'resume' | 'dock' | 'locate', primary = false) => {
      const button = element('button', `button button-small ${primary ? 'button-primary' : 'button-secondary'}`, label);
      button.type = 'button'; button.disabled = !device.online || host.busy();
      button.addEventListener('click', () => { void host.control(device.id, action); });
      return button;
    };
    if (device.paused) controls.append(makeButton('继续', 'resume', true));
    else if (device.state === 'cleaning' || device.state === 'mapping') controls.append(makeButton('暂停', 'pause', true));
    else if (device.state === 'docked' || device.state === 'unknown') controls.append(makeButton('开始清扫', 'start', true));
    if (device.state !== 'docked') controls.append(makeButton('回充', 'dock'));
    controls.append(makeButton('定位', 'locate'));
    const remove = element('button', 'button button-small button-quiet', '删除'); remove.type = 'button'; remove.disabled = host.busy();
    remove.addEventListener('click', () => { void host.remove(device.id); });
    grid.append(element('article', `third-party-card third-party-lan-card${device.online ? '' : ' is-offline'}`,
      element('div', 'third-party-card-body',
        element('span', 'third-party-card-top', element('strong', 'third-party-card-name', device.name), onlineBadge(device.online)),
        element('span', 'third-party-card-model', `云鲸扫地机器人 · ${device.host}`),
        element('span', 'third-party-card-summary', summary),
        controls,
        element('span', 'third-party-lan-actions', remove))));
  }
  section.append(grid);
  return section;
}

let panasonicTvFormOpen = false;

/** 松下电视（VIERA · 局域网 55000 SOAP 控制）。 */
function panasonicTvSection(host: PanasonicTvHost): HTMLElement {
  const section = element('section', 'third-party-provider third-party-panasonic-tv brand-panasonic-tv');
  const snapshot = host.snapshot();
  const state = snapshot ?? {devices: [], error: null};
  const failure = host.error() ?? state.error ?? undefined;

  const hostInput = document.createElement('input'); hostInput.type = 'text'; hostInput.placeholder = '电视 IP（如 192.168.1.90）'; hostInput.className = 'third-party-input';
  const portInput = document.createElement('input'); portInput.type = 'number'; portInput.min = '1'; portInput.max = '65535'; portInput.value = '55000'; portInput.placeholder = '55000'; portInput.className = 'third-party-input';
  const nameInput = document.createElement('input'); nameInput.type = 'text'; nameInput.placeholder = '名称（可选，如 客厅电视）'; nameInput.className = 'third-party-input';
  const submit = element('button', 'button button-primary third-party-submit', host.busy() ? '正在添加…' : '添加电视'); submit.type = 'submit'; submit.disabled = host.busy();
  const form = element('form', 'third-party-login third-party-daikin-form',
    element('p', 'third-party-hint', '添加与电脑在同一 Wi-Fi 下、已开启电视「远程控制」的松下 VIERA 电视（55000 端口）。不需要松下账号；需要 PIN 配对加密的新款机型暂不支持。'),
    element('div', 'third-party-daikin-fields',
      element('label', 'third-party-field', element('span', '', 'IP 地址'), hostInput),
      element('label', 'third-party-field', element('span', '', '端口'), portInput),
      element('label', 'third-party-field third-party-daikin-name', element('span', '', '名称'), nameInput)),
    submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (host.busy()) return;
    const targetHost = hostInput.value.trim();
    if (!targetHost) return;
    panasonicTvFormOpen = false;
    void host.add(targetHost, nameInput.value.trim(), Number(portInput.value) || 55000);
  });
  form.hidden = !panasonicTvFormOpen;
  const toggle = element('button', 'third-party-login-toggle',
    element('span', 'third-party-brand-dot is-panasonic'),
    element('span', 'third-party-login-brand', '添加松下电视'),
    element('span', 'third-party-login-action', panasonicTvFormOpen ? '收起' : '点击添加'),
    icon('chevron'));
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(panasonicTvFormOpen));
  toggle.setAttribute('aria-controls', 'panasonic-tv-add-form');
  form.id = 'panasonic-tv-add-form';
  const fold = element('section', `third-party-login-fold${panasonicTvFormOpen ? ' is-open' : ''}`, toggle, form);
  toggle.addEventListener('click', () => {
    const next = form.hidden;
    panasonicTvFormOpen = next;
    form.hidden = !next;
    fold.classList.toggle('is-open', next);
    toggle.setAttribute('aria-expanded', String(next));
    const action = toggle.querySelector<HTMLElement>('.third-party-login-action');
    if (action) action.textContent = next ? '收起' : '点击添加';
    if (next) hostInput.focus({preventScroll: true});
  });

  const refreshButton = element('button', 'button button-small button-secondary', host.busy() ? '正在读取…' : '刷新状态');
  refreshButton.type = 'button'; refreshButton.disabled = host.busy();
  refreshButton.addEventListener('click', () => { void host.refresh(); });
  section.append(
    element('div', 'third-party-lan-head',
      element('div', '', element('h3', 'third-party-lan-title', '松下电视（局域网）'),
        element('span', 'third-party-lan-subtitle', '局域网 55000 SOAP 控制 · 需与电脑在同一 Wi-Fi')),
      element('span', 'third-party-lan-actions', refreshButton)),
    fold);
  if (failure) section.append(element('p', 'third-party-error', failure));

  if (!state.devices.length) {
    section.append(element('p', 'third-party-empty', host.loading() ? '正在读取松下电视…' : '还没有添加松下电视，可手动填写电视 IP。'));
    section.append(thirdPartyDiagnosticsButton('panasonic-tv', () => state));
    return section;
  }
  const grid = element('div', 'third-party-grid');
  for (const device of state.devices) {
    const summary = device.online
      ? `已开机 · 音量 ${device.volume != null ? `${device.volume}%` : '--'}${device.muted ? '（已静音）' : ''}`
      : device.error || '离线（可能已关机，开机按钮会发送网络唤醒）';
    const controls = element('span', 'third-party-daikin-controls');
    const makeButton = (label: string, action: PanasonicTvAction, primary = false) => {
      const button = element('button', `button button-small ${primary ? 'button-primary' : 'button-secondary'}`, label);
      button.type = 'button'; button.disabled = host.busy() || (!device.online && action !== 'power' && action !== 'on');
      button.addEventListener('click', () => { void host.control(device.id, action); });
      return button;
    };
    controls.append(
      device.online ? makeButton('关机', 'off', true) : makeButton('开机', 'on', true),
      makeButton('音量−', 'volume_down'),
      makeButton('音量＋', 'volume_up'),
      makeButton(device.muted ? '取消静音' : '静音', 'mute'),
      makeButton('主页', 'home'),
      makeButton('返回', 'back'),
      makeButton('信号源', 'input'));
    const remove = element('button', 'button button-small button-quiet', '删除'); remove.type = 'button'; remove.disabled = host.busy();
    remove.addEventListener('click', () => { void host.remove(device.id); });
    grid.append(element('article', `third-party-card third-party-lan-card${device.online ? '' : ' is-offline'}`,
      element('div', 'third-party-card-body',
        element('span', 'third-party-card-top', element('strong', 'third-party-card-name', device.name), onlineBadge(device.online)),
        element('span', 'third-party-card-model', `${device.model || '松下电视'} · ${device.host}`),
        element('span', 'third-party-card-summary', summary),
        controls,
        element('span', 'third-party-lan-actions', remove))));
  }
  section.append(grid);
  return section;
}

function ecovacsSection(host: EcovacsHost): HTMLElement {
  const section = element('section', 'third-party-provider brand-ecovacs');
  const snapshot = host.snapshot();
  if (!snapshot && host.loading()) {
    section.append(element('p', 'third-party-loading', '正在读取科沃斯设备…'));
    return section;
  }
  const state = snapshot ?? {loggedIn: false, account: null, connected: false, error: null, devices: []};
  const failure = host.error() ?? state.error ?? undefined;
  if (!state.loggedIn) {
    section.append(loginForm({
      brand: '科沃斯 ECOVACS', dot: 'is-ecovacs', busy: host.busy(), failure,
      usernamePlaceholder: '科沃斯账号（手机号/邮箱）', passwordPlaceholder: '科沃斯密码',
      hint: '用科沃斯 App（大陆版）的账号和密码登录。令牌只保存在本机；登录后可查看扫地机器人电量与状态，并控制清扫、暂停、回充。',
      onSubmit: (account, password) => { void host.login(account, password); },
    }));
    return section;
  }
  const anyOnline = state.devices.some(device => device.online);
  clearLoginDraft('科沃斯 ECOVACS');
  const gateway = element('span', `third-party-gateway${anyOnline ? ' is-online' : ''}`, anyOnline ? '已连接科沃斯云' : '科沃斯云连接未建立');
  section.append(providerToolbar(`科沃斯 ECOVACS · ${state.account ?? '已登录'}`, gateway, host.busy(), () => { void host.refresh(); }, () => { void host.logout(); }));
  if (failure) section.append(element('p', 'third-party-error', failure));
  if (!state.devices.length) {
    section.append(element('p', 'third-party-empty', host.loading() ? '正在读取科沃斯设备…' : '科沃斯账号下暂无扫地机器人。'));
    section.append(thirdPartyDiagnosticsButton('ecovacs', () => state));
    return section;
  }
  const grid = element('div', 'third-party-grid');
  for (const device of state.devices) {
    const summary = device.online
      ? `电量 ${device.battery != null ? `${device.battery}%` : '--'} · ${device.stateLabel || '待机'}${device.charging && device.stateLabel !== '充电中' ? ' · 充电中' : ''}`
      : device.error || '离线（请检查机器人是否通电并连接 Wi-Fi）';
    const controls = element('span', 'third-party-daikin-controls');
    const makeButton = (label: string, action: EcovacsAction, primary = false) => {
      const button = element('button', `button button-small ${primary ? 'button-primary' : 'button-secondary'}`, label);
      button.type = 'button'; button.disabled = !device.online || host.busy();
      button.addEventListener('click', () => { void host.control(device.id, action); });
      return button;
    };
    if (device.online) {
      if (device.paused) controls.append(makeButton('继续', 'resume', true));
      else if (device.state === 'cleaning') controls.append(makeButton('暂停', 'pause', true));
      else if (device.state === 'idle' || device.state === 'docked') controls.append(makeButton('开始清扫', 'start', true));
      if (device.state !== 'docked' && device.state !== 'cleaning' && device.state !== 'paused' && device.state !== 'returning') controls.append(makeButton('回充', 'dock'));
    }
    grid.append(element('article', `third-party-card third-party-lan-card${device.online ? '' : ' is-offline'}`,
      element('div', 'third-party-card-body',
        element('span', 'third-party-card-top', element('strong', 'third-party-card-name', device.name), onlineBadge(device.online)),
        element('span', 'third-party-card-model', `科沃斯扫地机器人 · ${device.deviceName || device.class}`),
        element('span', 'third-party-card-summary', summary),
        controls)));
  }
  section.append(grid);
  return section;
}


let xiaoyiLoginOpen = false;
let xiaoyiLoginMode: 'qr' | 'sms' = 'qr';
let xiaoyiMobileDraft = '';
let xiaoyiCodeDraft = '';

function xiaoyiLoginForm(host: XiaoyiHost, state: XiaoyiSnapshot, failure?: string): HTMLElement {
  if (failure || state.qrImage || state.qrExpired || state.smsSent) xiaoyiLoginOpen = true;

  const qrImg = state.qrImage ? document.createElement('img') : null;
  if (qrImg && state.qrImage) {
    qrImg.src = state.qrImage; qrImg.alt = '小翼管家登录二维码'; qrImg.className = 'xiaoyi-qr';
  }
  const qrButton = element('button', 'button button-small button-primary', host.busy() ? '正在获取…' : (state.qrImage ? '刷新二维码' : '获取登录二维码'));
  qrButton.type = 'button'; qrButton.disabled = host.busy();
  qrButton.addEventListener('click', () => { xiaoyiLoginOpen = true; void host.qrStart(); });
  const qrPane = element('div', 'xiaoyi-login-pane',
    qrImg,
    element('p', 'third-party-hint', state.qrImage ? '请使用天翼看家 / 小翼管家 App 扫描二维码登录。' : '点击获取二维码，再使用天翼看家 / 小翼管家 App 扫码登录。'),
    state.qrExpired ? element('p', 'third-party-error', '二维码已失效，请刷新。') : null,
    qrButton);

  const mobile = document.createElement('input');
  mobile.type = 'tel'; mobile.inputMode = 'numeric'; mobile.autocomplete = 'tel'; mobile.maxLength = 11;
  mobile.placeholder = '小翼管家绑定手机号'; mobile.className = 'third-party-input'; mobile.value = xiaoyiMobileDraft;
  mobile.addEventListener('input', () => { xiaoyiMobileDraft = mobile.value.replace(/\D/g, '').slice(0, 11); if (mobile.value !== xiaoyiMobileDraft) mobile.value = xiaoyiMobileDraft; send.disabled = host.busy() || xiaoyiMobileDraft.length !== 11; });
  const code = document.createElement('input');
  code.type = 'text'; code.inputMode = 'numeric'; code.autocomplete = 'one-time-code'; code.maxLength = 6;
  code.placeholder = '6 位短信验证码'; code.className = 'third-party-input'; code.value = xiaoyiCodeDraft;
  code.addEventListener('input', () => { xiaoyiCodeDraft = code.value.replace(/\D/g, '').slice(0, 6); if (code.value !== xiaoyiCodeDraft) code.value = xiaoyiCodeDraft; });
  const send = element('button', 'third-party-link', host.busy() ? '发送中…' : '发送验证码');
  send.type = 'button'; send.disabled = host.busy() || xiaoyiMobileDraft.length !== 11;
  send.addEventListener('click', () => { xiaoyiLoginOpen = true; void host.sendCode(xiaoyiMobileDraft); });
  const submit = element('button', 'button button-primary third-party-submit', host.busy() ? '正在登录…' : '登录');
  submit.type = 'submit'; submit.disabled = host.busy();
  const smsForm = element('form', 'xiaoyi-sms-form',
    element('label', 'third-party-field', element('span', '', '手机号'), mobile),
    element('label', 'third-party-field', element('span', '', '验证码'), code, send),
    state.smsSent ? element('p', 'third-party-hint xiaoyi-success', '验证码已发送，请输入手机收到的 6 位验证码。') : null,
    element('p', 'third-party-hint', '使用小翼管家 / 天翼看家绑定手机号登录；令牌只保存在本机。'),
    failure ? element('p', 'third-party-error', failure) : null,
    submit);
  smsForm.addEventListener('submit', event => {
    event.preventDefault();
    if (host.busy()) return;
    xiaoyiLoginOpen = true;
    void host.login(xiaoyiMobileDraft, xiaoyiCodeDraft);
  });

  const qrTab = element('button', 'xiaoyi-login-tab', '扫码登录');
  const smsTab = element('button', 'xiaoyi-login-tab', '短信登录');
  qrTab.type = 'button'; smsTab.type = 'button';
  const setMode = (mode: 'qr' | 'sms') => {
    xiaoyiLoginMode = mode;
    qrTab.classList.toggle('is-active', mode === 'qr');
    smsTab.classList.toggle('is-active', mode === 'sms');
    qrTab.setAttribute('aria-selected', String(mode === 'qr'));
    smsTab.setAttribute('aria-selected', String(mode === 'sms'));
    qrPane.hidden = mode !== 'qr';
    smsForm.hidden = mode !== 'sms';
  };
  qrTab.addEventListener('click', () => setMode('qr'));
  smsTab.addEventListener('click', () => setMode('sms'));
  qrPane.hidden = xiaoyiLoginMode !== 'qr';
  smsForm.hidden = xiaoyiLoginMode !== 'sms';
  qrTab.classList.toggle('is-active', xiaoyiLoginMode === 'qr');
  smsTab.classList.toggle('is-active', xiaoyiLoginMode === 'sms');
  qrTab.setAttribute('aria-selected', String(xiaoyiLoginMode === 'qr'));
  smsTab.setAttribute('aria-selected', String(xiaoyiLoginMode === 'sms'));

  const panel = element('div', 'third-party-login xiaoyi-login', element('div', 'xiaoyi-login-tabs', qrTab, smsTab), qrPane, smsForm);
  panel.hidden = !xiaoyiLoginOpen;
  const toggle = element('button', 'third-party-login-toggle',
    element('span', 'third-party-brand-dot is-xiaoyi'),
    element('span', 'third-party-login-brand', '小翼管家 / 天翼看家'),
    element('span', 'third-party-login-action', xiaoyiLoginOpen ? '收起' : '点击登录'),
    icon('chevron'));
  toggle.type = 'button'; toggle.setAttribute('aria-expanded', String(xiaoyiLoginOpen));
  const fold = element('section', `third-party-login-fold${xiaoyiLoginOpen ? ' is-open' : ''}`, toggle, panel);
  toggle.addEventListener('click', () => {
    const next = panel.hidden;
    xiaoyiLoginOpen = next; panel.hidden = !next;
    fold.classList.toggle('is-open', next);
    toggle.setAttribute('aria-expanded', String(next));
    const action = toggle.querySelector<HTMLElement>('.third-party-login-action');
    if (action) action.textContent = next ? '收起' : '点击登录';
    if (next && xiaoyiLoginMode === 'qr' && !state.qrImage && !host.busy()) void host.qrStart();
  });
  return fold;
}

function xiaoyiSection(host: XiaoyiHost): HTMLElement {
  const section = element('section', 'third-party-provider third-party-xiaoyi brand-xiaoyi');
  const snapshot = host.snapshot();
  if (!snapshot && host.loading()) {
    section.append(element('p', 'third-party-loading', '正在读取小翼管家设备…'));
    return section;
  }
  const state = snapshot ?? {loggedIn: false, account: null, connected: false, loading: false, error: null, devices: [], qrImage: null, qrExpired: false, smsSent: false};
  const failure = host.error() ?? state.error ?? undefined;
  if (!state.loggedIn) {
    section.append(xiaoyiLoginForm(host, state, failure));
    return section;
  }
  const gateway = element('span', `third-party-gateway${state.connected ? ' is-online' : ''}`, state.connected ? '已连接小翼管家云' : '小翼管家云连接未建立');
  section.append(providerToolbar(`小翼管家 / 天翼看家 · ${state.account ?? '已登录'}`, gateway, host.busy() || state.loading, () => { void host.refresh(); }, () => { void host.logout(); }));
  if (failure) section.append(element('p', 'third-party-error', failure));
  if (!state.devices.length) {
    section.append(element('p', 'third-party-empty', host.loading() || state.loading ? '正在读取小翼管家设备…' : '小翼管家账号下暂无摄像头。'));
    section.append(thirdPartyDiagnosticsButton('xiaoyi', () => state));
    return section;
  }
  const grid = element('div', 'third-party-grid');
  for (const device of state.devices) {
    const top = element('span', 'third-party-card-top', element('strong', 'third-party-card-name', device.name), onlineBadge(device.online));
    const summary = [device.categoryLabel || '天翼看家摄像头', device.ptz ? '支持云台' : '', device.cloudActive ? '云存储' : ''].filter(Boolean).join(' · ');
    grid.append(cardShell(device, top, device.model || '天翼看家摄像头', summary, false, () => host.openDevice(device.id)));
  }
  section.append(grid);
  return section;
}

/** 小翼管家摄像头详情：设备信息与实时流地址。 */
export function xiaoyiDevicePage(host: XiaoyiHost, deviceId: string): HTMLElement {
  const page = element('section', 'third-party-device-page');
  const snapshot = host.snapshot();
  const device = snapshot?.devices.find(item => item.id === deviceId);
  const back = element('button', 'third-party-back', '返回第三方智能'); back.type = 'button';
  back.addEventListener('click', () => host.closeDevice());
  if (!device) {
    page.append(back, element('p', 'third-party-empty', '没有找到这台小翼管家摄像头，可能已被移除。'));
    return page;
  }
  page.append(
    element('header', 'third-party-device-head',
      back,
      element('div', 'third-party-device-title', element('h2', '', device.name), onlineBadge(device.online), element('span', 'third-party-device-model', device.model || device.categoryLabel))),
  );
  const failure = host.error() ?? snapshot?.error ?? undefined;
  if (failure) page.append(element('p', 'third-party-error', failure));
  const rows: [string, string][] = [
    ['类型', device.categoryLabel || '天翼看家摄像头'],
    ['型号', device.model || '--'],
    ['设备编号', device.id],
    ['在线状态', device.online ? '在线' : '离线'],
    ['固件版本', device.firmware || '--'],
    ['云台控制', device.ptz ? '支持' : '不支持'],
    ['云存储', device.cloudActive ? '已开通' : '未开通 / 未知'],
    ['接入方式', device.legacy ? '小翼管家云（兼容通道）' : '小翼管家云'],
  ];
  const box = element('div', 'third-party-section');
  box.append(element('h3', '', '设备信息'));
  for (const [label, value] of rows) {
    box.append(element('div', 'third-party-attr third-party-reading', element('span', 'third-party-attr-label', label), element('span', 'third-party-attr-value', value)));
  }
  page.append(box);

  const media = host.media();
  const current = media?.deviceId === device.id ? media : undefined;
  const quality = document.createElement('select'); quality.className = 'third-party-select xiaoyi-quality';
  const high = document.createElement('option'); high.value = '1'; high.textContent = '高清'; quality.append(high);
  const low = document.createElement('option'); low.value = '0'; low.textContent = '标清'; quality.append(low);
  if (current?.quality === '0') quality.value = '0';
  const fetch = element('button', 'button button-small button-primary', current?.loading ? '正在获取…' : (current?.url ? '重新获取' : '获取实时视频地址'));
  fetch.type = 'button'; fetch.disabled = !!current?.loading;
  fetch.addEventListener('click', () => { void host.fetchMedia(device.id, quality.value); });
  const mediaBox = element('div', 'third-party-section xiaoyi-media');
  mediaBox.append(element('h3', '', '实时视频'));
  mediaBox.append(element('div', 'third-party-attr', element('span', 'third-party-attr-label', '视频清晰度'), quality), element('div', 'xiaoyi-media-actions', fetch));
  if (current?.error) mediaBox.append(element('p', 'third-party-error', current.error));
  if (current?.url) {
    const input = document.createElement('input'); input.type = 'text'; input.readOnly = true; input.className = 'third-party-input xiaoyi-media-url'; input.value = current.url;
    const copy = element('button', 'button button-small button-secondary', '复制地址'); copy.type = 'button';
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(current.url!); copy.textContent = '已复制'; }
      catch { input.focus(); input.select(); try { document.execCommand('copy'); copy.textContent = '已复制'; } catch { /* 保留原按钮文字 */ } }
      setTimeout(() => { copy.textContent = '复制地址'; }, 1400);
    });
    mediaBox.append(element('div', 'xiaoyi-media-url-row', input, copy));
  }
  mediaBox.append(element('p', 'third-party-hint', '当前提供天翼看家实时流 RTSP 地址，可复制到支持 RTSP 的播放器/客户端播放；若设备离线或未开通云存储，请先在官方 App 确认。'));
  page.append(mediaBox);
  return page;
}


let hejiaqinLoginOpen = false;
let hejiaqinLoginMode: 'password' | 'sms' = 'password';
let hejiaqinPhoneDraft = '';
let hejiaqinCodeDraft = '';

function hejiaqinLoginForm(host: HejiaqinHost, state: HejiaqinSnapshot, failure?: string): HTMLElement {
  if (failure || state.smsSent) hejiaqinLoginOpen = true;

  const phone = document.createElement('input');
  phone.type = 'tel'; phone.inputMode = 'numeric'; phone.autocomplete = 'tel'; phone.maxLength = 11;
  phone.placeholder = '和家亲绑定手机号'; phone.className = 'third-party-input'; phone.value = hejiaqinPhoneDraft;
  const code = document.createElement('input');
  code.type = 'text'; code.inputMode = 'numeric'; code.autocomplete = 'one-time-code'; code.maxLength = 6;
  code.placeholder = '6 位短信验证码'; code.className = 'third-party-input'; code.value = hejiaqinCodeDraft;
  const send = element('button', 'third-party-link', host.busy() ? '发送中…' : '发送验证码');
  send.type = 'button'; send.disabled = host.busy() || hejiaqinPhoneDraft.length !== 11;
  const smsSubmit = element('button', 'button button-primary third-party-submit', host.busy() ? '正在登录…' : '登录');
  smsSubmit.type = 'submit'; smsSubmit.disabled = host.busy();
  phone.addEventListener('input', () => {
    hejiaqinPhoneDraft = phone.value.replace(/\D/g, '').slice(0, 11);
    if (phone.value !== hejiaqinPhoneDraft) phone.value = hejiaqinPhoneDraft;
    send.disabled = host.busy() || hejiaqinPhoneDraft.length !== 11;
  });
  code.addEventListener('input', () => {
    hejiaqinCodeDraft = code.value.replace(/\D/g, '').slice(0, 6);
    if (code.value !== hejiaqinCodeDraft) code.value = hejiaqinCodeDraft;
  });
  send.addEventListener('click', () => { hejiaqinLoginOpen = true; void host.sendCode(hejiaqinPhoneDraft); });
  const smsForm = element('form', 'xiaoyi-sms-form',
    element('label', 'third-party-field', element('span', '', '手机号'), phone),
    element('label', 'third-party-field', element('span', '', '验证码'), code, send),
    state.smsSent ? element('p', 'third-party-hint xiaoyi-success', '验证码已发送，请输入手机收到的 6 位验证码。') : null,
    element('p', 'third-party-hint', '使用和家亲 / 移动爱家绑定手机号登录；会话令牌只保存在本机。'),
    failure ? element('p', 'third-party-error', failure) : null,
    smsSubmit);
  smsForm.addEventListener('submit', event => {
    event.preventDefault();
    if (host.busy()) return;
    hejiaqinLoginOpen = true;
    void host.login(hejiaqinPhoneDraft, hejiaqinCodeDraft);
  });

  const passwordPhone = document.createElement('input');
  passwordPhone.type = 'tel'; passwordPhone.inputMode = 'numeric'; passwordPhone.autocomplete = 'tel'; passwordPhone.maxLength = 11;
  passwordPhone.placeholder = '和家亲绑定手机号'; passwordPhone.className = 'third-party-input'; passwordPhone.value = hejiaqinPhoneDraft;
  const password = document.createElement('input');
  password.type = 'password'; password.autocomplete = 'current-password'; password.placeholder = '和家亲登录密码'; password.className = 'third-party-input';
  const passwordSubmit = element('button', 'button button-primary third-party-submit', host.busy() ? '正在登录…' : '登录');
  passwordSubmit.type = 'submit'; passwordSubmit.disabled = host.busy();
  passwordPhone.addEventListener('input', () => {
    hejiaqinPhoneDraft = passwordPhone.value.replace(/\D/g, '').slice(0, 11);
    if (passwordPhone.value !== hejiaqinPhoneDraft) passwordPhone.value = hejiaqinPhoneDraft;
  });
  const passwordForm = element('form', 'xiaoyi-sms-form',
    element('label', 'third-party-field', element('span', '', '手机号'), passwordPhone),
    element('label', 'third-party-field', element('span', '', '密码'), password),
    element('p', 'third-party-hint', '使用和家亲 App 账号密码登录；密码只用于本次登录校验，不会保存在本机。'),
    failure ? element('p', 'third-party-error', failure) : null,
    passwordSubmit);
  passwordForm.addEventListener('submit', event => {
    event.preventDefault();
    if (host.busy()) return;
    if (!hejiaqinPhoneDraft || !password.value) return;
    hejiaqinLoginOpen = true;
    void host.passwordLogin(hejiaqinPhoneDraft, password.value);
  });

  const passwordTab = element('button', 'xiaoyi-login-tab', '密码登录');
  const smsTab = element('button', 'xiaoyi-login-tab', '短信登录');
  passwordTab.type = 'button'; smsTab.type = 'button';
  const setMode = (mode: 'password' | 'sms') => {
    hejiaqinLoginMode = mode;
    passwordTab.classList.toggle('is-active', mode === 'password');
    smsTab.classList.toggle('is-active', mode === 'sms');
    passwordTab.setAttribute('aria-selected', String(mode === 'password'));
    smsTab.setAttribute('aria-selected', String(mode === 'sms'));
    passwordForm.hidden = mode !== 'password';
    smsForm.hidden = mode !== 'sms';
  };
  passwordTab.addEventListener('click', () => setMode('password'));
  smsTab.addEventListener('click', () => setMode('sms'));
  setMode(hejiaqinLoginMode);

  const panel = element('div', 'third-party-login xiaoyi-login', element('div', 'xiaoyi-login-tabs', passwordTab, smsTab), passwordForm, smsForm);
  panel.hidden = !hejiaqinLoginOpen;
  const toggle = element('button', 'third-party-login-toggle',
    element('span', 'third-party-brand-dot is-hejiaqin'),
    element('span', 'third-party-login-brand', '和家亲 / 移动爱家'),
    element('span', 'third-party-login-action', hejiaqinLoginOpen ? '收起' : '点击登录'),
    icon('chevron'));
  toggle.type = 'button'; toggle.setAttribute('aria-expanded', String(hejiaqinLoginOpen));
  const fold = element('section', `third-party-login-fold${hejiaqinLoginOpen ? ' is-open' : ''}`, toggle, panel);
  toggle.addEventListener('click', () => {
    const next = panel.hidden;
    hejiaqinLoginOpen = next; panel.hidden = !next;
    fold.classList.toggle('is-open', next);
    toggle.setAttribute('aria-expanded', String(next));
    const action = toggle.querySelector<HTMLElement>('.third-party-login-action');
    if (action) action.textContent = next ? '收起' : '点击登录';
  });
  return fold;
}

function hejiaqinSection(host: HejiaqinHost): HTMLElement {
  const section = element('section', 'third-party-provider third-party-hejiaqin brand-hejiaqin');
  const snapshot = host.snapshot();
  if (!snapshot && host.loading()) {
    section.append(element('p', 'third-party-loading', '正在读取和家亲设备…'));
    return section;
  }
  const state = snapshot ?? {loggedIn: false, account: null, connected: false, loading: false, error: null, devices: [], smsSent: false};
  const failure = host.error() ?? state.error ?? undefined;
  if (!state.loggedIn) {
    section.append(hejiaqinLoginForm(host, state, failure));
    return section;
  }
  const gateway = element('span', `third-party-gateway${state.connected ? ' is-online' : ''}`, state.connected ? '已连接和家亲云' : '和家亲云连接未建立');
  section.append(providerToolbar(`和家亲 / 移动爱家 · ${state.account ?? '已登录'}`, gateway, host.busy() || state.loading, () => { void host.refresh(); }, () => { void host.logout(); }));
  if (failure) section.append(element('p', 'third-party-error', failure));
  if (!state.devices.length) {
    const relogin = !!failure && /登录已失效|认证失败|重新登录/.test(failure);
    // 登录态被服务端作废时，再说「暂无摄像头」会误导，改成引导重新登录。
    if (!failure) section.append(element('p', 'third-party-empty', host.loading() || state.loading ? '正在读取和家亲设备…' : '和家亲账号下暂无摄像头。'));
    if (relogin) {
      const again = element('button', 'third-party-relogin', '重新登录');
      again.type = 'button';
      again.addEventListener('click', () => { hejiaqinLoginOpen = true; void host.logout(); });
      section.append(again);
    }
    if (!host.loading() && !state.loading) section.append(thirdPartyDiagnosticsButton('hejiaqin', () => state));
    return section;
  }
  const grid = element('div', 'third-party-grid');
  for (const device of state.devices) {
    const top = element('span', 'third-party-card-top', element('strong', 'third-party-card-name', device.name), onlineBadge(device.online));
    const summary = [device.categoryLabel || '和家亲摄像头', device.ptz ? '支持云台' : ''].filter(Boolean).join(' · ');
    grid.append(cardShell(device, top, device.model || '和家亲摄像头', summary, false, () => host.openDevice(device.id)));
  }
  section.append(grid);
  return section;
}

/** 和家亲摄像头详情：设备信息与直接进入九宫格实时画面的入口。 */
export function hejiaqinDevicePage(host: HejiaqinHost, deviceId: string): HTMLElement {
  const page = element('section', 'third-party-device-page');
  const snapshot = host.snapshot();
  const device = snapshot?.devices.find(item => item.id === deviceId);
  const back = element('button', 'third-party-back', '返回第三方智能'); back.type = 'button';
  back.addEventListener('click', () => host.closeDevice());
  if (!device) {
    page.append(back, element('p', 'third-party-empty', '没有找到这台和家亲摄像头，可能已被移除。'));
    return page;
  }
  page.append(
    element('header', 'third-party-device-head',
      back,
      element('div', 'third-party-device-title', element('h2', '', device.name), onlineBadge(device.online), element('span', 'third-party-device-model', device.model || device.categoryLabel))),
  );
  const failure = host.error() ?? snapshot?.error ?? undefined;
  if (failure) page.append(element('p', 'third-party-error', failure));
  const rows: [string, string][] = [
    ['类型', device.categoryLabel || '和家亲摄像头'],
    ['型号', device.model || '--'],
    ['设备编号', device.id],
    ['在线状态', device.online ? '在线' : '离线'],
    ['固件版本', device.firmware || '--'],
    ['云台控制', device.ptz ? '支持' : '不支持'],
    ['接入方式', '和家亲云（H.265 FLV 转封装）'],
  ];
  const box = element('div', 'third-party-section');
  box.append(element('h3', '', '设备信息'));
  for (const [label, value] of rows) {
    box.append(element('div', 'third-party-attr third-party-reading', element('span', 'third-party-attr-label', label), element('span', 'third-party-attr-value', value)));
  }
  page.append(box);

  const live = element('button', 'button button-small button-primary', '在九宫格中查看实时画面');
  live.type = 'button';
  live.addEventListener('click', () => host.openLive(device.id));
  const refresh = element('button', 'button button-small button-secondary', snapshot?.loading ? '刷新中…' : '刷新状态');
  refresh.type = 'button'; refresh.disabled = !!snapshot?.loading;
  refresh.addEventListener('click', () => { void host.refresh(); });
  const mediaBox = element('div', 'third-party-section xiaoyi-media');
  mediaBox.append(element('h3', '', '实时画面'));
  mediaBox.append(element('div', 'xiaoyi-media-actions', live, refresh));
  mediaBox.append(element('p', 'third-party-hint', '点击后会在九宫格中直接打开这台摄像头的实时画面；和家亲云端返回 H.265 FLV 流，由监控播放器自动转封装播放，首帧可能需要几秒。若显示离线，请先在和家亲 App 确认设备在线。'));
  page.append(mediaBox);
  return page;
}

function ezvizSection(host: EzvizHost): HTMLElement {
  const section = element('section', 'third-party-provider brand-ezviz');
  const snapshot = host.snapshot();
  if (!snapshot && host.loading()) {
    section.append(element('p', 'third-party-loading', '正在读取萤石设备…'));
    return section;
  }
  const state = snapshot ?? {loggedIn: false, account: null, connected: false, error: null, devices: [], codeRequired: false, codeChannel: null};
  const failure = host.error() ?? state.error ?? undefined;
  if (!state.loggedIn) {
    // 账号开了终端绑定时，验证码多数走短信；只有受信任设备通道才去萤石 App 里找。
    const bySms = state.codeChannel === 'sms';
    section.append(loginForm({
      brand: '萤石 EZVIZ', dot: 'is-ezviz', busy: host.busy(), failure,
      usernamePlaceholder: '萤石账号（手机号/邮箱）', passwordPlaceholder: '萤石密码',
      hint: state.codeRequired
        ? (bySms
          ? '账号开启了终端绑定，验证码已通过短信发到绑定的手机，请注意查收（短信可能延迟一两分钟）；填好后点登录。'
          : '已向账号的受信任设备（手机上已登录的萤石 App）请求安全验证码，这不是普通短信；请到萤石 App 的安全验证/消息里查看后填写，验证码至少 6 位。')
        : '用萤石云 App 的账号和密码登录。账号只保存在本机；异地摄像头通过萤石云读取状态。',
      initiallyOpen: state.codeRequired,
      verification: state.codeRequired ? {
        label: '验证码', placeholder: bySms ? '短信验证码' : '萤石安全验证码', sendLabel: '重新发送验证码',
        onSend: () => { void host.sendCode(); },
      } : undefined,
      onSubmit: (account, password, code) => { void host.login(account, password, code); },
    }));
    return section;
  }
  clearLoginDraft('萤石 EZVIZ');
  const gateway = element('span', `third-party-gateway${state.connected ? ' is-online' : ''}`, state.connected ? '已连接萤石云' : '萤石云连接未建立');
  section.append(providerToolbar(`萤石 EZVIZ · ${state.account ?? '已登录'}`, gateway, host.busy(), () => host.refresh(), () => { void host.logout(); }));
  if (failure) section.append(element('p', 'third-party-error', failure));
  if (!state.devices.length) {
    section.append(element('p', 'third-party-empty', host.loading() ? '正在读取萤石设备…' : '萤石账号下暂无设备。'));
    section.append(thirdPartyDiagnosticsButton('ezviz', () => state));
    return section;
  }
  const grid = element('div', 'third-party-grid');
  for (const device of state.devices) {
    const top = element('span', 'third-party-card-top', element('strong', 'third-party-card-name', device.name), onlineBadge(device.online));
    const summary = `${device.categoryLabel} · ${device.online ? '在线' : '离线'}`;
    grid.append(cardShell(device, top, device.model || device.firmware || '萤石设备', summary, false, () => host.openDevice(device.id)));
  }
  section.append(grid);
  return section;
}

/** 萤石设备详情页：显示设备身份与云端状态。 */
export function ezvizDevicePage(host: EzvizHost, deviceId: string): HTMLElement {
  const page = element('section', 'third-party-device-page');
  const snapshot = host.snapshot();
  const device = snapshot?.devices.find(item => item.id === deviceId);
  const back = element('button', 'third-party-back', '返回第三方智能'); back.type = 'button';
  back.addEventListener('click', () => host.closeDevice());
  if (!device) {
    page.append(back, element('p', 'third-party-empty', '没有找到这台萤石设备，可能已被移除。'));
    return page;
  }
  page.append(
    element('header', 'third-party-device-head',
      back,
      element('div', 'third-party-device-title', element('h2', '', device.name), onlineBadge(device.online), element('span', 'third-party-device-model', device.model || device.categoryLabel))),
  );
  const failure = host.error() ?? snapshot?.error ?? undefined;
  if (failure) page.append(element('p', 'third-party-error', failure));
  const rows: [string, string][] = [
    ['类型', device.categoryLabel],
    ['型号', device.model || '--'],
    ['序列号', device.id],
    ['在线状态', device.online ? '在线' : '离线'],
    ['固件版本', device.firmware || '--'],
    ['接入方式', '萤石云账号'],
  ];
  const box = element('div', 'third-party-section');
  box.append(element('h3', '', '设备信息'));
  for (const [label, value] of rows) {
    box.append(element('div', 'third-party-attr third-party-reading', element('span', 'third-party-attr-label', label), element('span', 'third-party-attr-value', value)));
  }
  page.append(box);
  return page;
}

function mideaToAttribute(control: MideaControl): HaierAttribute {
  const value = control.kind === 'switch' ? !!control.on : control.value;
  return {
    name: control.name, desc: control.label, value,
    readable: true, writable: true, kind: control.kind,
    min: control.min ?? null, max: control.max ?? null, step: control.step ?? null,
    options: (control.options ?? []).map(option => ({value: option.value, label: option.label})),
  };
}

function controlRow(host: ControlHost, deviceId: string, online: boolean, attribute: HaierAttribute): HTMLElement {
  const disabled = !online || host.busy();
  const row = element('div', 'third-party-attr');
  if (attribute.kind === 'switch') {
    const on = haierSwitchOn(attribute.value);
    const toggle = element('button', `third-party-switch${on ? ' is-on' : ''}`);
    toggle.type = 'button'; toggle.setAttribute('role', 'switch'); toggle.setAttribute('aria-checked', String(on)); toggle.disabled = disabled;
    toggle.setAttribute('aria-label', attribute.desc);
    toggle.addEventListener('click', () => { void host.control(deviceId, {[attribute.name]: !on}); });
    row.append(element('span', 'third-party-attr-label', attribute.desc), toggle);
    return row;
  }
  if (attribute.kind === 'button') {
    const press = element('button', 'button button-small button-secondary', attribute.desc);
    press.type = 'button'; press.disabled = disabled;
    press.addEventListener('click', () => {
      const value = attribute.options[0]?.value ?? true;
      void host.control(deviceId, {[attribute.name]: value});
    });
    row.append(element('span', 'third-party-attr-label', attribute.desc), press);
    return row;
  }
  if (attribute.kind === 'select') {
    const select = document.createElement('select'); select.className = 'third-party-select'; select.disabled = disabled; select.setAttribute('aria-label', attribute.desc);
    let matched = false;
    for (const option of attribute.options) {
      const node = document.createElement('option');
      node.value = String(option.value); node.textContent = option.label;
      const selected = String(option.value) === String(attribute.value);
      node.selected = selected; matched = matched || selected;
      select.append(node);
    }
    if (!matched && attribute.value !== null && attribute.value !== undefined) {
      const node = document.createElement('option');
      node.value = String(attribute.value); node.textContent = `未知(${String(attribute.value)})`; node.selected = true;
      select.append(node);
    }
    select.addEventListener('change', () => {
      const option = attribute.options.find(item => String(item.value) === select.value);
      if (option) void host.control(deviceId, {[attribute.name]: option.value});
    });
    row.append(element('span', 'third-party-attr-label', attribute.desc), select);
    return row;
  }
  if (attribute.kind === 'number') {
    const input = document.createElement('input'); input.type = 'number'; input.className = 'third-party-number'; input.disabled = disabled;
    if (typeof attribute.min === 'number') input.min = String(attribute.min);
    if (typeof attribute.max === 'number') input.max = String(attribute.max);
    input.step = String(attribute.step ?? 1);
    const current = typeof attribute.value === 'number' ? attribute.value : Number(attribute.value);
    input.value = Number.isFinite(current) ? String(current) : '';
    const apply = element('button', 'button button-small button-secondary', '设置'); apply.type = 'button'; apply.disabled = disabled;
    apply.addEventListener('click', () => {
      const value = Number(input.value);
      if (!Number.isFinite(value)) return;
      void host.control(deviceId, {[attribute.name]: value});
    });
    row.append(element('span', 'third-party-attr-label', attribute.desc), element('span', 'third-party-number-row', input, apply));
    return row;
  }
  return row;
}

/** 海尔设备详情页：把主要功能（电源、温度、预约/定时）做成图形交互，次要读数收进网格卡片。 */
function heroCard(host: ControlHost, deviceId: string, online: boolean, power?: HaierAttribute, currentTemp?: HaierAttribute): HTMLElement {
  const on = power ? haierSwitchOn(power.value) : false;
  const raw = currentTemp ? Number(currentTemp.value) : NaN;
  const showTemp = currentTemp && Number.isFinite(raw);
  const toggle = element('button', `third-party-power${on ? ' is-on' : ''}`, element('span', 'third-party-power-dot', on ? '开' : '关'));
  toggle.type = 'button'; toggle.setAttribute('role', 'switch'); toggle.setAttribute('aria-checked', String(on));
  toggle.setAttribute('aria-label', on ? '已开机，点击关机' : '已关机，点击开机');
  toggle.disabled = !online || host.busy();
  if (power) toggle.addEventListener('click', () => { void host.control(deviceId, {[power.name]: !on}); });
  const temp = showTemp
    ? element('div', 'third-party-hero-temp', element('strong', '', String(Math.round(raw))), element('span', '', currentTemp!.desc))
    : element('div', 'third-party-hero-temp', element('strong', '', '--'), element('span', '', '暂无温度'));
  return element('div', 'third-party-hero', temp, toggle);
}

function attrKey(a: HaierAttribute): string {
  return `${a.name} ${a.desc}`.toLowerCase();
}

function attrNumber(a: HaierAttribute): number | undefined {
  const raw = typeof a.value === 'number' ? a.value : Number(String(a.value ?? '').trim());
  return Number.isFinite(raw) ? raw : undefined;
}

function attrWritable(a: HaierAttribute): boolean {
  return a.writable && a.kind !== 'sensor';
}

function attrOn(a: HaierAttribute): boolean {
  if (a.kind === 'switch') return haierSwitchOn(a.value);
  const text = haierValueText(a);
  if (/关|停止|关闭|不支持|未开启|否/.test(text)) return false;
  if (/开|启动|开始|开启|是/.test(text)) return true;
  return haierSwitchOn(a.value) || a.options.length >= 2;
}

/** 点击只写属性：布尔取反、多选项轮换、单向按钮发选项值。 */
function toggleAttribute(host: ControlHost, deviceId: string, online: boolean, a: HaierAttribute): void {
  if (!online || host.busy() || !attrWritable(a)) return;
  const opts = a.options;
  if (opts.length >= 2) {
    const idx = opts.findIndex(option => String(option.value) === String(a.value));
    const next = opts[(idx + 1) % opts.length] ?? opts[0];
    void host.control(deviceId, {[a.name]: next.value});
    return;
  }
  if (opts.length === 1) {
    void host.control(deviceId, {[a.name]: opts[0].value});
    return;
  }
  void host.control(deviceId, {[a.name]: !attrOn(a)});
}

function switchControl(host: ControlHost, deviceId: string, online: boolean, a: HaierAttribute): HTMLButtonElement {
  const on = attrOn(a);
  const toggle = element('button', `third-party-switch${on ? ' is-on' : ''}`);
  toggle.type = 'button';
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-checked', String(on));
  toggle.setAttribute('aria-label', a.desc);
  toggle.disabled = !online || host.busy() || !attrWritable(a);
  toggle.addEventListener('click', () => {
    const opts = a.options;
    if (opts.length === 2) {
      const next = opts.find(option => String(option.value) !== String(a.value)) ?? opts[0];
      void host.control(deviceId, {[a.name]: next.value});
    } else {
      toggleAttribute(host, deviceId, online, a);
    }
  });
  return toggle;
}

function tempDial(host: ControlHost, deviceId: string, online: boolean, attribute: HaierAttribute): HTMLElement {
  const writable = attrWritable(attribute) && online && !host.busy();
  const numeric = attrNumber(attribute);
  const value = numeric !== undefined ? Math.round(numeric) : 0;
  const step = typeof attribute.step === 'number' && attribute.step > 0 ? attribute.step : 1;
  const min = Math.min(typeof attribute.min === 'number' ? attribute.min : 35, value);
  const max = Math.max(typeof attribute.max === 'number' ? attribute.max : 75, value);
  const minus = element('button', 'third-party-dial-btn', '−'); minus.type = 'button'; minus.disabled = !writable || value <= min;
  const plus = element('button', 'third-party-dial-btn', '＋'); plus.type = 'button'; plus.disabled = !writable || value >= max;
  const readout = element('strong', 'third-party-dial-value', String(value));
  const set = (next: number) => { void host.control(deviceId, {[attribute.name]: Math.min(max, Math.max(min, next))}); };
  minus.addEventListener('click', () => set(value - step));
  plus.addEventListener('click', () => set(value + step));
  const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
  const fill = element('div', 'third-party-dial-fill'); fill.style.width = `${pct}%`;
  const hint = attrWritable(attribute) ? '' : ' · 当前仅显示';
  return element('div', `third-party-dial${writable ? '' : ' is-readonly'}`,
    element('div', 'third-party-dial-head', element('span', '', attribute.desc), hint ? element('span', 'third-party-dial-hint', hint.replace(' · ', '')) : null),
    element('div', 'third-party-dial-body', minus, element('div', 'third-party-dial-readout', readout, element('span', '', '°C')), plus),
    element('div', 'third-party-dial-track', fill),
    element('div', 'third-party-dial-range', element('span', '', `${min}°`), element('span', '', `${max}°`)));
}

function stripSuffix(desc: string): string {
  return desc.replace(/预约\d*/g, '').replace(/(功能状态|状态|模式|设定)$/g, '').trim();
}

function featureIcon(a: HaierAttribute): IconName {
  const k = attrKey(a);
  if (/大量用水|剩余热水|水量/.test(k)) return 'droplet';
  if (/抑菌提醒/.test(k)) return 'warning';
  if (/抑菌/.test(k)) return 'shield';
  if (/功率/.test(k)) return 'plug';
  if (/立即加热|速热|循环/.test(k)) return 'refresh';
  if (/保温|加热/.test(k)) return 'sun';
  if (/预约|定时|时间/.test(k)) return 'clock';
  return 'device';
}

function featureLabel(a: HaierAttribute): string {
  const d = a.desc;
  if (/保温.*加热|加热.*保温/.test(d)) return '保温 / 加热';
  if (/立即加热/.test(d)) return '立即加热';
  if (/大量用水/.test(d)) return '大量用水';
  if (/抑菌提醒/.test(d)) return '抑菌提醒';
  if (/抑菌/.test(d)) return '抑菌';
  if (/剩余热水/.test(d)) return '剩余热水';
  if (/功率/.test(d)) return '功率设定';
  return stripSuffix(d) || d;
}

function featureTile(host: ControlHost, device: HaierDevice, a: HaierAttribute): HTMLElement {
  const writable = attrWritable(a) && device.online && !host.busy();
  const interactive = attrWritable(a);
  const label = featureLabel(a);
  const value = haierValueText(a);
  const on = interactive ? attrOn(a) : !/关|停止|不支持|未开启|^0$|^off$|^false$/i.test(value.trim());
  const cls = `third-party-tile${on ? ' is-on' : ''}${interactive ? '' : ' is-static'}`;
  if (!interactive) {
    return element('div', cls,
      element('span', 'third-party-tile-icon', icon(featureIcon(a))),
      element('span', 'third-party-tile-label', label),
      element('strong', 'third-party-tile-value', value));
  }
  const tile = element('button', cls,
    element('span', 'third-party-tile-icon', icon(featureIcon(a))),
    element('span', 'third-party-tile-label', label),
    element('strong', 'third-party-tile-value', value));
  tile.type = 'button';
  tile.disabled = !writable;
  tile.setAttribute('aria-label', `${label} ${value}`);
  tile.addEventListener('click', () => toggleAttribute(host, device.id, device.online, a));
  return tile;
}

function reserveTimeField(host: ControlHost, device: HaierDevice, a: HaierAttribute, unit: string): HTMLElement {
  const writable = attrWritable(a) && device.online && !host.busy();
  const n = attrNumber(a);
  const value = n !== undefined ? Math.round(n) : 0;
  const min = typeof a.min === 'number' ? a.min : 0;
  const max = typeof a.max === 'number' ? a.max : (unit === '分钟' ? 59 : 23);
  const minus = element('button', 'third-party-time-btn', '−'); minus.type = 'button'; minus.disabled = !writable;
  const plus = element('button', 'third-party-time-btn', '＋'); plus.type = 'button'; plus.disabled = !writable;
  minus.addEventListener('click', () => { void host.control(device.id, {[a.name]: value <= min ? max : value - 1}); });
  plus.addEventListener('click', () => { void host.control(device.id, {[a.name]: value >= max ? min : value + 1}); });
  const row = element('div', 'third-party-time-row');
  if (writable) row.append(minus);
  row.append(element('strong', 'third-party-time-value', String(value).padStart(2, '0')));
  if (writable) row.append(plus);
  return element('div', 'third-party-time-field',
    element('span', 'third-party-time-unit', unit),
    row);
}

const staticPill = (label: string, value: string): HTMLElement =>
  element('span', 'third-party-pill', element('span', 'third-party-pill-label', label), element('strong', 'third-party-pill-value', value));

function reservationCard(host: ControlHost, device: HaierDevice, attrs: HaierAttribute[]): HTMLElement {
  const online = device.online;
  const find = (re: RegExp) => attrs.find(a => re.test(attrKey(a)));
  const hour = find(/小时/);
  const minute = find(/分钟/);
  const enable = attrs.find(a => /启停|预约.*开关|reserve.*switch|reservation.*switch/i.test(attrKey(a)))
    ?? attrs.find(a => a.kind === 'switch' || a.kind === 'button');
  const cycle = find(/循环/);
  const resvTemps = attrs.filter(a => /温度/.test(attrKey(a)));
  const setTime = attrs.find(a => /设定时间|设置时间/.test(attrKey(a)) && !/小时|分钟/.test(attrKey(a)));
  const claimed = new Set<HaierAttribute>([hour, minute, enable, cycle, setTime, ...resvTemps].filter((x): x is HaierAttribute => !!x));
  const extras = attrs.filter(a => !claimed.has(a));

  const card = element('section', 'third-party-reserve');
  const head = element('div', 'third-party-reserve-head',
    element('span', 'third-party-reserve-title', icon('clock'), element('span', '', '预约用水')));
  if (enable) {
    const on = attrOn(enable);
    head.append(element('span', 'third-party-reserve-toggle',
      element('span', `third-party-reserve-state${on ? ' is-on' : ''}`, haierValueText(enable)),
      switchControl(host, device.id, online, enable)));
  }
  card.append(head);

  if (hour || minute) {
    const time = element('div', 'third-party-reserve-time');
    if (hour) time.append(reserveTimeField(host, device, hour, '小时'));
    if (hour && minute) time.append(element('span', 'third-party-time-colon', ':'));
    if (minute) time.append(reserveTimeField(host, device, minute, '分钟'));
    card.append(time);
  }

  const meta = element('div', 'third-party-reserve-meta');
  if (cycle) {
    const label = stripSuffix(cycle.desc) || '循环';
    const value = haierValueText(cycle);
    if (attrWritable(cycle)) {
      const chip = element('button', 'third-party-pill is-clickable', element('span', 'third-party-pill-label', label), element('strong', 'third-party-pill-value', value));
      chip.type = 'button'; chip.disabled = !online || host.busy();
      chip.addEventListener('click', () => toggleAttribute(host, device.id, online, cycle));
      meta.append(chip);
    } else meta.append(staticPill(label, value));
  }
  for (const temp of resvTemps) {
    const n = attrNumber(temp);
    meta.append(staticPill(`预约${stripSuffix(temp.desc).replace(/^预约/, '') || '温度'}`, n !== undefined ? `${Math.round(n)}°C` : haierValueText(temp)));
  }
  if (setTime) meta.append(staticPill('设定时间', haierValueText(setTime)));
  for (const extra of extras) meta.append(staticPill(extra.desc, haierValueText(extra)));
  if (meta.childElementCount) card.append(meta);
  return card;
}

function readingGrid(readings: HaierAttribute[]): HTMLElement {
  const grid = element('div', 'third-party-reading-grid');
  for (const reading of readings) {
    grid.append(element('div', 'third-party-reading-cell',
      element('span', 'third-party-reading-label', reading.desc),
      element('strong', 'third-party-reading-value', haierValueText(reading))));
  }
  return grid;
}

export function thirdPartyDevicePage(host: ThirdPartyHost, deviceId: string): HTMLElement {
  const page = element('section', 'third-party-device-page');
  const snapshot = host.snapshot();
  const device = snapshot?.devices.find(item => item.id === deviceId);
  const back = element('button', 'third-party-back', '返回第三方智能'); back.type = 'button';
  back.addEventListener('click', () => host.closeDevice());
  if (!device) {
    page.append(back, element('p', 'third-party-empty', '没有找到这台海尔设备，可能已被移除。'));
    return page;
  }
  page.append(
    element('header', 'third-party-device-head',
      back,
      element('div', 'third-party-device-title', element('h2', '', device.name), onlineBadge(device.online), element('span', 'third-party-device-model', device.productName || device.productCode))),
  );
  const failure = host.error() ?? snapshot?.error ?? undefined;
  if (failure) page.append(element('p', 'third-party-error', failure));

  const attrs = device.attributes;
  const isTemp = (a: HaierAttribute) => /温度|水温|temp/.test(attrKey(a));
  const isSchedule = (a: HaierAttribute) => /预约|定时|设定时间|schedule|timer/.test(attrKey(a));
  const isHidden = (a: HaierAttribute) => /是否支持|是否.*支持|support/i.test(attrKey(a));

  const power = haierPowerAttribute(device);
  const currentTemp = attrs.find(a => !attrWritable(a) && isTemp(a) && !isSchedule(a) && /当前|水温/.test(attrKey(a)))
    ?? attrs.find(a => !attrWritable(a) && isTemp(a) && !isSchedule(a) && /当前温度|当前水温/.test(a.desc))
    ?? attrs.find(a => (a.kind === 'sensor' || a.kind === 'other') && !a.writable && isTemp(a) && !isSchedule(a));
  const tempCandidates = attrs.filter(a => a !== currentTemp && a !== power && isTemp(a) && !isSchedule(a));
  const targetTemp = tempCandidates.find(a => attrWritable(a) && /目标温度|洗浴温度|设定温度|目标水温/.test(attrKey(a)) && attrNumber(a) !== undefined)
    ?? tempCandidates.find(a => /目标温度|洗浴温度|设定温度|目标水温/.test(attrKey(a)) && attrNumber(a) !== undefined)
    ?? tempCandidates.find(a => attrWritable(a) && attrNumber(a) !== undefined);

  const reservationAttrs = attrs.filter(a => a !== power && a !== currentTemp && a !== targetTemp && !isHidden(a) && isSchedule(a));
  const claimed = new Set<HaierAttribute>([power, currentTemp, targetTemp, ...reservationAttrs].filter((x): x is HaierAttribute => !!x));
  // 「立即加热 / 剩余热水 / 抑菌提醒」信息重复且不可靠，详情页直接不展示（也不落到下方读数网格）。
  const isRemovedFeature = (a: HaierAttribute) => /立即加热|剩余热水|抑菌提醒/.test(`${a.desc} ${a.name}`);
  const removedFeatures = attrs.filter(isRemovedFeature);
  const featureAttrs = attrs.filter(a => !claimed.has(a) && !isHidden(a) && !isRemovedFeature(a));
  const used = new Set<HaierAttribute>([...claimed, ...featureAttrs, ...removedFeatures]);

  page.append(heroCard(host, device.id, device.online, power, currentTemp));
  if (targetTemp) page.append(tempDial(host, device.id, device.online, targetTemp));
  if (reservationAttrs.length) page.append(reservationCard(host, device, reservationAttrs));
  if (featureAttrs.length) {
    const tiles = element('div', 'third-party-tiles');
    for (const attribute of featureAttrs) tiles.append(featureTile(host, device, attribute));
    page.append(element('section', 'third-party-block',
      element('h3', 'third-party-block-title', '模式与功能'),
      tiles));
  }
  const leftover = attrs.filter(a => !used.has(a) && !isHidden(a));
  if (leftover.length) page.append(readingGrid(leftover));
  if (!attrs.length) page.append(element('p', 'third-party-empty', '这台设备暂时没有可显示的属性。'));
  return page;
}

/** 美的美居设备详情页：状态读数 + 开关/模式/温度控制。 */
export function mideaDevicePage(host: MideaHost, deviceId: string): HTMLElement {
  const page = element('section', 'third-party-device-page');
  const snapshot = host.snapshot();
  const device = snapshot?.devices.find(item => item.id === deviceId);
  const back = element('button', 'third-party-back', '返回第三方智能'); back.type = 'button';
  back.addEventListener('click', () => host.closeDevice());
  if (!device) {
    page.append(back, element('p', 'third-party-empty', '没有找到这台美的设备，可能已被移除。'));
    return page;
  }
  const kindText = device.kind ? `美的 · 类型 ${device.kind}` : '美的设备';
  page.append(
    element('header', 'third-party-device-head',
      back,
      element('div', 'third-party-device-title', element('h2', '', device.name), onlineBadge(device.online), element('span', 'third-party-device-model', `${device.model || kindText}${device.host ? ` · ${device.host}` : ''}`))),
  );
  const failure = host.error() ?? snapshot?.error ?? device.error ?? undefined;
  if (failure) page.append(element('p', 'third-party-error', failure));
  if (!device.supported) {
    page.append(element('p', 'third-party-empty', '这台美的设备类型暂未适配控制，只能显示基础信息。'));
  }

  const controls = device.controls.map(mideaToAttribute);
  if (controls.length && device.supported) {
    const box = element('div', 'third-party-section');
    box.append(element('h3', '', '控制'));
    for (const attribute of controls) box.append(controlRow(host, device.id, device.online, attribute));
    page.append(box);
  }
  const readings: {label: string; value: string}[] = [...device.readings];
  if (device.sn8) readings.push({label: '序列号', value: device.sn8});
  if (readings.length) {
    const box = element('div', 'third-party-section');
    box.append(element('h3', '', '状态'));
    for (const reading of readings) {
      box.append(element('div', 'third-party-attr third-party-reading', element('span', 'third-party-attr-label', reading.label), element('span', 'third-party-attr-value', reading.value)));
    }
    page.append(box);
  } else if (!controls.length) {
    page.append(element('p', 'third-party-empty', device.online ? '这台设备暂时没有可显示的属性。' : '设备离线，暂时读不到状态。'));
  }
  return page;
}
