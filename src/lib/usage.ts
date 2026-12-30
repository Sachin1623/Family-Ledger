import { auth, getAnalyticsConsent } from './firebase';

// Counts how often the screens that could become paid features are opened (see /api/usage and Admin > Analytics > Premium features).
// Sent with the person's sign-in so the admin screen can tell "10 people used it once" from "1 person used it 10 times". Only a fixed event
// name is sent, never what was on the screen. Off wherever the rest of analytics is off (the iPhone app, and Europe until the person agrees).
export type UsageEvent = 'trends_view' | 'report_view' | 'insights_view' | 'weekly_summary_view' | 'receipt_opened';

// The screen each event belongs to. "Trends" is a group's own analysis page, "Report" is its expense list.
export function usageEventForPath(path: string): UsageEvent | null {
  if (path === '/analysis') return 'insights_view';
  if (path === '/weekly-summary') return 'weekly_summary_view';
  if (path === '/receipt-share') return 'receipt_opened';
  if (/^\/groups\/(?!new$)[^/]+\/expenses$/.test(path)) return 'report_view';
  if (/^\/groups\/(?!new$)[^/]+$/.test(path)) return 'trends_view';
  return null;
}

const lastSent = new Map<UsageEvent, number>();

export async function trackUsage(event: UsageEvent) {
  if (getAnalyticsConsent() !== 'granted') return;
  // Opening the same screen again within half a minute (a tab switch, a quick back and forth) is not another use.
  const now = Date.now();
  if (now - (lastSent.get(event) || 0) < 30_000) return;
  lastSent.set(event, now);
  try {
    const token = await auth.currentUser?.getIdToken();
    if (!token) return;
    void fetch('/api/usage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ event }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* never let counting get in the way of the app */
  }
}
