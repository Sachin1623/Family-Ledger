import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useLook } from '../lib/look';
import { CURRENCY_SYMBOLS, EXPENSE_CATEGORIES, formatAmountCompact } from '../lib/constants';
import { isCard, kindInfo, useBuckets } from '../lib/expenseBuckets';
import { resetHomeStats, useHomeStats, useRingSelection, setRingSelection, type RingGroup } from '../lib/homeStats';

// "Choose groups" sheet for the ring. Centered card on a full-screen backdrop, so it covers the bottom nav and nothing sits behind it.
function RingPicker({ groups, chosenIds, onClose, onSave }: { groups: RingGroup[]; chosenIds: string[]; onClose: () => void; onSave: (ids: string[]) => void }) {
  const [ids, setIds] = useState<string[]>(chosenIds);
  const toggle = (id: string) => setIds((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  return (
    <div className="fixed inset-0 z-[300] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4" onClick={onClose}>
      <div className="w-full max-w-sm max-h-[85dvh] flex flex-col rounded-3xl border border-white/15 bg-[#121a33] text-[#EEF2FF] shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 pt-5 pb-2">
          <h3 className="text-lg font-extrabold">Groups in the budget ring</h3>
          <p className="text-xs text-[#98A2C3] mt-1">Pick one or more. The ring adds up their spend, budget and income for the month. Groups in a different currency than the first one picked are not added.</p>
        </div>
        <div className="px-3 py-2 overflow-y-auto flex-1">
          {groups.map((g) => {
            const on = ids.includes(g.id);
            return (
              <button key={g.id} type="button" onClick={() => toggle(g.id)} className="w-full flex items-center gap-3 px-2 py-2.5 rounded-xl text-left hover:bg-white/5">
                <span className={`w-5 h-5 rounded-md border flex items-center justify-center flex-none ${on ? 'bg-[#5EEAD4] border-[#5EEAD4] text-[#0b1226]' : 'border-white/30'}`}>{on && <span className="material-symbols-outlined text-[16px] font-bold">check</span>}</span>
                <span className="flex-1 min-w-0 text-sm font-bold truncate">{g.name || 'Group'}</span>
                <span className="text-[11px] text-[#98A2C3] flex-none">{g.currency}{g.isEvent ? ' · event' : ''}</span>
              </button>
            );
          })}
        </div>
        <div className="flex gap-2 px-5 pb-5 pt-2">
          <button type="button" onClick={() => setIds([])} className="px-4 py-3 rounded-xl text-sm font-bold bg-white/10">First group</button>
          <button type="button" onClick={() => onSave(ids)} className="flex-1 py-3 rounded-xl text-sm font-extrabold text-[#0b1226]" style={{ background: 'linear-gradient(135deg,#5EEAD4,#38bdf8)' }}>Save</button>
        </div>
      </div>
    </div>
  );
}
import StreakFlame from './StreakFlame';

// The Aurora Home tiles: the month's budget as a ring, what is overdue, friends, and the day streak with the to-dos and lists still open.
// Every number comes from the part of Home that already has it (see lib/homeStats.ts). Each tile opens the screen behind it.
const RING_R = 54;
const RING_C = 2 * Math.PI * RING_R;

export default function AuroraBento() {
  const look = useLook();
  const navigate = useNavigate();
  const { user, profile } = useAuth();
  const s = useHomeStats();
  const selection = useRingSelection(user?.uid);
  const [picking, setPicking] = useState(false);
  const [selCat, setSelCat] = useState<string | null>(null);
  const { buckets } = useBuckets(user?.uid);
  useEffect(() => { resetHomeStats(); }, [user?.uid]);
  // The rings and the buckets can be folded away; the choice is remembered on this phone.
  const [collapsed, setCollapsed] = useState(() => { try { return localStorage.getItem('fl_bento_collapsed') === '1'; } catch { return false; } });
  const toggleCollapsed = () => setCollapsed((c) => { const n = !c; try { localStorage.setItem('fl_bento_collapsed', n ? '1' : '0'); } catch { /* ignore */ } return n; });
  if (look !== 'aurora') return null;

  const t = s.today;
  const f = s.friends;
  const k = s.streak;

  // The ring adds up the groups the person chose (default: the first group). Groups in another currency than the first chosen one are left out, never mixed.
  const all = Object.values(s.ringGroups || {}).sort((a, c) => a.order - c.order);
  const chosen = all.filter((g) => selection.includes(g.id));
  const picked = chosen.length ? chosen : all.slice(0, 1);
  const cur = picked[0]?.currency;
  const used = picked.filter((g) => g.currency === cur);
  const skipped = picked.length - used.length;
  const symbol = (CURRENCY_SYMBOLS as any)[cur || ''] || cur || '';
  const money = (n: number) => `${symbol}${formatAmountCompact(n, cur, profile?.numberSystem)}`;
  const totSpent = used.reduce((a, g) => a + g.spent, 0);
  const budgeted = used.filter((g) => g.budget > 0);
  const totBudget = budgeted.reduce((a, g) => a + g.budget, 0);
  const spentBudgeted = budgeted.reduce((a, g) => a + g.spent, 0);
  const totIncome = used.reduce((a, g) => a + g.income, 0);
  const showIncome = used.some((g) => g.incomeEnabled || g.income > 0);
  const hasRing = used.length > 0;
  const pct: number | null = totBudget > 0 ? (spentBudgeted / totBudget) * 100 : null;
  const first = used[0];
  const monthLabel = !first ? '' : first.isEvent && used.length === 1 ? 'EVENT' : (() => { const [y, m] = first.monthKey.split('-').map(Number); return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'short' }).toUpperCase(); })();
  const ringName = used.length === 1 ? first.name : `${used.length} groups`;
  const filled = pct == null ? 0 : Math.min(100, Math.max(0, pct)) / 100;
  const ringStops = pct != null && pct > 100 ? ['#FFB38A', '#ff5d8f'] : pct != null && pct >= 80 ? ['#FFD27A', '#FFB38A'] : ['#5EEAD4', '#38bdf8'];
  const ringText = pct != null && pct > 100 ? '#FFB38A' : pct != null && pct >= 80 ? '#FFD27A' : '#5EEAD4';

  // Left ring pair: outer = spent against budget, inner = spent against income (only when income is in play)
  const incPct = showIncome && totIncome > 0 ? (totSpent / totIncome) * 100 : null;
  const R_OUT = 56, R_IN = 41, C_OUT = 2 * Math.PI * R_OUT, C_IN = 2 * Math.PI * R_IN;
  const tone = (p: number | null) => (p != null && p > 100 ? ['#FFB38A', '#ff5d8f'] : p != null && p >= 80 ? ['#FFD27A', '#FFB38A'] : ['#5EEAD4', '#38bdf8']);
  const incTone = incPct != null && incPct > 100 ? '#ff8fa3' : '#5EEAD4';

  // Right ring pair: outer = each category's share of everything spent, inner = how much of the chosen category's budget is used
  const catTotals: Record<string, number> = {};
  const catBudgets: Record<string, number> = {};
  used.forEach((g) => {
    Object.entries(g.cats).forEach(([id, v]) => { catTotals[id] = (catTotals[id] || 0) + v; });
    Object.entries(g.catBudget).forEach(([id, v]) => { catBudgets[id] = (catBudgets[id] || 0) + v; });
  });
  const catList = Object.entries(catTotals).filter(([, v]) => v > 0).sort((a, c) => c[1] - a[1]);
  const catSum = catList.reduce((a, [, v]) => a + v, 0);
  const top = catList.slice(0, 4);
  const restSum = catList.slice(4).reduce((a, [, v]) => a + v, 0);
  const catColors = ['#FFB38A', '#5EEAD4', '#A78BFA', '#38bdf8'];
  const slices = top.map(([id, v], i) => ({ id, v, color: catColors[i] }));
  if (restSum > 0) slices.push({ id: '__rest', v: restSum, color: '#94a3b8' });
  const activeCat = slices.find((x) => x.id === selCat) || slices[0];
  const catInfo = (id: string) => (EXPENSE_CATEGORIES as any[]).find((c) => c.id === id);
  const catName = (id: string) => (id === '__rest' ? 'Other' : catInfo(id)?.name || id.charAt(0).toUpperCase() + id.slice(1));
  const catIcon = (id: string) => (id === '__rest' ? '•••' : catInfo(id)?.icon || '🧾');
  const actBudget = activeCat ? catBudgets[activeCat.id] || 0 : 0;
  const actPct = activeCat && actBudget > 0 ? (activeCat.v / actBudget) * 100 : null;
  const actTone = tone(actPct);
  let accOff = 0;
  const arcs = slices.map((x) => { const len = catSum > 0 ? (x.v / catSum) * C_OUT : 0; const a = { ...x, len, off: accOff }; accOff += len; return a; });

  // Expense buckets tile: what is available across bank / UPI / cash, and what is spent on cards, in the currency most buckets use
  const bkCur = (() => { const c: Record<string, number> = {}; buckets.forEach((b) => { c[b.currency] = (c[b.currency] || 0) + 1; }); return Object.entries(c).sort((a, z) => z[1] - a[1])[0]?.[0] || ''; })();
  const bkIn = buckets.filter((b) => b.currency === bkCur);
  const bkHave = bkIn.filter((b) => !isCard(b.kind)).reduce((a, b) => a + b.balance, 0);
  const bkCard = bkIn.filter((b) => isCard(b.kind)).reduce((a, b) => a + b.balance, 0);
  const bkMoney = (n: number) => `${n < 0 ? '−' : ''}${(CURRENCY_SYMBOLS as any)[bkCur] || bkCur}${formatAmountCompact(Math.abs(n), bkCur, profile?.numberSystem)}`;

  const streakDays = k ? (k.state === 'out' ? 0 : k.days) : null;
  const streakNote = !k ? '' : k.state === 'lit' ? '✓ logged today' : k.state === 'risk' ? 'log one expense to keep it' : k.state === 'frozen' ? `❄ frozen · ${k.freezes} freeze${k.freezes === 1 ? '' : 's'}` : 'log an expense to start';
  const open = (path: string) => () => navigate(path);

  return (
    <div className="fl-bento" aria-label="Your day at a glance">
      <button type="button" className="fl-bento-toggle" aria-expanded={!collapsed} onClick={toggleCollapsed}>
        <span className="fl-bento-toggle-t">Budget &amp; buckets</span>
        {collapsed && <span className="fl-bento-toggle-s">
          {hasRing && pct != null ? `${Math.round(pct)}% of budget` : hasRing ? money(totSpent) + ' spent' : ''}
          {hasRing && buckets.length > 0 ? ' · ' : ''}
          {buckets.length > 0 ? `${bkMoney(bkHave)} available` : ''}
        </span>}
        <span className="material-symbols-outlined">{collapsed ? 'expand_more' : 'expand_less'}</span>
      </button>
      {!collapsed && <>
      <div className="fl-tile fl-tile-ring">
        <div className="fl-ring-half" role="button" tabIndex={0} aria-label="Budget this month"
          onClick={used.length === 1 ? open(`/groups/${first.id}`) : () => setPicking(true)}
          onKeyDown={(e) => { if (e.key === 'Enter') (used.length === 1 ? navigate(`/groups/${first.id}`) : setPicking(true)); }}>
          <span className="fl-tile-k fl-ring-k">
            <span className="fl-ring-name">{hasRing ? `${monthLabel} · ${ringName}` : 'THIS MONTH'}</span>
            {all.length > 1 && <button type="button" className="fl-ring-gear" aria-label="Choose groups for this ring" onClick={(e) => { e.stopPropagation(); setPicking(true); }}><span className="material-symbols-outlined">tune</span></button>}
          </span>
          <span className="fl-ring">
            <svg width="128" height="128" viewBox="0 0 128 128" aria-hidden="true">
              <defs>
                <linearGradient id="fl-ring-g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor={tone(pct)[0]} /><stop offset="1" stopColor={tone(pct)[1]} /></linearGradient>
              </defs>
              <circle cx="64" cy="64" r={R_OUT} stroke="rgba(255,255,255,.1)" strokeWidth="10" fill="none" />
              {filled > 0 && <circle cx="64" cy="64" r={R_OUT} stroke="url(#fl-ring-g)" strokeWidth="10" fill="none" strokeLinecap="round" strokeDasharray={C_OUT} strokeDashoffset={C_OUT * (1 - filled)} />}
              {incPct != null && <>
                <circle cx="64" cy="64" r={R_IN} stroke="rgba(255,255,255,.1)" strokeWidth="10" fill="none" />
                <circle cx="64" cy="64" r={R_IN} stroke={incTone} strokeWidth="10" fill="none" strokeLinecap="round" strokeDasharray={C_IN} strokeDashoffset={C_IN * (1 - Math.min(100, incPct) / 100)} />
              </>}
            </svg>
            <span className="fl-ring-mid">
              <b style={{ color: ringText, fontSize: incPct != null ? 20 : 25 }}>{pct != null ? `${Math.round(pct)}%` : '—'}</b>
              <i>{pct != null ? 'of budget' : hasRing ? 'no budget set' : 'this month'}</i>
            </span>
          </span>
          <span className="fl-tile-row"><span><span style={{ color: ringText }}>●</span> Spent</span><b>{hasRing ? money(totSpent) : '—'}</b></span>
          {hasRing && pct != null && <span className="fl-tile-row fl-tile-mut"><span>Budget</span><span>{money(totBudget)}</span></span>}
          {hasRing && showIncome && <span className="fl-tile-row"><span style={{ color: incTone, whiteSpace: 'nowrap' }}>● Income</span><b style={{ color: incTone }}>+{money(totIncome)}</b></span>}
          {hasRing && incPct != null && <span className="fl-tile-row fl-tile-mut"><span>Income used</span><span>{Math.round(incPct)}%</span></span>}
          {skipped > 0 && <span className="fl-tile-row fl-tile-mut" style={{ fontSize: 10 }}>{skipped} other-currency group{skipped === 1 ? '' : 's'} not added</span>}
        </div>

        <div className="fl-ring-half fl-ring-half-r">
          <span className="fl-tile-k">WHERE IT WENT</span>
          <span className="fl-ring">
            <svg width="128" height="128" viewBox="0 0 128 128" aria-hidden="true">
              {arcs.length === 0 && <circle cx="64" cy="64" r={R_OUT} stroke="rgba(255,255,255,.1)" strokeWidth="10" fill="none" />}
              {arcs.map((x) => (
                <circle key={x.id} cx="64" cy="64" r={R_OUT} fill="none" stroke={x.color} strokeWidth="10" strokeOpacity={x.id === activeCat?.id ? 1 : 0.32}
                  strokeDasharray={`${Math.max(0, x.len - (arcs.length > 1 ? 3 : 0))} ${C_OUT}`} strokeDashoffset={-x.off} />
              ))}
              <circle cx="64" cy="64" r={R_IN} stroke="rgba(255,255,255,.1)" strokeWidth="10" fill="none" />
              {actPct != null && <circle cx="64" cy="64" r={R_IN} fill="none" strokeWidth="10" strokeLinecap="round" stroke={actTone[0]} strokeDasharray={C_IN} strokeDashoffset={C_IN * (1 - Math.min(100, actPct) / 100)} />}
            </svg>
            <span className="fl-ring-mid">
              {activeCat ? <>
                <b style={{ color: actPct != null ? actTone[0] : '#EEF2FF', fontSize: 20 }}>{actPct != null ? `${Math.round(actPct)}%` : `${Math.round((activeCat.v / catSum) * 100)}%`}</b>
                <i>{actPct != null ? 'of budget' : 'of spend'}</i>
              </> : <><b style={{ fontSize: 20 }}>—</b><i>no spend yet</i></>}
            </span>
          </span>
          {activeCat ? <>
            <span className="fl-tile-row"><span>{catIcon(activeCat.id)} {catName(activeCat.id)}</span><b>{money(activeCat.v)}</b></span>
            <span className="fl-tile-row fl-tile-mut"><span>{actBudget > 0 ? 'Budget' : 'Budget'}</span><span>{actBudget > 0 ? money(actBudget) : 'not set'}</span></span>
          </> : <span className="fl-tile-row fl-tile-mut"><span>Log an expense to see the split</span></span>}
          {slices.length > 0 && <span className="fl-ring-chips">
            {slices.map((x) => (
              <button key={x.id} type="button" className={`fl-ring-chip${x.id === activeCat?.id ? ' on' : ''}`} style={{ ['--c' as any]: x.color }} onClick={() => setSelCat(x.id)} aria-label={`Show ${catName(x.id)}`}>
                {x.id === '__rest' ? 'Other' : catIcon(x.id)} {Math.round((x.v / catSum) * 100)}%
              </button>
            ))}
          </span>}
        </div>
      </div>
      {picking && createPortal(
        <RingPicker groups={all} chosenIds={picked.map((g) => g.id)} onClose={() => setPicking(false)} onSave={(ids) => { setRingSelection(user?.uid, ids); setPicking(false); }} />,
        document.body,
      )}


      <div className="fl-tile fl-tile-buckets" role="button" tabIndex={0} aria-label="Expense buckets" onClick={open('/buckets?from=home')} onKeyDown={(e) => { if (e.key === 'Enter') navigate('/buckets?from=home'); }}>
        <span className="fl-tile-k fl-ring-k"><span className="fl-ring-name">EXPENSE BUCKETS</span><span className="fl-bk-go">{buckets.length ? 'Manage ›' : 'Set up ›'}</span></span>
        {buckets.length === 0 ? (
          <span className="fl-bk-empty">
            <b>Where your money lives</b>
            <span>Add your bank, UPI, cash and cards as buckets. Every expense you add is taken from a bucket, so you always know what you can actually spend.</span>
            <em><span className="material-symbols-outlined">add</span>Add your first bucket</em>
          </span>
        ) : (
          <>
            <span className="fl-bk-main">
              <span><i>Available</i><b>{bkMoney(bkHave)}</b></span>
              {bkCard > 0 && <span className="fl-bk-card"><i>On cards</i><b>{bkMoney(bkCard)}</b></span>}
            </span>
            <span className="fl-bk-chips">
              {bkIn.map((b) => (
                <span key={b.id} className="fl-bk-chip">{kindInfo(b.kind).icon} {b.name} <em>{isCard(b.kind) ? 'spent ' : ''}{bkMoney(b.balance)}</em></span>
              ))}
            </span>
          </>
        )}
      </div>
      </>}

      <button type="button" className="fl-tile fl-tile-warn" onClick={open('/todo?from=home')}>
        <span className="fl-tile-k">OVERDUE</span>
        <span className="fl-tile-v" style={{ color: t && t.overdue === 0 ? '#5EEAD4' : '#FFB38A' }}>{t && !t.loading ? t.overdue : '–'}<i>{t && !t.loading ? (t.overdue === 1 ? 'task' : 'tasks') : ''}</i></span>
      </button>

      <button type="button" className="fl-tile" onClick={open('/friends?from=home')}>
        <span className="fl-tile-k">FRIENDS</span>
        <span className="fl-tile-v">{f ? f.count : '–'}<i>{f ? (f.requests > 0 ? `${f.requests} request${f.requests === 1 ? '' : 's'}` : `${f.online} online`) : ''}</i></span>
      </button>

      <div className="fl-tile fl-tile-wide">
        <button type="button" className="fl-streak" onClick={() => window.dispatchEvent(new Event('fl-open-streaks'))} aria-label="Open streaks">
          <span className="fl-flame">{k ? <StreakFlame state={k.state as any} size={26} flame={k.flame} /> : <span>🔥</span>}</span>
          <span className="fl-streak-t">
            <b>{streakDays == null ? 'Streak' : `${streakDays}-day streak`}</b>
            <i>{streakNote}</i>
          </span>
        </button>
        <span className="fl-pills">
          <button type="button" className="fl-pill fl-pill-b" onClick={open('/todo?from=home')}><b>{t && !t.loading ? t.todo : '–'}</b>to do</button>
          <button type="button" className="fl-pill fl-pill-c" onClick={open('/shopping-lists?from=home')}><b>{t && !t.loading ? t.lists : '–'}</b>{t && t.lists === 1 ? 'list' : 'lists'}</button>
        </span>
      </div>
    </div>
  );
}
