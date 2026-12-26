/** 海尔智家 · 电热水器/燃气热水器的识别与状态解析（安卓移动端）。 */

export interface HaierHeaterOption {
  value: unknown;
  label: string;
}

export interface HaierHeaterAttribute {
  name: string;
  desc: string;
  value: unknown;
  readable?: boolean;
  writable?: boolean;
  kind?: string;
  options?: HaierHeaterOption[];
}

export interface HaierHeaterDevice {
  id: string;
  name?: string;
  productName?: string;
  productCode?: string;
  deviceType?: string;
  online?: boolean;
  attributes?: HaierHeaterAttribute[];
}

export interface HaierHeaterSnapshot {
  devices?: HaierHeaterDevice[];
}

export function haierSwitchOn(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const text = String(value ?? '').trim().toLowerCase();
  return ['true', '1', 'on', '开', '开 机', '开机'].includes(text);
}

export function haierAttrKey(attribute: HaierHeaterAttribute | undefined | null): string {
  return `${attribute?.name || ''} ${attribute?.desc || ''}`.toLowerCase();
}

/**
 * 电源/开关属性：物模型里名字多为 onOffStatus / power / on，描述为「电源/开关」。
 * 不把 kind 限定死 switch，避免个别型号把开关枚举判成 select/other 后开关整个失联。
 */
export function haierPowerAttribute(device: HaierHeaterDevice): HaierHeaterAttribute | undefined {
  const attrs = Array.isArray(device?.attributes) ? device.attributes : [];
  const matches = (attribute: HaierHeaterAttribute) =>
    /电源|开关|power|onoffstatus|(^|\s)on(\s|$)/.test(haierAttrKey(attribute));
  return attrs.find(attribute => attribute?.kind === 'switch' && matches(attribute))
    || attrs.find(matches)
    || attrs.find(attribute => attribute?.kind === 'switch');
}

/** 从属性值里提取温度数值：兼容「42」「42.0」「42℃」「出水 42.5℃」等带单位/文字的写法。 */
export function haierTempNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (value == null) return NaN;
  const match = String(value).match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : NaN;
}

/** 找出当前水温/出水温度属性（目标/设定/洗浴温度、预约/定时不算当前温度）。 */
export function haierCurrentTemperature(attributes: HaierHeaterAttribute[] | undefined | null): HaierHeaterAttribute | undefined {
  const attrs = Array.isArray(attributes) ? attributes : [];
  const isTemp = (attribute: HaierHeaterAttribute) => /温度|水温|temp/.test(haierAttrKey(attribute));
  // 目标/设定/洗浴温度、预约/定时是可设或定时项，不是当前水温，不能当成当前温度展示。
  const isTarget = (attribute: HaierHeaterAttribute) =>
    /目标温度|设定温度|洗浴温度|targettemp|scourtargettemp|targettemperature|预约|定时|设定时间|schedule|timer/.test(haierAttrKey(attribute));
  const isSchedule = (attribute: HaierHeaterAttribute) => /预约|定时|设定时间|schedule|timer/.test(haierAttrKey(attribute));
  const readable = (attribute: HaierHeaterAttribute) => !attribute?.writable;
  // 优先「当前/出水/进水/实际」水温这类当前读数；再兜底任意只读温度属性。
  return attrs.find(attribute => readable(attribute) && isTemp(attribute) && !isTarget(attribute) && /当前|出水|进水|实际|水温/.test(haierAttrKey(attribute)))
    || attrs.find(attribute => readable(attribute) && isTemp(attribute) && !isTarget(attribute) && !isSchedule(attribute) && /当前温度|当前水温/.test(String(attribute?.desc || '')))
    || attrs.find(attribute => (attribute?.kind === 'sensor' || attribute?.kind === 'other' || attribute?.kind === 'number') && readable(attribute) && isTemp(attribute) && !isTarget(attribute));
}

