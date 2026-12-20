import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject, type TouchEvent } from 'react';
import { APPEARANCE_KEY, parseAppearance, resolveTheme, type Appearance, type Theme } from './appearance';
import { noteEdgeSwipe } from './appHistory';

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/** True on phone-width screens, where menus are bottom sheets instead of floating panels. */
export function useIsNarrow(): boolean {
  return useMediaQuery('(max-width: 640px)');
}

/** True on touch screens, where typing brings up an on-screen keyboard over the bottom of the page. */
export function useIsTouch(): boolean {
  return useMediaQuery('(hover: none)');
}

/** True when the installed app draws into the window's title bar (window-controls-overlay). */
export function useInTitlebar(): boolean {
  return useMediaQuery('(display-mode: window-controls-overlay)');
}

/** True where the thread list is a layer under the conversation, not a column beside it. The stylesheet draws the line at the same width. */
export function useIsCompact(): boolean {
  return !useMediaQuery('(min-width: 900px)');
}

/** True when the window is at least `width` CSS pixels wide. */
export function useMinWidth(width: number): boolean {
  return useMediaQuery(`(min-width: ${width}px)`);
}

/** How close to the left edge a swipe has to start to open the thread list. */
const EDGE_PX = 28;
/** How far sideways a finger travels before the swipe counts. */
const SWIPE_PX = 56;
/** How far it may wander up or down meanwhile; further than this and it is a scroll. */
const SWIPE_DRIFT_PX = 40;

/** A rightward finger inside a table already scrolled away from its left edge is panning that
 * table, not opening the thread drawer. At scrollLeft 0 the left-edge gesture still belongs to the app. */
export function isInScrolledHorizontalContainer(el: Element | null): boolean {
  const scroller = el?.closest('.md-table-wrap');
  return Boolean(scroller && scroller.scrollLeft > 0);
}

/**
 * Swipes that move the phone's thread list: in from the left edge opens it, leftwards closes it.
 * Only on the conversation and the list themselves, never on a sheet or dialog lying over them.
 */
export function useListSwipe(enabled: boolean, open: boolean, setOpen: (open: boolean) => void) {
  useEffect(() => {
    if (!enabled) return;
    let start: { x: number; y: number } | null = null;
    const onStart = (e: globalThis.TouchEvent) => {
      start = null;
      const t = e.touches[0];
      const el = e.target instanceof Element ? e.target : null;
      if (e.touches.length !== 1 || !el?.closest('.main, .sidebar') || el.closest('.settings-page, .overview-details-page, .pop-panel, .pop-scrim, .command-menu, .lightbox')) return;
      if (!open && isInScrolledHorizontalContainer(el)) return;
      if (open || t.clientX <= EDGE_PX) start = { x: t.clientX, y: t.clientY };
    };
    const onMove = (e: globalThis.TouchEvent) => {
      const t = e.touches[0];
      if (!start || !t) return;
      const dx = t.clientX - start.x;
      if (Math.abs(t.clientY - start.y) > SWIPE_DRIFT_PX) start = null;
      else if (open ? dx < -SWIPE_PX : dx > SWIPE_PX) {
        start = null;
        // On iOS the same finger also is the history's back; that must not move the list twice.
        noteEdgeSwipe();
        setOpen(!open);
      }
    };
    const onEnd = () => {
      start = null;
    };
    document.addEventListener('touchstart', onStart, { passive: true });
    document.addEventListener('touchmove', onMove, { passive: true });
    document.addEventListener('touchend', onEnd, { passive: true });
    document.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      document.removeEventListener('touchstart', onStart);
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('touchend', onEnd);
      document.removeEventListener('touchcancel', onEnd);
    };
    // setOpen is a state setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, open]);
}

/** How long a finger rests on something before it counts as a long press. */
const LONG_PRESS_MS = 450;
/** How far it may drift meanwhile; further than this and it is a scroll. */
const LONG_PRESS_SLOP = 10;

/**
 * Long press, for touch screens: there is no right click there, and iOS sends no contextmenu
 * event. Returns a function that makes the handlers for one target. The press that opened
 * something is not also a tap, so the click that would follow it is swallowed.
 */
export function useLongPress<T>(onLongPress: (target: T, x: number, y: number) => void) {
  const press = useRef({ timer: undefined as ReturnType<typeof setTimeout> | undefined, x: 0, y: 0, fired: false });
  const cancel = () => {
    clearTimeout(press.current.timer);
    press.current.timer = undefined;
  };
  useEffect(() => cancel, []);

  return (target: T) => ({
    onTouchStart: (e: TouchEvent) => {
      cancel();
      if (e.touches.length !== 1) return;
      const { clientX: x, clientY: y } = e.touches[0];
      press.current = {
        x,
        y,
        fired: false,
        timer: setTimeout(() => {
          press.current.fired = true;
          onLongPress(target, x, y);
        }, LONG_PRESS_MS),
      };
    },
    onTouchMove: (e: TouchEvent) => {
      const t = e.touches[0];
      if (t && Math.hypot(t.clientX - press.current.x, t.clientY - press.current.y) > LONG_PRESS_SLOP) cancel();
    },
    onTouchEnd: (e: TouchEvent) => {
      cancel();
      if (!press.current.fired) return;
      e.preventDefault(); // no click for the finger that is being lifted
      setTimeout(() => (press.current.fired = false), 400);
    },
    onTouchCancel: cancel,
    onClickCapture: (e: MouseEvent) => {
      if (!press.current.fired) return;
      press.current.fired = false;
      e.preventDefault();
      e.stopPropagation();
    },
  });
}

/** A set of string keys kept in localStorage, for things like which sidebar groups are collapsed. */
export function useStoredSet(key: string): [Set<string>, (value: string) => void] {
  const [set, setSet] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(key);
      return new Set(raw ? (JSON.parse(raw) as string[]) : []);
    } catch {
      return new Set();
    }
  });
  const toggle = (value: string) => {
    setSet((prev) => {
      const next = new Set(prev);
      if (next.has(value)) next.delete(value);
      else next.add(value);
      try {
        localStorage.setItem(key, JSON.stringify([...next]));
      } catch {
        // Storage unavailable: the choice lasts until the page reloads.
      }
      return next;
    });
  };
  return [set, toggle];
}

