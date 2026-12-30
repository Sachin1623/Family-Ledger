import React, { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { clsx } from 'clsx';
import { useAuth } from '../context/AuthContext';
import { useLook } from '../lib/look';
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES, formatAmountCompact, getCurrencySymbol, type NumberSystem } from '../lib/constants';
import { BucketEntry, isCard, kindInfo, useBucketEntries, useBuckets } from '../lib/expenseBuckets';

// The log of what was paid from each expense bucket, one month at a time, filtered by bucket.
// Rows come from the person's own private log (bucketEntries), so nothing is read from the groups.

const monthNow = () => new Date().toISOString().slice(0, 7);
const shiftMonth = (m: string, by: number) => { const [y, mm] = m.split('-').map(Number); const d = new Date(y, mm - 1 + by, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const monthTitle = (m: string) => { const [y, mm] = m.split('-').map(Number); return new Date(y, mm - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }); };
const dayTitle = (d: string) => { const t = new Date(`${d}T00:00:00`); return Number.isNaN(t.getTime()) ? d : t.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }); };

export default function ExpenseBucketLog() {
  const { user, profile } = useAuth();
  const look = useLook();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const aurora = look === 'aurora';
  const ns = profile?.numberSystem as NumberSystem | undefined;
  const [month, setMonth] = useState(monthNow());
  const bucketId = params.get('b') || '';
  const { buckets } = useBuckets(user?.uid);
  const { entries, loading } = useBucketEntries(user?.uid, month, bucketId || null);
  const byId = useMemo(() => new Map(buckets.map((b) => [b.id, b])), [buckets]);
  const money = (n: number, cur?: string) => `${getCurrencySymbol(cur)}${formatAmountCompact(Math.abs(n), cur, ns)}`;
  const chooseBucket = (id: string) => { const next = new URLSearchParams(params); if (id) next.set('b', id); else next.delete('b'); setParams(next, { replace: true }); };

  // money going out of / into a bucket, as the person sees it (a card's "spent" going up is money out)
  const isOut = (e: BucketEntry) => (isCard(e.bucketKind) ? e.delta > 0 : e.delta < 0);

  const groups = useMemo(() => {
    const m = new Map<string, BucketEntry[]>();
    entries.forEach((e) => { const l = m.get(e.date) || []; l.push(e); m.set(e.date, l); });
    return Array.from(m.entries());
  }, [entries]);

  // totals per currency (a bucket's currency); adjustments and bill payments are not spending
  const totals = useMemo(() => {
    const m = new Map<string, { out: number; inn: number }>();
    entries.forEach((e) => {
      if (e.type !== 'expense' && e.type !== 'income') return;
      const cur = byId.get(e.bucketId)?.currency || '';
      const t = m.get(cur) || { out: 0, inn: 0 };
      if (e.type === 'expense') t.out += e.amount; else t.inn += e.amount;
      m.set(cur, t);
    });
    return Array.from(m.entries());
  }, [entries, byId]);

  const icon = (e: BucketEntry) => {
    if (e.type === 'adjust') return '⚖️';
    if (e.type === 'payment') return '✅';
    if (e.type === 'transfer') return '🔁';
    const list: any[] = e.type === 'income' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
    return list.find((c) => c.id === e.category)?.icon || '🧾';
  };

  const atCurrent = month >= monthNow();

  return (
    <div className={clsx('max-w-md mx-auto w-full px-4 pt-4 pb-40 space-y-4', aurora && 'fl-aurora-home')}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-black text-primary leading-tight">Bucket log</h1>
          <p className="text-xs font-bold text-text-muted mt-1">What was paid from which bucket</p>
        </div>
        <button type="button" onClick={() => navigate('/buckets')} className="shrink-0 h-10 px-3 rounded-xl bg-white border border-border-subtle text-xs font-extrabold text-primary flex items-center gap-1.5 active:scale-95">
          <span className="material-symbols-outlined text-[18px]">tune</span>Manage
        </button>
      </div>

      {/* bucket filter */}
      <div className="flex gap-2 overflow-x-auto -mx-4 px-4 pb-1" style={{ scrollbarWidth: 'none' }}>
        <button type="button" onClick={() => chooseBucket('')} className={clsx('shrink-0 h-9 px-3 rounded-full border text-xs font-extrabold whitespace-nowrap', !bucketId ? 'bg-primary text-white border-primary' : 'bg-white border-border-subtle text-primary')}>All buckets</button>
        {buckets.map((b) => (
          <button key={b.id} type="button" onClick={() => chooseBucket(b.id)} className={clsx('shrink-0 h-9 px-3 rounded-full border text-xs font-extrabold whitespace-nowrap', bucketId === b.id ? 'bg-primary text-white border-primary' : 'bg-white border-border-subtle text-primary')}>
            {kindInfo(b.kind).icon} {b.name}
          </button>
        ))}
      </div>

      {/* month */}
      <div className="flex items-center justify-between bg-white rounded-2xl border border-border-subtle px-2 py-1.5">
        <button type="button" onClick={() => setMonth((m) => shiftMonth(m, -1))} aria-label="Previous month" className="w-10 h-10 rounded-xl flex items-center justify-center text-primary active:scale-95"><span className="material-symbols-outlined">chevron_left</span></button>
        <span className="text-sm font-extrabold text-primary">{monthTitle(month)}</span>
        <button type="button" onClick={() => setMonth((m) => shiftMonth(m, 1))} disabled={atCurrent} aria-label="Next month" className="w-10 h-10 rounded-xl flex items-center justify-center text-primary active:scale-95 disabled:opacity-30"><span className="material-symbols-outlined">chevron_right</span></button>
      </div>

      {totals.length > 0 && (
        <div className="grid grid-cols-2 gap-3">
          {totals.map(([cur, t]) => (
            <React.Fragment key={cur || 'x'}>
              <div className="bg-white rounded-2xl border border-border-subtle p-3">
                <p className="text-[10px] font-extrabold tracking-wider text-text-muted uppercase">Paid out{totals.length > 1 && cur ? ` · ${cur}` : ''}</p>
                <p className="text-xl font-black text-primary" style={aurora ? { color: '#FFB38A' } : undefined}>{money(t.out, cur)}</p>
              </div>
              <div className="bg-white rounded-2xl border border-border-subtle p-3">
                <p className="text-[10px] font-extrabold tracking-wider text-text-muted uppercase">Came in{totals.length > 1 && cur ? ` · ${cur}` : ''}</p>
                <p className="text-xl font-black text-primary" style={aurora ? { color: '#5EEAD4' } : undefined}>{money(t.inn, cur)}</p>
              </div>
            </React.Fragment>
          ))}
        </div>
      )}

      {loading && entries.length === 0 && <div aria-hidden className="h-24 rounded-2xl bg-border-subtle/50 animate-pulse" />}

      {!loading && entries.length === 0 && (
        <div className="bg-white rounded-2xl border border-dashed border-border-subtle p-6 text-center space-y-1">
          <div className="text-3xl">🧾</div>
          <p className="text-sm font-extrabold text-primary">Nothing in {monthTitle(month)}</p>
          <p className="text-xs font-bold text-text-muted">{buckets.length === 0 ? 'Add a bucket first, then choose it when you add an expense.' : 'Expenses you add from this bucket will show up here.'}</p>
        </div>
      )}

      <div className="space-y-4">
        {groups.map(([date, rows]) => (
          <section key={date} className="space-y-2">
            <h2 className="px-1 text-[11px] font-extrabold tracking-wider text-text-muted uppercase">{dayTitle(date)}</h2>
            <div className="bg-white rounded-2xl border border-border-subtle divide-y divide-border-subtle overflow-hidden">
              {rows.map((e) => {
                const b = byId.get(e.bucketId);
                const out = isOut(e);
                const sub = [b ? `${kindInfo(b.kind).icon} ${b.name}` : '', e.groupName, e.time].filter(Boolean).join(' · ');
                return (
                  <div key={e.id} className="flex items-center gap-3 px-3 py-2.5">
                    <span className="w-9 h-9 rounded-xl bg-primary/10 flex items-center justify-center text-lg shrink-0">{icon(e)}</span>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-extrabold text-primary truncate">{e.description || (e.type === 'income' ? 'Income' : 'Expense')}</p>
                      <p className="text-[11px] font-bold text-text-muted truncate">{sub}</p>
                    </div>
                    <span className="text-sm font-black shrink-0" style={{ color: out ? (aurora ? '#FFB38A' : undefined) : (aurora ? '#5EEAD4' : '#0F7A38') }}>
                      {out ? '−' : '+'}{money(e.amount, b?.currency)}
                    </span>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
