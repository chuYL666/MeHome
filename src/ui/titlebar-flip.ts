/**
 * 顶栏图标「翻面选中」动效。
 *
 * 参考 xiaxia-motion-library 37-nav-flip：
 * - 点击顶栏功能图标时，旧图标绕水平轴翻下去；
 * - 新图标从另一面翻上来，带一点过冲回弹；
 * - 被选中的图标落在一块暖金奶油色小瓷砖上，换选时旧瓷砖翻走、新瓷砖翻入。
 *
 * 只做表现层，不拦截按钮原本的点击操作。
 */
import './titlebar-flip.css';

const ACTION_SELECTOR =
  '.desktop-window-actions .desktop-title-action, .desktop-window-actions .desktop-music-action';

let installed = false;

function directIcon(button: HTMLElement): SVGSVGElement | null {
  for (const child of button.children) {
    if (child instanceof SVGSVGElement) return child;
  }
  return button.querySelector<SVGSVGElement>('svg');
}

function iconMarkup(button: HTMLElement): string {
  return directIcon(button)?.outerHTML ?? '';
}

function actionFromEvent(event: Event): HTMLButtonElement | null {
  const target = event.target instanceof Element ? event.target : null;
  const button = target?.closest<HTMLButtonElement>(ACTION_SELECTOR);
  return button ?? null;
}

interface FlipOptions {
  oldSelected: boolean;
  newSelected: boolean;
  oldColor: string;
  baseColor: string;
  halo: number;
  reduceMotion: boolean;
}

function runFlip(button: HTMLButtonElement, oldIcon: string, newIcon: string, options: FlipOptions): void {
  if (options.reduceMotion || typeof button.animate !== 'function') return;
  const previous = button.querySelectorAll(':scope > .titlebar-flip-stack, :scope > .titlebar-flip-halo');
  previous.forEach((node) => node.remove());
  button.classList.remove('is-flipping');
  // 重启动画前强制回流，连续快点图标时每次都能完整翻面。
  void button.offsetWidth;

  const halo = document.createElement('span');
  halo.className = 'titlebar-flip-halo';
  halo.setAttribute('aria-hidden', 'true');

  const stack = document.createElement('span');
  stack.className = 'titlebar-flip-stack';
  stack.setAttribute('aria-hidden', 'true');
  const front = document.createElement('span');
  front.className = 'titlebar-flip-face is-front';
  front.innerHTML = oldIcon;
  const back = document.createElement('span');
  back.className = 'titlebar-flip-face is-back';
  back.innerHTML = newIcon;
  const selectedInk = 'var(--titlebar-tile-ink, #332c1f)';
  front.style.color = options.oldSelected ? selectedInk : options.oldColor;
  back.style.color = options.newSelected ? selectedInk : options.baseColor;
  stack.append(front, back);
  button.append(halo, stack);
  button.classList.add('is-flipping');

  const duration = 480;
  const frontAnim = front.animate(
    [
      { transform: 'perspective(240px) rotateX(0deg) translateY(0) scale(1)', opacity: 1, offset: 0 },
      { transform: 'perspective(240px) rotateX(76deg) translateY(-1px) scale(1.025)', opacity: 1, offset: 0.4 },
      { transform: 'perspective(240px) rotateX(90deg) translateY(-2px) scale(1.05)', opacity: 0, offset: 0.5 },
      { transform: 'perspective(240px) rotateX(90deg) translateY(-2px) scale(1.05)', opacity: 0, offset: 1 },
    ],
    { duration, easing: 'cubic-bezier(.4,0,.72,1)', fill: 'both' },
  );
  const backAnim = back.animate(
    [
      { transform: 'perspective(240px) rotateX(-90deg) translateY(-2px) scale(1.05)', opacity: 0, offset: 0 },
      { transform: 'perspective(240px) rotateX(-90deg) translateY(-2px) scale(1.05)', opacity: 0, offset: 0.5 },
      { transform: 'perspective(240px) rotateX(9deg) translateY(0) scale(1.035)', opacity: 1, offset: 0.69 },
      { transform: 'perspective(240px) rotateX(-3deg) translateY(0) scale(.997)', opacity: 1, offset: 0.85 },
      { transform: 'perspective(240px) rotateX(0deg) translateY(0) scale(1)', opacity: 1, offset: 1 },
    ],
    { duration, easing: 'cubic-bezier(.26,.76,.32,1)', fill: 'both' },
  );
  halo.animate(
    [
      { opacity: 0, transform: 'scale(.55)' },
      { opacity: options.halo, transform: 'scale(1.16)', offset: 0.4 },
      { opacity: options.halo * 0.62, transform: 'scale(1.06)', offset: 0.68 },
      { opacity: 0, transform: 'scale(1.2)' },
    ],
    { duration: duration + 140, easing: 'ease-out', fill: 'both' },
  );

  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    frontAnim.cancel?.();
    backAnim.cancel?.();
    stack.remove();
    halo.remove();
    button.classList.remove('is-flipping');
  };
  backAnim.finished.catch(() => {}).finally(cleanup);
  window.setTimeout(cleanup, duration + 260);
}

