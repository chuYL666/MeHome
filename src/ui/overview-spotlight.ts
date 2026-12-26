/**
 * 数据看板 5 个概览卡片的「聚光追踪」动效。
 *
 * 参考 xiaxia-motion-library 37-nav-spotlight：
 * - 一束蓝紫色光斑横向滑到当前卡片，移动时拖出带速度感的光锥；
 * - 顶部一条亮色指示条跟着光斑走，移动中拉长、按下时缩短回弹；
 * - 被点中的卡片轻轻弹起，设备清单关掉后收起选中态。
 *
 * 只负责视觉层（pointer-events:none），点击仍然由卡片原来的事件处理。
 */

export interface OverviewSpotlight {
  /** 看板重画后重新量一遍卡片位置。 */
  sync: () => void;
  /** 卸载监听与动画。 */
  destroy: () => void;
}

/** 看板每次刷新都会重建整块 DOM，记住最后停留的卡片，避免光斑自己跳回第一张。 */
let rememberedKey = '';

export function attachOverviewSpotlight(row: HTMLElement, selector: string): OverviewSpotlight {
  if (typeof window === 'undefined') return { sync: () => {}, destroy: () => {} };
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  const layer = document.createElement('div');
  layer.className = 'dashboard-overview-spotlight';
  layer.setAttribute('aria-hidden', 'true');
  layer.innerHTML = '<span class="dashboard-overview-beam"></span><span class="dashboard-overview-pool"></span><span class="dashboard-overview-bar"></span>';
  row.append(layer);

  let targets: HTMLButtonElement[] = [];
  let rects: Array<{ x: number; w: number }> = [];
  let index = 0;
  let currentX = 0;
  let currentW = 0;
  let targetX = 0;
  let targetW = 0;
  let flow = 0;
  let hit = 0;
  let ready = false;
  let raf = 0;
  let lastTime = 0;
  let destroyed = false;
  let resizeObserver: ResizeObserver | undefined;

  const buttons = (): HTMLButtonElement[] => [...row.querySelectorAll<HTMLButtonElement>(selector)];
  const keyOf = (node: HTMLButtonElement | undefined): string =>
    node?.dataset.focusKey ?? node?.querySelector('.dashboard-chip-label')?.textContent ?? '';
  const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

  const apply = (): void => {
    row.style.setProperty('--spot-x', `${currentX.toFixed(2)}px`);
    row.style.setProperty('--spot-w', `${Math.max(1, currentW).toFixed(2)}px`);
    row.style.setProperty('--spot-flow', flow.toFixed(3));
    row.style.setProperty('--spot-hit', hit.toFixed(3));
    // 指示条和光锥都按当前卡片的实际宽度成比例缩放，中心始终对准卡片中心。
    const bar = Math.max(8, currentW * (0.78 + 0.22 * flow - 0.1 * hit));
    row.style.setProperty('--spot-bar', `${bar.toFixed(2)}px`);
    row.style.setProperty('--spot-end', `${(currentX - 22 * flow).toFixed(2)}px`);
  };

  const measure = (): void => {
    if (destroyed) return;
    targets = buttons();
    if (!row.isConnected) return;
    const base = row.getBoundingClientRect();
    rects = targets.map((node) => {
      const rect = node.getBoundingClientRect();
      return { x: rect.left - base.left + rect.width / 2, w: rect.width };
    });
    if (!rects.length) {
      layer.style.display = 'none';
      ready = false;
      return;
    }
    layer.style.display = '';
    if (!ready) {
      index = clamp(index, 0, rects.length - 1);
      targetX = rects[index].x;
      targetW = rects[index].w;
      currentX = targetX;
      currentW = targetW;
      ready = true;
      apply();
    }
  };

  const setIndex = (next: number, instant = false): void => {
    if (!rects.length) return;
    index = clamp(next, 0, rects.length - 1);
    rememberedKey = keyOf(targets[index]);
    targetX = rects[index].x;
    targetW = rects[index].w;
    if (instant || !ready) {
      currentX = targetX;
      currentW = targetW;
      ready = true;
      apply();
    } else wake();
  };

  const frame = (time: number): void => {
    raf = 0;
    if (destroyed || !row.isConnected) return;
    const dt = lastTime ? Math.min(0.05, Math.max(0.001, (time - lastTime) / 1000)) : 1 / 60;
    lastTime = time;
    const prevX = currentX;
    const ease = 1 - Math.exp(-dt * 16);
    currentX += (targetX - currentX) * ease;
    currentW += (targetW - currentW) * ease;
    const speed = Math.abs(currentX - prevX) / dt;
    const wantFlow = reduceMotion ? 0 : clamp(speed / 1500, 0, 1);
    flow += (wantFlow - flow) * (1 - Math.exp(-dt * 20));
    hit *= Math.exp(-dt * 11);
    const remain = Math.abs(targetX - currentX) + Math.abs(targetW - currentW);
    if (remain < 0.35) {
      currentX = targetX;
      currentW = targetW;
    }
    apply();
    if (remain >= 0.35 || flow > 0.004 || hit > 0.004) {
      raf = requestAnimationFrame(frame);
    } else {
      flow = 0;
      hit = 0;
      lastTime = 0;
      apply();
    }
  };

  const wake = (): void => {
    if (destroyed || reduceMotion) {
      if (reduceMotion) {
        currentX = targetX;
        currentW = targetW;
        flow = 0;
        hit = 0;
        apply();
      }
      return;
    }
    if (!raf) {
      lastTime = 0;
      raf = requestAnimationFrame(frame);
    }
  };

  const indexFromEvent = (event: Event): number => {
    const node = (event.target as Element | null)?.closest?.(selector);
    return node ? targets.indexOf(node as HTMLButtonElement) : -1;
  };

  const onPointerMove = (event: Event): void => {
    const next = indexFromEvent(event);
    if (next >= 0 && next !== index) setIndex(next);
  };
  const onFocusIn = (event: Event): void => {
    const next = indexFromEvent(event);
    if (next >= 0 && next !== index) setIndex(next);
  };
  const onClick = (event: Event): void => {
    const next = indexFromEvent(event);
    if (next < 0) return;
    // 先让光斑落位再触发点击弹跳；按下瞬间指示条收紧、松手回弹。
    setIndex(next);
    hit = 1;
    for (const node of targets) node.classList.remove('is-selected');
    const button = targets[next];
    button.classList.add('is-selected');
    button.classList.remove('is-picked');
    void button.offsetWidth;
    button.classList.add('is-picked');
    wake();
  };
  const onAnimationEnd = (event: AnimationEvent): void => {
    if (event.animationName === 'dashboard-chip-spotlight-pop') {
      (event.target as Element | null)?.classList.remove('is-picked');
    }
  };
  const onSheetClosed = (): void => {
    if (!row.isConnected) {
      document.removeEventListener('dashboard:sheet-closed', onSheetClosed);
      return;
    }
    targets.forEach((node) => node.classList.remove('is-selected'));
    hit = 0;
    wake();
  };

  row.addEventListener('pointermove', onPointerMove);
  row.addEventListener('pointerenter', onPointerMove);
  row.addEventListener('focusin', onFocusIn);
  row.addEventListener('click', onClick);
  row.addEventListener('animationend', onAnimationEnd);
  document.addEventListener('dashboard:sheet-closed', onSheetClosed);

  let bootRaf = 0;
  const initialIndex = (): number => {
    const active = row.querySelector<HTMLButtonElement>(`${selector}.is-selected`);
    const wanted = active ?? targets.find((node) => keyOf(node) === rememberedKey) ?? targets[0];
    const next = wanted ? targets.indexOf(wanted) : -1;
    return next >= 0 ? next : 0;
  };
  const boot = (): void => {
    bootRaf = 0;
    if (destroyed) return;
    if (!row.isConnected) {
      bootRaf = requestAnimationFrame(boot);
      return;
    }
    targets = buttons();
    const wanted = initialIndex();
    measure();
    if (rects.length) setIndex(wanted, true);
  };

  const sync = (): void => {
    const active = row.querySelector<HTMLButtonElement>(`${selector}.is-selected`);
    targets = buttons();
    const keepKey = active ? keyOf(active) : rememberedKey || keyOf(targets[index]);
    measure();
    if (!rects.length) {
      layer.style.display = 'none';
      return;
    }
    layer.style.display = '';
    const wanted = (keepKey && targets.find((node) => keyOf(node) === keepKey)) ||
      targets[clamp(index, 0, targets.length - 1)] || targets[0];
    const next = targets.indexOf(wanted);
    setIndex(next >= 0 ? next : 0, true);
  };

  boot();
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      if (destroyed || !row.isConnected) return;
      targets = buttons();
      const keepKey = rememberedKey || keyOf(targets[index]);
      measure();
      if (!rects.length) return;
      const wanted = (keepKey && targets.find((node) => keyOf(node) === keepKey)) ||
        targets[clamp(index, 0, targets.length - 1)] || targets[0];
      const next = targets.indexOf(wanted);
      if (next >= 0 && ready) setIndex(next, true);
    });
    resizeObserver.observe(row);
  }

  return {
    sync,
    destroy: () => {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      if (bootRaf) cancelAnimationFrame(bootRaf);
      raf = 0;
      resizeObserver?.disconnect();
      row.removeEventListener('pointermove', onPointerMove);
      row.removeEventListener('pointerenter', onPointerMove);
      row.removeEventListener('focusin', onFocusIn);
      row.removeEventListener('click', onClick);
      row.removeEventListener('animationend', onAnimationEnd);
      document.removeEventListener('dashboard:sheet-closed', onSheetClosed);
      layer.remove();
    },
  };
}