/** 从账号设备清单里挑出热水器：先按名字匹配，再按有没有当前温度读数兜底。 */
export function haierHeaters(snapshot: HaierHeaterSnapshot | undefined | null): HaierHeaterDevice[] {
  const all = Array.isArray(snapshot?.devices) ? snapshot.devices : [];
  const isHeaterName = (device: HaierHeaterDevice) =>
    /热水器|电热|water.?heater/i.test(`${device?.name || ''} ${device?.productName || ''} ${device?.productCode || ''} ${device?.deviceType || ''}`);
  const named = all.filter(isHeaterName);
  if (named.length) return named;
  const withTemp = all.filter(device => !!haierCurrentTemperature(device?.attributes));
  return withTemp.length ? withTemp : all;
}

export interface HeaterCardHandlers {
  /** 海尔网关是否已连接；未连接时开关不可点。 */
  connected: boolean;
  /** 正在下发控制指令期间，禁用开关。 */
  busy: boolean;
  /** 点按开关：传设备 id、电源属性名、下一次的开机状态。 */
  onToggle: (deviceId: string, powerName: string, nextOn: boolean) => void;
}

/** 渲染一张热水器卡片：设备名/在线徽章、当前水温大字、开关机开关。 */
export function renderHeaterCard(device: HaierHeaterDevice, handlers: HeaterCardHandlers): HTMLElement {
  const attrs = Array.isArray(device?.attributes) ? device.attributes : [];
  const power = haierPowerAttribute(device);
  const current = haierCurrentTemperature(attrs);
  const online = !!device?.online;
  const on = power ? haierSwitchOn(power.value) : false;
  const raw = current ? haierTempNumber(current.value) : NaN;
  const hasTemp = !!current && Number.isFinite(raw);

  const card = document.createElement('article');
  card.className = `heater-card heater-device${online ? '' : ' is-offline'}${on ? ' is-on' : ''}`;

  const head = document.createElement('div');
  head.className = 'heater-device-head';
  const titles = document.createElement('div');
  titles.className = 'heater-device-titles';
  const name = document.createElement('h2');
  name.textContent = device?.name || '海尔热水器';
  const model = document.createElement('p');
  model.className = 'supporting';
  model.textContent = device?.productName || device?.productCode || '海尔智家';
  titles.append(name, model);
  const badge = document.createElement('span');
  badge.className = `heater-badge${online ? ' is-online' : ''}`;
  badge.textContent = online ? '在线' : '离线';
  head.append(titles, badge);

  const temp = document.createElement('div');
  temp.className = 'heater-temp';
  const value = document.createElement('strong');
  value.textContent = hasTemp ? String(Math.round(raw)) : '--';
  const unit = document.createElement('span');
  unit.className = 'heater-temp-unit';
  unit.textContent = '℃';
  temp.append(value, unit);
  const tempLabel = document.createElement('p');
  tempLabel.className = 'heater-temp-label';
  tempLabel.textContent = hasTemp ? (current!.desc || '当前温度') : '暂无温度';

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = `heater-power${on ? ' is-on' : ''}`;
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-checked', String(on));
  let hint = '点按开关机';
  if (!online) hint = '设备离线';
  else if (!power) hint = '不支持开关机';
  else if (!handlers.connected) hint = '海尔网关未连接';
  else if (handlers.busy) hint = '正在下发…';
  toggle.disabled = !online || !power || !handlers.connected || handlers.busy;
  const dot = document.createElement('span');
  dot.className = 'heater-power-dot';
  dot.setAttribute('aria-hidden', 'true');
  const text = document.createElement('span');
  text.className = 'heater-power-text';
  const state = document.createElement('strong');
  state.textContent = on ? '已开机' : '已关机';
  const small = document.createElement('small');
  small.textContent = hint;
  text.append(state, small);
  toggle.append(dot, text);
  if (power) {
    toggle.addEventListener('click', () => handlers.onToggle(device.id, power.name, !on));
  }

  card.append(head, temp, tempLabel, toggle);
  return card;
}
