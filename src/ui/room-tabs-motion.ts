/**
 * 房间标签的「伸缩标签」选中动效（参考 xiaxia-motion-library 37-nav-label）：
 * 选中胶囊从旧标签滑到新标签，移动中略微拉伸、落位后轻微回弹。
 */
export interface RoomTabSelection {
  id: string;
  left: number;
  top: number;
  width: number;
  height: number;
  scrollLeft: number;
}

export interface RoomTabRect {
  id: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

const motionGeneration = new WeakMap<HTMLElement, number>();
/** 首页重绘会换掉整条房间导航；跨重绘保留一次正在进行的选中动画，避免闪回终点。 */
let carriedMotion: { targetId: string; from: RoomTabSelection; startedAt: number } | undefined;

function navPoint(nav: HTMLElement, rect: DOMRect): Pick<RoomTabRect, 'left' | 'top' | 'width' | 'height'> {
  const navRect = nav.getBoundingClientRect();
  return {
    left: rect.left - navRect.left + nav.scrollLeft,
    top: rect.top - navRect.top,
    width: rect.width,
    height: rect.height,
  };
}

export function captureRoomTabSelection(nav: HTMLElement | null | undefined): RoomTabSelection | undefined {
  const active = nav?.querySelector<HTMLElement>('.room-tab.active');
  if (!nav || !active) return undefined;
  const rect = navPoint(nav, active.getBoundingClientRect());
  return { id: active.dataset.roomId ?? '', ...rect, scrollLeft: nav.scrollLeft };
}

function ensurePill(nav: HTMLElement): HTMLElement {
  let pill = nav.querySelector<HTMLElement>('.room-tab-pill');
  if (!pill) {
    pill = document.createElement('span');
    pill.className = 'room-tab-pill';
    pill.setAttribute('aria-hidden', 'true');
    nav.prepend(pill);
  }
  return pill;
}

export function roomTabMotionFrame(from: RoomTabRect, to: RoomTabRect, progress: number): RoomTabRect {
  const p = Math.max(0, Math.min(1, progress));
  const ease = 1 - Math.pow(1 - p, 3);
  const fromCenter = from.left + from.width / 2;
  const toCenter = to.left + to.width / 2;
  const travel = Math.abs(toCenter - fromCenter);
  const stretch = Math.min(28, 6 + travel * 0.075);
  const settle = Math.min(8, 2 + travel * 0.02);
  const direction = Math.sign(toCenter - fromCenter) || 1;
  const flow = Math.sin(Math.PI * p);
  const ring = p > 0.68 ? Math.sin(((p - 0.68) / 0.32) * Math.PI * 2) * Math.exp(-(p - 0.68) * 4) * settle : 0;
  const center = fromCenter + (toCenter - fromCenter) * ease + ring * direction;
  const width = from.width + (to.width - from.width) * ease + stretch * flow;
  return {
    id: to.id,
    left: center - width / 2,
    top: from.top + (to.top - from.top) * ease,
    width,
    height: from.height + (to.height - from.height) * ease,
  };
}

function place(pill: HTMLElement, rect: RoomTabRect): void {
  pill.style.width = `${Math.max(0, rect.width)}px`;
  pill.style.height = `${Math.max(0, rect.height)}px`;
  pill.style.transform = `translate3d(${rect.left}px,${rect.top}px,0)`;
}

export function animateRoomTabSelection(
  nav: HTMLElement,
  from: RoomTabSelection | undefined,
  targetId: string,
  options: { reducedMotion?: boolean; onDone?: () => void } = {},
): void {
  const tabs = [...nav.querySelectorAll<HTMLElement>('.room-tab')];
  const target = tabs.find((tab) => tab.dataset.roomId === targetId) ?? nav.querySelector<HTMLElement>('.room-tab.active');
  if (!target) return;
  const pill = ensurePill(nav);
  const targetRect: RoomTabRect = { id: target.dataset.roomId ?? targetId, ...navPoint(nav, target.getBoundingClientRect()) };
  const reduced = options.reducedMotion ?? (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const generation = (motionGeneration.get(nav) ?? 0) + 1;
  motionGeneration.set(nav, generation);
  const duration = 560;
  const startedNow = performance.now();
  const resuming = !from && !!carriedMotion && carriedMotion.targetId === targetRect.id && startedNow - carriedMotion.startedAt < duration;
  const initial = from ?? (resuming ? carriedMotion!.from : undefined);
  const startedAt = resuming ? carriedMotion!.startedAt : startedNow;
  if (!initial || initial.id === targetRect.id || reduced) {
    place(pill, targetRect);
    pill.classList.remove('is-animating');
    if (!carriedMotion || carriedMotion.targetId !== targetRect.id || reduced) carriedMotion = undefined;
    options.onDone?.();
    return;
  }
  if (!resuming) carriedMotion = { targetId: targetRect.id, from: initial, startedAt };
  const frameAt = (now: number) => Math.min(1, (now - startedAt) / duration);
  place(pill, roomTabMotionFrame(initial, targetRect, frameAt(startedNow)));
  pill.classList.add('is-animating');
  target.classList.add('room-tab-entering');
  const clearEntering = () => target.classList.remove('room-tab-entering');
  target.addEventListener('animationend', clearEntering, { once: true });
  const step = (now: number) => {
    if (motionGeneration.get(nav) !== generation || !nav.isConnected) return;
    const progress = Math.max(0, Math.min(1, (now - startedAt) / duration));
    if (progress < 1) {
      place(pill, roomTabMotionFrame(initial, targetRect, progress));
      requestAnimationFrame(step);
      return;
    }
    place(pill, targetRect);
    pill.classList.remove('is-animating');
    clearEntering();
    if (carriedMotion?.targetId === targetRect.id) carriedMotion = undefined;
    options.onDone?.();
  };
  requestAnimationFrame(step);
}