/**
 * A switch kept in localStorage, for a choice about how this device shows things. `initial` is what
 * a device that has never made the choice gets; both answers are written, so changing the default
 * later never overrides someone who already chose.
 */
export function useStoredFlag(key: string, initial = false): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => {
    try {
      const saved = localStorage.getItem(key);
      return saved === null ? initial : saved === '1';
    } catch {
      return initial;
    }
  });
  const save = (next: boolean) => {
    setOn(next);
    try {
      localStorage.setItem(key, next ? '1' : '0');
    } catch {
      // Storage unavailable: the choice lasts until the page reloads.
    }
  };
  return [on, save];
}

/**
 * The look chosen on this device, kept in localStorage and put on the page as two attributes of
 * <html>: `data-theme` (light or dark, already resolved against the system) and `data-palette`.
 * The stylesheet does the rest. Returns the resolved theme too, for what has to follow it.
 */
export function useAppearance(storageKey = APPEARANCE_KEY, forced?: Appearance): [Appearance, (next: Appearance) => void, Theme] {
  const [saved, setAppearance] = useState<Appearance>(() => {
    try {
      return parseAppearance(localStorage.getItem(storageKey));
    } catch {
      return parseAppearance(null);
    }
  });
  const appearance = forced ?? saved;
  const theme = resolveTheme(appearance.mode, useMediaQuery('(prefers-color-scheme: dark)'));

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-theme', theme);
    root.setAttribute('data-palette', appearance.palette);
  }, [theme, appearance.palette]);

  const save = (next: Appearance) => {
    setAppearance(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Storage unavailable: the choice lasts until the page reloads.
    }
  };
  return [appearance, save, theme];
}

/**
 * Measures floating Liquid Glass chat chrome (header + composer slot) on any `.glass-chat`
 * container — shared by both normal threads (`.main`) and Personal Assistant (`.chat-main`) so
 * scrolling content passes behind floating headers and composers identically from one code path.
 */
