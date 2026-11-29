'use client';
import { useEffect, useRef, useState } from 'react';

/**
 * Samsung TV (Tizen) remote support for the /tv pages. The Fire TV app does this
 * natively; a Tizen web app can't, so the page translates the keys itself:
 *  - Back (keyCode 10009) is sent as Escape, which is what the TV screens listen for.
 *    If nothing handles it, the browser goes back. On the home screens a quick
 *    second press exits the app.
 *  - Play/Pause toggle the video; Fast-forward / Rewind seek like Right / Left.
 * Media keys only arrive if the app registered them (the Tizen launcher page does).
 */

const KEY_BACK = 10009;
const KEY_PLAY_PAUSE = 10252;
const KEY_PLAY = 415;
const KEY_PAUSE = 19;
const KEY_FAST_FORWARD = 417;
const KEY_REWIND = 412;

const MEDIA_KEYS = ['MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaFastForward', 'MediaRewind'];
const HOME_PATHS = ['/tv', '/tv/browse', '/tv/login'];
const EXIT_WINDOW_MS = 2000;

type TizenApi = {
  tvinputdevice?: { registerKey(name: string): void };
  application?: { getCurrentApplication(): { exit(): void } };
};

function tizenApi(): TizenApi | undefined {
  return (window as unknown as { tizen?: TizenApi }).tizen;
}

function isHomeScreen(): boolean {
  const path = window.location.pathname.replace(/\/+$/, '');
  return HOME_PATHS.includes(path);
}

/**
 * Cloudflare Web Analytics (injected at the edge) wraps history.pushState and sends a
 * JSON Blob with navigator.sendBeacon on every client-side navigation. Chromium 69 (2020
 * Samsung TVs) throws on that (crbug.com/490015), the throw escapes through Next's router
 * and the app shows "Application error". A beacon that can't be sent should just fail.
 */
function guardSendBeacon() {
  const original = navigator.sendBeacon?.bind(navigator);
  if (!original) return;
  navigator.sendBeacon = (url, data) => {
    try { return original(url, data); } catch { return false; }
  };
}

/** Sends a key press to the page and reports whether a handler took it. */
function pressKey(key: string, repeat = false): boolean {
  const target = document.activeElement ?? document.body;
  const down = new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true, repeat });
  target.dispatchEvent(down);
  target.dispatchEvent(new KeyboardEvent('keyup', { key, code: key, bubbles: true }));
  return down.defaultPrevented;
}

export function TizenRemote() {
  const [toast, setToast] = useState<string | null>(null);
  const lastBackOnHome = useRef(0);

  useEffect(() => {
    if (!/Tizen/i.test(navigator.userAgent)) return;
    guardSendBeacon();

    // Remote pages may not get the Tizen API; the launcher page registered the keys already.
    const api = tizenApi();
    for (const name of MEDIA_KEYS) {
      try { api?.tvinputdevice?.registerKey(name); } catch { /* key not on this model */ }
    }

    let toastTimer: ReturnType<typeof setTimeout> | undefined;
    const showToast = (text: string) => {
      setToast(text);
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => setToast(null), EXIT_WINDOW_MS);
    };

    const handleBack = () => {
      const handled = pressKey('Escape');
      if (isHomeScreen()) {
        // The browse grid always handles Escape (it moves to the menu bar),
        // so exiting from there takes a quick second press.
        const exit = tizenApi()?.application;
        if (!exit) return;
        const now = Date.now();
        if (now - lastBackOnHome.current < EXIT_WINDOW_MS) {
          exit.getCurrentApplication().exit();
        } else {
          lastBackOnHome.current = now;
          showToast('Press Back again to exit');
        }
        return;
      }
      if (!handled) window.history.back();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.isTrusted) return;
      const video = document.querySelector('video');
      switch (e.keyCode) {
        case KEY_BACK:
          if (!e.repeat) handleBack();
          break;
        case KEY_PLAY_PAUSE:
          if (video && !e.repeat) void (video.paused ? video.play() : video.pause());
          break;
        case KEY_PLAY:
          if (video && !e.repeat) void video.play();
          break;
        case KEY_PAUSE:
          if (video && !e.repeat) video.pause();
          break;
        case KEY_FAST_FORWARD:
          pressKey('ArrowRight', e.repeat);
          break;
        case KEY_REWIND:
          pressKey('ArrowLeft', e.repeat);
          break;
        default:
          return;
      }
      // Keep the raw Tizen key away from the page's own handlers.
      e.preventDefault();
      e.stopImmediatePropagation();
    };

    // Capture on window runs before the TV screens' document listeners.
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      clearTimeout(toastTimer);
    };
  }, []);

  if (!toast) return null;
  return (
    <div className="fixed bottom-16 left-1/2 -translate-x-1/2 z-50 px-8 py-4 rounded-full bg-gray-800/90 text-white text-2xl">
      {toast}
    </div>
  );
}