export function installTitlebarFlip(): void {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  let active: HTMLButtonElement | undefined;
  let pending: { button: HTMLButtonElement; oldIcon: string; oldColor: string; oldSelected: boolean; baseColor: string } | undefined;

  const unselectedColor = (): string => {
    const sample =
      document.querySelector<HTMLElement>('.desktop-window-actions .desktop-title-action:not(.is-selected)') ??
      document.querySelector<HTMLElement>('.desktop-window-actions .desktop-music-action:not(.is-selected)');
    return sample ? getComputedStyle(sample).color : 'var(--text-primary, #edf0f2)';
  };

  const onCapture = (event: Event): void => {
    const button = actionFromEvent(event);
    if (!button) return;
    pending = {
      button,
      oldIcon: iconMarkup(button),
      oldColor: getComputedStyle(button).color,
      oldSelected: button.classList.contains('is-selected'),
      baseColor: unselectedColor(),
    };
  };

  const onBubble = (event: Event): void => {
    const button = actionFromEvent(event);
    const captured = pending;
    pending = undefined;
    if (!button || !captured || captured.button !== button || !button.isConnected) return;
    const oldIcon = captured.oldIcon;
    const newIcon = iconMarkup(button) || oldIcon;
    if (!newIcon) return;

    // 面板类按钮点第二次收起来时取消选中；其余图标保持「最近一次选择」。
    const collapsed = button.getAttribute('aria-expanded') === 'false' && button.classList.contains('is-selected') && captured.oldSelected;
    const shouldSelect = !collapsed;
    const previous = active && active !== button ? active : undefined;
    const baseColor = captured.baseColor;

    if (previous && previous.isConnected) {
      const prevIcon = iconMarkup(previous) || oldIcon;
      const prevOldSelected = previous.classList.contains('is-selected');
      previous.classList.remove('is-selected');
      runFlip(previous, prevIcon, prevIcon, {
        oldSelected: prevOldSelected,
        newSelected: false,
        oldColor: getComputedStyle(previous).color,
        baseColor,
        halo: 0.34,
        reduceMotion,
      });
    }

    for (const node of document.querySelectorAll<HTMLButtonElement>(ACTION_SELECTOR)) {
      if (node !== button) node.classList.remove('is-selected');
    }
    if (shouldSelect) {
      button.classList.add('is-selected');
      active = button;
    } else {
      button.classList.remove('is-selected');
      if (active === button) active = undefined;
    }

    runFlip(button, oldIcon, newIcon, {
      oldSelected: captured.oldSelected,
      newSelected: shouldSelect,
      oldColor: captured.oldColor,
      baseColor,
      halo: shouldSelect ? 0.88 : 0.3,
      reduceMotion,
    });
  };

  document.addEventListener('click', onCapture, true);
  document.addEventListener('click', onBubble);
}