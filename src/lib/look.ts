import { useEffect, useState } from 'react';

// The app's look: "classic" (white cards, as before) or "aurora" (dark glass Home, floating bottom bar, gradient Add button).
// Stored on the phone and stamped on <html data-fl-look="..."> before the first paint, so there is no flash. Open the app with
// ?look=classic or ?look=aurora once to switch from the address bar (handy for comparing on a phone).
export type Look = 'classic' | 'aurora';
const KEY = 'fl_look';
export const DEFAULT_LOOK: Look = 'aurora';

export function getLook(): Look {
  try {
    const v = localStorage.getItem(KEY);
    if (v === 'classic' || v === 'aurora') return v;
  } catch { /* storage unavailable: use the default */ }
  return DEFAULT_LOOK;
}

export function applyLook(look: Look = getLook()) {
  document.documentElement.setAttribute('data-fl-look', look);
}

export function setLook(look: Look) {
  try { localStorage.setItem(KEY, look); } catch { /* still applies for this visit */ }
  applyLook(look);
  window.dispatchEvent(new Event('fl-look'));
}

// Called once at start-up: honours ?look=... in the address, then applies whatever is stored.
export function initLook() {
  try {
    const q = new URLSearchParams(window.location.search).get('look');
    if (q === 'classic' || q === 'aurora') localStorage.setItem(KEY, q);
  } catch { /* ignore */ }
  applyLook();
}

export function useLook(): Look {
  const [look, set] = useState<Look>(getLook);
  useEffect(() => {
    const on = () => set(getLook());
    window.addEventListener('fl-look', on);
    return () => window.removeEventListener('fl-look', on);
  }, []);
  return look;
}
