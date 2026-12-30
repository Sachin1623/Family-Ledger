import { useEffect, useState } from 'react';

// The few numbers the Aurora Home tiles show (budget ring, overdue, friends, streak, greeting count). Each part of Home already has its own data
// (the first group card, the Today tile, Your people, the streak panel), so it reports its numbers here after it renders and the tiles read them:
// nothing is loaded a second time. Reporting is deferred a tick so it never updates another component in the middle of a render.
export type HomeStats = {
  today?: { loading: boolean; waiting: number; overdue: number; todo: number; lists: number };
  friends?: { count: number; online: number; sent: number; requests: number };
  streak?: { days: number; state: string; freezes: number; flame: string };
  // every group card on Home reports its own month here, so the ring can add up whichever groups the person picked
  ringGroups?: Record<string, RingGroup>;
};

export type RingGroup = { id: string; name: string; order: number; currency: string; isEvent: boolean; monthKey: string; spent: number; budget: number; income: number; incomeEnabled: boolean;
  cats: Record<string, number>;       // spend by category (expenses only), same period as `spent`
  catBudget: Record<string, number>;  // each category's share of the budget, as an amount (from "Split by Category")
};

export function reportRingGroup(g: RingGroup) {
  const cur = stats.ringGroups || {};
  if (JSON.stringify(cur[g.id]) === JSON.stringify(g)) return;
  stats = { ...stats, ringGroups: { ...cur, [g.id]: g } };
  queueMicrotask(() => window.dispatchEvent(new Event('fl-home-stats')));
}

// which groups the ring adds up: remembered per person on this device; empty means "the first group", as before
const selKey = (uid?: string) => `fl_ring_groups_${uid || ''}`;
export function getRingSelection(uid?: string): string[] {
  try { const v = JSON.parse(localStorage.getItem(selKey(uid)) || '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch { return []; }
}
export function setRingSelection(uid: string | undefined, ids: string[]) {
  try { localStorage.setItem(selKey(uid), JSON.stringify(ids)); } catch { /* not remembered this time */ }
  window.dispatchEvent(new Event('fl-ring-sel'));
}
export function useRingSelection(uid?: string): string[] {
  const [s, set] = useState<string[]>(() => getRingSelection(uid));
  useEffect(() => {
    const on = () => set(getRingSelection(uid));
    window.addEventListener('fl-ring-sel', on);
    on();
    return () => window.removeEventListener('fl-ring-sel', on);
  }, [uid]);
  return s;
}

let stats: HomeStats = {};

export function reportHomeStats(patch: HomeStats) {
  const next: HomeStats = { ...stats };
  let changed = false;
  (Object.keys(patch) as (keyof HomeStats)[]).forEach((k) => {
    if (JSON.stringify(patch[k]) !== JSON.stringify(stats[k])) { (next as any)[k] = patch[k]; changed = true; }
  });
  if (!changed) return;
  stats = next;
  queueMicrotask(() => window.dispatchEvent(new Event('fl-home-stats')));
}

// a different person signed in on this phone: forget the last person's numbers
export function resetHomeStats() {
  stats = {};
  queueMicrotask(() => window.dispatchEvent(new Event('fl-home-stats')));
}

export function useHomeStats(): HomeStats {
  const [s, set] = useState<HomeStats>(stats);
  useEffect(() => {
    const on = () => set(stats);
    window.addEventListener('fl-home-stats', on);
    on();
    return () => window.removeEventListener('fl-home-stats', on);
  }, []);
  return s;
}