export function useChatChromeOverlap(ref: RefObject<HTMLElement | null>, trackWidth = false) {
  const lastTopRef = useRef(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const header = el.querySelector<HTMLElement>(':scope > .topbar, :scope > .chat-top, :scope > .agent-panel-head');
    const composer = el.querySelector<HTMLElement>(':scope > .composer-slot, :scope > .chat-composer, :scope > .composer');
    const box = composer?.classList.contains('composer') ? composer : composer?.querySelector<HTMLElement>(':scope > .composer');
    const outerMain = el.classList.contains('chat-main') ? el.closest<HTMLElement>('.main') : null;
    const read = () => {
      if (trackWidth) el.style.setProperty('--main-w', `${el.clientWidth}px`);
      const isChat = Boolean(composer) || Boolean(el.querySelector(':scope > .scroller > .chat-home'));
      const inTitlebar = Boolean(el.closest('.in-titlebar'));
      if (outerMain) {
        // Keep the outer .main top overlap in sync within the exact same layout frame when
        // side-by-side panels toggle .main > .topbar visibility, so .chat-flow never loses
        // padding-top for a frame and clamps scrollTop.
        const outerBar = outerMain.querySelector<HTMLElement>(':scope > .topbar');
        const outerOverlap = !inTitlebar && outerBar && outerBar.nextElementSibling?.classList.contains('scroller')
          ? outerBar.offsetHeight
          : 0;
        if (outerOverlap > 0) lastTopRef.current = outerOverlap;
        outerMain.style.setProperty('--chat-top-overlap', `${outerOverlap}px`);
      }
      if (header) {
        const next = header.nextElementSibling;
        const canOverlap = isChat && !inTitlebar && Boolean(
          next?.classList.contains('scroller')
          || next?.classList.contains('chat-flow')
          || next?.classList.contains('chat-fresh')
          || next?.classList.contains('agent-panel-body'),
        );
        const top = canOverlap ? header.offsetHeight : 0;
        if (top > 0) lastTopRef.current = top;
        el.style.setProperty('--chat-top-overlap', `${top}px`);
      } else if (el.inert) {
        // Phone full-screen preview hides .main > .topbar while covering .chat-main (which is
        // marked inert). Preserve the last active top overlap on .chat-main so .chat-flow's
        // padding-top never collapses behind the overlay and shifts scrollTop on close.
        if (lastTopRef.current > 0) el.style.setProperty('--chat-top-overlap', `${lastTopRef.current}px`);
      } else {
        // Inherit --chat-top-overlap from the outer .main when sharing its global topbar.
        el.style.removeProperty('--chat-top-overlap');
      }
      el.style.setProperty('--chat-bottom-overlap', `${composer?.offsetHeight ?? 0}px`);
      el.style.setProperty('--chat-composer-h', `${box?.offsetHeight ?? 0}px`);
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    if (header) watch.observe(header);
    if (composer) watch.observe(composer);
    if (box) watch.observe(box);
    return () => watch.disconnect();
  });
}

/**
 * Workaround for iOS 26/27 standalone PWA WebKit Bug #317153: WebKit intermittently leaves its
 * system status-bar progressive blur stuck on after cold launch, background resume, keyboard
 * dismiss, or drawer/thread switches even when `.status-bar-cap` sits fixed at `top: 0`.
 * A 1-frame no-op fixed-layer reflow kicks WebKit's compositor to re-sample `.status-bar-cap`.
 */
export function useIosStatusBarReset(trigger: string) {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent);
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches
      || (navigator as Navigator & { standalone?: boolean }).standalone === true;
    if (!isIos || !isStandalone) return;

    let raf = 0;
    let activeProbe: HTMLDivElement | null = null;
    const clearProbe = () => {
      cancelAnimationFrame(raf);
      if (activeProbe) {
        activeProbe.remove();
        activeProbe = null;
      }
    };
    const kick = () => {
      if (document.visibilityState === 'hidden') return;
      clearProbe();
      const probe = document.createElement('div');
      probe.setAttribute('aria-hidden', 'true');
      probe.style.cssText = 'position:fixed;inset:0;z-index:2147483646;background:rgba(255,255,255,0.01);pointer-events:none;';
      document.body.appendChild(probe);
      activeProbe = probe;
      void probe.offsetWidth;
      raf = requestAnimationFrame(clearProbe);
    };

    kick();
    const onShow = () => kick();
    const onVis = () => { if (document.visibilityState === 'visible') kick(); };
    let lastVvh = window.visualViewport?.height ?? window.innerHeight;
    const onViewport = () => {
      const next = window.visualViewport?.height ?? window.innerHeight;
      if (next > lastVvh + 80) kick();
      lastVvh = next;
    };
    window.addEventListener('pageshow', onShow);
    document.addEventListener('visibilitychange', onVis);
    window.visualViewport?.addEventListener('resize', onViewport);
    return () => {
      clearProbe();
      window.removeEventListener('pageshow', onShow);
      document.removeEventListener('visibilitychange', onVis);
      window.visualViewport?.removeEventListener('resize', onViewport);
    };
  }, [trigger]);
}
