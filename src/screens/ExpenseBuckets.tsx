import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { clsx } from 'clsx';
import { useAuth } from '../context/AuthContext';
import { useLook } from '../lib/look';
import { CURRENCY_SYMBOLS, formatAmountCompact, getCurrencySymbol, type NumberSystem } from '../lib/constants';
import {
  BUCKET_KINDS, Bucket, BucketKind, createBucket, deleteBucket, isCard, kindInfo, payCardBill, setBucketBalance, transferBetweenBuckets, updateBucketDetails, useBuckets,
} from '../lib/expenseBuckets';

// Expense Buckets: the places your money comes from (bank accounts, UPI wallets, credit cards, cash). Add, rename, change the balance, delete.
// Private to you, and separate from Goals > Accounts. Expenses added from a bucket in the Add screen move its balance; the log screen lists them.

const parseMoney = (v: string): number | null => {
  const t = v.replace(/[,\s]/g, '').replace('−', '-');
  if (t === '' || t === '-' || t === '.') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};

type SheetState = { mode: 'new' } | { mode: 'edit'; bucket: Bucket; focus?: 'balance' } | { mode: 'bill'; bucket: Bucket } | { mode: 'transfer'; from?: Bucket; to?: Bucket } | null;

export default function ExpenseBuckets() {
  const { user, profile } = useAuth();
  const look = useLook();
  const navigate = useNavigate();
  const { buckets, loading } = useBuckets(user?.uid);
  const [sheet, setSheet] = useState<SheetState>(null);
  const aurora = look === 'aurora';
  const ns = profile?.numberSystem as NumberSystem | undefined;
  const money = (n: number, cur?: string) => `${getCurrencySymbol(cur)}${formatAmountCompact(Math.abs(n), cur, ns)}`;

  // totals per currency: money you have (bank, UPI, cash, other) and what you have spent on cards
  const totals = useMemo(() => {
    const m = new Map<string, { have: number; card: number }>();
    buckets.forEach((b) => {
      const t = m.get(b.currency) || { have: 0, card: 0 };
      if (isCard(b.kind)) t.card += b.balance; else t.have += b.balance;
      m.set(b.currency, t);
    });
    return Array.from(m.entries());
  }, [buckets]);

  return (
    <div className={clsx('max-w-md mx-auto w-full px-4 pt-4 pb-40 space-y-4', aurora && 'fl-aurora-home')}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-black text-primary leading-tight">Expense Buckets</h1>
          <p className="text-xs font-bold text-text-muted mt-1">Where your money comes from. Private to you.</p>
        </div>
        <button type="button" onClick={() => navigate('/buckets/log')} className="shrink-0 h-10 px-3 rounded-xl bg-white border border-border-subtle text-xs font-extrabold text-primary flex items-center gap-1.5 active:scale-95">
          <span className="material-symbols-outlined text-[18px]">receipt_long</span>Log
        </button>
      </div>

      {buckets.length >= 2 && buckets.some((b) => !isCard(b.kind)) && (
        <button type="button" onClick={() => setSheet({ mode: 'transfer' })} className="w-full h-11 rounded-2xl bg-white border border-border-subtle text-sm font-extrabold text-primary flex items-center justify-center gap-2 active:scale-[0.98]">
          <span className="material-symbols-outlined text-[20px]">swap_horiz</span>Transfer between buckets
        </button>
      )}

      {totals.length > 0 && (
        <div className="bg-white rounded-2xl border border-border-subtle p-4 space-y-2">
          {totals.map(([cur, t]) => (
            <div key={cur} className="flex items-end justify-between gap-3">
              <div>
                <p className="text-[10px] font-extrabold tracking-wider text-text-muted uppercase">{totals.length > 1 ? `Available · ${cur}` : 'Available'}</p>
                <p className={clsx('text-3xl font-black leading-tight', aurora ? 'fl-au-grad' : 'text-primary')} style={aurora ? { fontFamily: "'Sora','Work Sans',sans-serif" } : undefined}>{t.have < 0 ? '−' : ''}{money(t.have, cur)}</p>
              </div>
              {t.card > 0 && (
                <div className="text-right">
                  <p className="text-[10px] font-extrabold tracking-wider text-text-muted uppercase">On cards</p>
                  <p className="text-lg font-black text-primary">{money(t.card, cur)}</p>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {loading && buckets.length === 0 && <div aria-hidden className="h-28 rounded-2xl bg-border-subtle/50 animate-pulse" />}

      {!loading && buckets.length === 0 && (
        <div className="bg-white rounded-2xl border border-dashed border-border-subtle p-6 text-center space-y-2">
          <div className="text-4xl">👛</div>
          <p className="text-base font-extrabold text-primary">Add your first bucket</p>
          <p className="text-xs font-bold text-text-muted">A bank account, UPI wallet, credit card or cash. Pick it when you add an expense and its balance stays up to date.</p>
        </div>
      )}

      <div className="space-y-3">
        {buckets.map((b) => {
          const k = kindInfo(b.kind);
          const card = isCard(b.kind);
          const limitPct = card && b.creditLimit ? Math.min(100, Math.max(0, (b.balance / b.creditLimit) * 100)) : null;
          return (
            <div key={b.id} className="bg-white rounded-2xl border border-border-subtle p-4 space-y-3">
              <div className="flex items-start gap-3">
                <span className="w-11 h-11 rounded-2xl bg-primary/10 flex items-center justify-center text-2xl shrink-0">{k.icon}</span>
                <div className="flex-1 min-w-0">
                  <p className="text-base font-extrabold text-primary truncate">{b.name}</p>
                  <p className="text-[11px] font-bold text-text-muted">{k.name} · {b.currency}</p>
                </div>
                <button type="button" onClick={() => setSheet({ mode: 'edit', bucket: b })} aria-label={`Edit ${b.name}`} className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center active:scale-95">
                  <span className="material-symbols-outlined text-[18px]">edit</span>
                </button>
              </div>
              <div>
                <p className="text-[10px] font-extrabold tracking-wider text-text-muted uppercase">{card ? 'Spent so far' : 'Balance'}</p>
                <p className={clsx('text-2xl font-black', !card && b.balance < 0 ? 'text-error' : 'text-primary')} style={aurora ? { fontFamily: "'Sora','Work Sans',sans-serif" } : undefined}>
                  {!card && b.balance < 0 ? '−' : ''}{money(b.balance, b.currency)}
                </p>
                {limitPct != null && (
                  <div className="mt-2">
                    <div className="h-2 rounded-full bg-border-subtle/60 overflow-hidden"><div className="h-full rounded-full" style={{ width: `${limitPct}%`, background: limitPct >= 90 ? 'linear-gradient(90deg,#FFB38A,#ff5d8f)' : limitPct >= 70 ? 'linear-gradient(90deg,#FFD27A,#FFB38A)' : 'linear-gradient(90deg,#5EEAD4,#38bdf8)' }} /></div>
                    <p className="text-[11px] font-bold text-text-muted mt-1">{money(Math.max(0, (b.creditLimit || 0) - b.balance), b.currency)} left of {money(b.creditLimit || 0, b.currency)} limit</p>
                  </div>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => setSheet({ mode: 'edit', bucket: b, focus: 'balance' })} className="h-9 px-3 rounded-xl bg-primary text-white text-xs font-extrabold active:scale-95">{card ? 'Update spent' : 'Update balance'}</button>
                {buckets.length >= 2 && <button type="button" onClick={() => setSheet(card ? { mode: 'transfer', to: b } : { mode: 'transfer', from: b })} className="h-9 px-3 rounded-xl bg-white border border-border-subtle text-xs font-extrabold text-primary active:scale-95">{card ? 'Pay from a bucket' : 'Transfer'}</button>}
                {card && <button type="button" onClick={() => setSheet({ mode: 'bill', bucket: b })} className="h-9 px-3 rounded-xl bg-white border border-border-subtle text-xs font-extrabold text-primary active:scale-95">I paid the bill</button>}
                <button type="button" onClick={() => navigate(`/buckets/log?b=${b.id}`)} className="h-9 px-3 rounded-xl bg-white border border-border-subtle text-xs font-extrabold text-primary active:scale-95">View log</button>
              </div>
            </div>
          );
        })}
      </div>

      <button type="button" onClick={() => setSheet({ mode: 'new' })} className="w-full h-12 rounded-2xl bg-primary text-white font-extrabold text-sm flex items-center justify-center gap-2 active:scale-[0.98]">
        <span className="material-symbols-outlined text-[20px]">add</span>Add a bucket
      </button>

      {sheet && createPortal(
        sheet.mode === 'bill'
          ? <BillSheet bucket={sheet.bucket} aurora={aurora} onClose={() => setSheet(null)} />
          : sheet.mode === 'transfer'
          ? <TransferSheet buckets={buckets} initFrom={sheet.from} initTo={sheet.to} aurora={aurora} onClose={() => setSheet(null)} />
          : <React.Fragment key={sheet.mode === 'edit' ? sheet.bucket.id : 'new'}><BucketSheet state={sheet} aurora={aurora} defaultCurrency={profile?.currency || 'INR'} uid={user?.uid || ''} onClose={() => setSheet(null)} /></React.Fragment>,
        document.body,
      )}
    </div>
  );
}

// ---- the add / edit sheet (name, kind, balance, card limit, delete). Covers the whole screen, bottom nav included. ----
function Shell({ aurora, title, onClose, children }: { aurora: boolean; title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-[300] bg-black/60 backdrop-blur-sm flex items-end sm:items-center justify-center" onClick={onClose}>
      <div
        className={clsx('w-full sm:max-w-sm max-h-[92dvh] overflow-y-auto rounded-t-3xl sm:rounded-3xl border shadow-2xl p-5 space-y-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))]',
          aurora ? 'bg-[#121a33] text-[#EEF2FF] border-white/15' : 'bg-white text-on-surface border-border-subtle')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-extrabold">{title}</h3>
          <button type="button" onClick={onClose} aria-label="Close" className={clsx('w-9 h-9 rounded-xl flex items-center justify-center', aurora ? 'bg-white/10' : 'bg-surface')}><span className="material-symbols-outlined text-[20px]">close</span></button>
        </div>
        {children}
      </div>
    </div>
  );
}

const fieldCls = (aurora: boolean) => clsx('w-full h-12 px-3 rounded-xl border outline-none text-base font-bold focus:ring-2',
  aurora ? 'bg-white/8 border-white/15 text-[#EEF2FF] placeholder:text-[#98A2C3] focus:ring-[#5EEAD4]/30' : 'bg-white border-border-subtle text-on-surface focus:ring-primary/20');
const labelCls = (aurora: boolean) => clsx('block text-[10px] font-extrabold tracking-wider uppercase mb-1', aurora ? 'text-[#98A2C3]' : 'text-text-muted');
const primaryBtn = (aurora: boolean) => clsx('w-full h-12 rounded-2xl font-extrabold text-sm active:scale-[0.98] disabled:opacity-50',
  aurora ? 'text-[#06201c]' : 'bg-primary text-white');
const primaryStyle = (aurora: boolean): React.CSSProperties | undefined => (aurora ? { background: 'linear-gradient(135deg,#5EEAD4,#38bdf8)' } : undefined);

function BucketSheet({ state, aurora, defaultCurrency, uid, onClose }: { state: Exclude<SheetState, null | { mode: 'bill' } | { mode: 'transfer'; from?: Bucket; to?: Bucket }>; aurora: boolean; defaultCurrency: string; uid: string; onClose: () => void }) {
  const editing = state.mode === 'edit' ? state.bucket : null;
  const [name, setName] = useState(editing?.name || '');
  const [kind, setKind] = useState<BucketKind>(editing?.kind || 'bank');
  const [currency, setCurrency] = useState(editing?.currency || (CURRENCY_SYMBOLS[defaultCurrency] ? defaultCurrency : 'INR'));
  const [balance, setBalance] = useState(editing ? String(editing.balance) : '');
  const [limit, setLimit] = useState(editing?.creditLimit ? String(editing.creditLimit) : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const balanceRef = useRef<HTMLInputElement>(null);
  const card = isCard(kind);

  useEffect(() => { if (state.mode === 'edit' && state.focus === 'balance') setTimeout(() => { balanceRef.current?.focus(); balanceRef.current?.select(); }, 150); }, [state]);

  const save = async () => {
    setError('');
    if (!name.trim()) { setError('Give the bucket a name.'); return; }
    const bal = balance.trim() === '' ? 0 : parseMoney(balance);
    if (bal == null) { setError(card ? 'Enter the amount spent as a number.' : 'Enter the balance as a number.'); return; }
    const lim = limit.trim() === '' ? 0 : parseMoney(limit);
    if (lim == null || lim < 0) { setError('Enter the credit limit as a number.'); return; }
    setBusy(true);
    try {
      if (!editing) {
        await createBucket({ ownerUid: uid, name, kind, balance: card ? Math.max(0, bal) : bal, creditLimit: card ? lim : undefined, currency });
      } else {
        const changedDetails = name.trim() !== editing.name || kind !== editing.kind || currency !== editing.currency || (card ? lim : 0) !== (editing.creditLimit || 0);
        if (changedDetails) await updateBucketDetails(editing.id, { name, kind, currency, creditLimit: card ? lim : null });
        const newBal = card ? Math.max(0, bal) : bal;
        if (newBal !== editing.balance) await setBucketBalance({ ...editing, kind }, newBal);
      }
      onClose();
    } catch (e) {
      console.error('save bucket failed', e);
      setError('Could not save. Check your connection and try again.');
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!editing) return;
    setBusy(true);
    try { await deleteBucket(editing); onClose(); } catch (e) { console.error('delete bucket failed', e); setError('Could not delete. Try again.'); setBusy(false); }
  };

  return (
    <Shell aurora={aurora} title={editing ? 'Edit bucket' : 'New bucket'} onClose={onClose}>
      <div>
        <label className={labelCls(aurora)}>Type</label>
        <div className="grid grid-cols-5 gap-1.5">
          {BUCKET_KINDS.map((k) => (
            <button key={k.id} type="button" onClick={() => setKind(k.id)}
              className={clsx('rounded-xl border py-2 flex flex-col items-center gap-0.5 active:scale-95', kind === k.id ? (aurora ? 'border-[#5EEAD4] bg-[#5EEAD4]/15' : 'border-primary bg-primary/10') : (aurora ? 'border-white/12 bg-white/5' : 'border-border-subtle'))}>
              <span className="text-xl">{k.icon}</span>
              <span className={clsx('text-[9px] font-extrabold leading-tight text-center', aurora ? 'text-[#EEF2FF]' : 'text-primary')}>{k.id === 'bank' ? 'Bank' : k.id === 'upi' ? 'UPI' : k.id === 'card' ? 'Card' : k.id === 'cash' ? 'Cash' : 'Other'}</span>
            </button>
          ))}
        </div>
        <p className={clsx('text-[11px] font-bold mt-1.5', aurora ? 'text-[#98A2C3]' : 'text-text-muted')}>{kindInfo(kind).hint}</p>
      </div>

      <div>
        <label className={labelCls(aurora)}>Name</label>
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder={kind === 'card' ? 'e.g. HDFC Regalia' : kind === 'upi' ? 'e.g. PhonePe' : kind === 'cash' ? 'e.g. Wallet cash' : 'e.g. SBI Savings'} className={fieldCls(aurora)} />
      </div>

      <div className="grid grid-cols-[1fr_auto] gap-3">
        <div>
          <label className={labelCls(aurora)}>{card ? 'Spent so far' : 'Current balance'}</label>
          <input ref={balanceRef} value={balance} onChange={(e) => setBalance(e.target.value.replace(/[^0-9.,\-−]/g, ''))} inputMode="decimal" placeholder="0" className={fieldCls(aurora)} />
        </div>
        <div>
          <label className={labelCls(aurora)}>Currency</label>
          <select value={currency} onChange={(e) => setCurrency(e.target.value)} className={clsx(fieldCls(aurora), 'w-28')}>
            {Object.keys(CURRENCY_SYMBOLS).map((c) => <option key={c} value={c} style={{ color: '#111', background: '#fff' }}>{c}</option>)}
          </select>
        </div>
      </div>

      {card && (
        <div>
          <label className={labelCls(aurora)}>Credit limit (optional)</label>
          <input value={limit} onChange={(e) => setLimit(e.target.value.replace(/[^0-9.,]/g, ''))} inputMode="decimal" placeholder="e.g. 150000" className={fieldCls(aurora)} />
        </div>
      )}
      {editing && <p className={clsx('text-[11px] font-bold', aurora ? 'text-[#98A2C3]' : 'text-text-muted')}>Changing the {card ? 'amount' : 'balance'} here is saved as an adjustment in the log, so you can always put in the real figure.</p>}

      {error && <p className={clsx('text-xs font-bold', aurora ? 'text-[#ff8fa3]' : 'text-error')}>{error}</p>}

      <button type="button" onClick={save} disabled={busy} className={primaryBtn(aurora)} style={primaryStyle(aurora)}>{busy ? 'Saving…' : editing ? 'Save changes' : 'Add bucket'}</button>

      {editing && (
        confirmDelete ? (
          <div className={clsx('rounded-2xl border p-3 space-y-2', aurora ? 'border-[#ff8fa3]/40 bg-[#ff8fa3]/10' : 'border-error/30 bg-error/5')}>
            <p className="text-xs font-bold">Delete “{editing.name}” and its log? Your expenses stay exactly as they are.</p>
            <div className="flex gap-2">
              <button type="button" onClick={() => setConfirmDelete(false)} className={clsx('flex-1 h-10 rounded-xl text-xs font-extrabold', aurora ? 'bg-white/10' : 'bg-surface')}>Keep it</button>
              <button type="button" onClick={remove} disabled={busy} className="flex-1 h-10 rounded-xl text-xs font-extrabold bg-[#ff5d8f] text-white disabled:opacity-50">Delete</button>
            </div>
          </div>
        ) : (
          <button type="button" onClick={() => setConfirmDelete(true)} className={clsx('w-full h-10 rounded-xl text-xs font-extrabold', aurora ? 'text-[#ff8fa3]' : 'text-error')}>Delete this bucket</button>
        )
      )}
    </Shell>
  );
}

// ---- credit card: "I paid the bill" ----
function BillSheet({ bucket, aurora, onClose }: { bucket: Bucket; aurora: boolean; onClose: () => void }) {
  const [amount, setAmount] = useState(String(Math.max(0, bucket.balance)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sym = getCurrencySymbol(bucket.currency);
  const save = async () => {
    const n = parseMoney(amount);
    if (n == null || n <= 0) { setError('Enter the amount you paid.'); return; }
    if (bucket.balance <= 0) { setError('Nothing is owed on this card right now.'); return; }
    setBusy(true);
    try { await payCardBill(bucket, Math.min(n, bucket.balance)); onClose(); }
    catch (e) { console.error('pay bill failed', e); setError('Could not save. Try again.'); setBusy(false); }
  };
  return (
    <Shell aurora={aurora} title="I paid the bill" onClose={onClose}>
      <p className={clsx('text-xs font-bold', aurora ? 'text-[#98A2C3]' : 'text-text-muted')}>{bucket.name} · spent so far {sym}{formatAmountCompact(bucket.balance, bucket.currency)}</p>
      <div>
        <label className={labelCls(aurora)}>Amount paid</label>
        <input value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,]/g, ''))} inputMode="decimal" autoFocus className={fieldCls(aurora)} />
        <p className={clsx('text-[11px] font-bold mt-1.5', aurora ? 'text-[#98A2C3]' : 'text-text-muted')}>It lowers “spent so far” by this amount. Pay part of it and the rest stays.</p>
      </div>
      {error && <p className={clsx('text-xs font-bold', aurora ? 'text-[#ff8fa3]' : 'text-error')}>{error}</p>}
      <button type="button" onClick={save} disabled={busy} className={primaryBtn(aurora)} style={primaryStyle(aurora)}>{busy ? 'Saving…' : 'Save payment'}</button>
    </Shell>
  );
}


// ---- transfer between buckets: cash withdrawal, deposit, wallet top-up, card bill ----
const PRESETS: { id: string; label: string; icon: string; from: BucketKind[]; to: BucketKind[] }[] = [
  { id: 'withdraw', label: 'Cash withdrawal', icon: 'atm', from: ['bank', 'upi'], to: ['cash'] },
  { id: 'deposit', label: 'Cash deposit', icon: 'savings', from: ['cash'], to: ['bank'] },
  { id: 'wallet', label: 'Top up wallet', icon: 'account_balance_wallet', from: ['bank'], to: ['upi'] },
  { id: 'bill', label: 'Pay card bill', icon: 'credit_card', from: ['bank', 'upi', 'cash'], to: ['card'] },
];

function TransferSheet({ buckets, initFrom, initTo, aurora, onClose }: { buckets: Bucket[]; initFrom?: Bucket; initTo?: Bucket; aurora: boolean; onClose: () => void }) {
  const { profile } = useAuth();
  const sources = buckets.filter((b) => !isCard(b.kind));
  const [fromId, setFromId] = useState(initFrom?.id || (initTo ? sources.find((b) => b.id !== initTo.id && b.currency === initTo.currency)?.id : undefined) || sources[0]?.id || '');
  const [toId, setToId] = useState(initTo?.id || buckets.find((b) => b.id !== (initFrom?.id || sources[0]?.id))?.id || '');
  const [preset, setPreset] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const from = buckets.find((b) => b.id === fromId);
  const to = buckets.find((b) => b.id === toId);
  const ns = profile?.numberSystem as NumberSystem | undefined;
  const amt = parseMoney(amount);
  const fmt = (n: number, cur?: string) => `${n < 0 ? '−' : ''}${getCurrencySymbol(cur)}${formatAmountCompact(Math.abs(n), cur, ns)}`;

  const pickPreset = (id: string) => {
    const pr = PRESETS.find((x) => x.id === id)!;
    setPreset(id);
    const f = (from && pr.from.includes(from.kind) ? from : sources.find((b) => pr.from.includes(b.kind)));
    const t = buckets.find((b) => pr.to.includes(b.kind) && b.id !== f?.id && (!f || b.currency === f.currency)) || buckets.find((b) => pr.to.includes(b.kind) && b.id !== f?.id);
    if (f) setFromId(f.id);
    if (t) setToId(t.id);
  };
  const swap = () => {
    if (!from || !to || isCard(to.kind)) return;
    setFromId(to.id); setToId(from.id); setPreset('');
  };

  const sameCur = !from || !to || from.currency === to.currency;
  const afterFrom = from && amt && amt > 0 ? from.balance - amt : null;
  const afterTo = to && amt && amt > 0 ? to.balance + (isCard(to.kind) ? -amt : amt) : null;

  const save = async () => {
    setError('');
    if (!from || !to) { setError('Pick both buckets.'); return; }
    if (from.id === to.id) { setError('Choose two different buckets.'); return; }
    if (!sameCur) { setError('Both buckets must use the same currency.'); return; }
    if (amt == null || amt <= 0) { setError('Enter the amount to move.'); return; }
    setBusy(true);
    try { await transferBetweenBuckets(from, to, amt, date, note); onClose(); }
    catch (e) { console.error('transfer failed', e); setError('Could not save. Check your connection and try again.'); setBusy(false); }
  };

  const bucketCard = (label: string, id: string, setId: (v: string) => void, options: Bucket[], b?: Bucket, after?: number | null) => (
    <div className={clsx('flex-1 min-w-0 rounded-2xl border p-3', aurora ? 'border-[#5EEAD4]/60 bg-[#5EEAD4]/10' : 'border-primary/40 bg-primary/5')}>
      <p className={clsx('text-[10px] font-extrabold tracking-wider', aurora ? 'text-[#98A2C3]' : 'text-text-muted')}>{label}</p>
      <select value={id} onChange={(e) => { setId(e.target.value); setPreset(''); }} className="w-full bg-transparent text-sm font-extrabold outline-none mt-1 truncate">
        {options.map((o) => <option key={o.id} value={o.id} style={{ color: '#111', background: '#fff' }}>{kindInfo(o.kind).icon} {o.name}</option>)}
      </select>
      {b && (
        <p className={clsx('text-[11px] font-bold mt-0.5', aurora ? 'text-[#98A2C3]' : 'text-text-muted')}>
          {isCard(b.kind) ? 'Spent ' : ''}{fmt(b.balance, b.currency)}{after != null ? ` → ${fmt(after, b.currency)}` : ''}
        </p>
      )}
    </div>
  );

  return (
    <Shell aurora={aurora} title="Transfer" onClose={onClose}>
      <div className="grid grid-cols-4 gap-2">
        {PRESETS.map((pr) => (
          <button key={pr.id} type="button" onClick={() => pickPreset(pr.id)}
            className={clsx('rounded-2xl border py-2.5 px-1 flex flex-col items-center gap-1 active:scale-95', preset === pr.id ? (aurora ? 'border-[#5EEAD4] bg-[#5EEAD4]/12' : 'border-primary bg-primary/10') : (aurora ? 'border-white/12 bg-white/5' : 'border-border-subtle bg-white'))}>
            <span className={clsx('material-symbols-outlined text-[22px]', aurora ? 'text-[#5EEAD4]' : 'text-primary')}>{pr.icon}</span>
            <span className="text-[10px] font-extrabold leading-tight text-center">{pr.label}</span>
          </button>
        ))}
      </div>

      <div className="text-center">
        <label className={labelCls(aurora)}>Amount</label>
        <input value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,]/g, ''))} inputMode="decimal" placeholder={`${getCurrencySymbol(from?.currency)}0`} autoFocus
          className={clsx('w-full bg-transparent text-center text-4xl font-black outline-none', aurora ? 'placeholder:text-[#98A2C3]/50' : 'placeholder:text-text-muted/50')} style={aurora ? { fontFamily: "'Sora','Work Sans',sans-serif" } : undefined} />
      </div>

      <div className="relative flex gap-3">
        {bucketCard('FROM', fromId, setFromId, sources, from, afterFrom)}
        <button type="button" onClick={swap} disabled={!to || isCard(to.kind)} aria-label="Swap"
          className={clsx('absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-10 w-9 h-9 rounded-full border flex items-center justify-center disabled:opacity-40 active:scale-95', aurora ? 'bg-[#121a33] border-[#5EEAD4]/60 text-[#5EEAD4]' : 'bg-white border-primary/40 text-primary')}>
          <span className="material-symbols-outlined text-[18px]">swap_horiz</span>
        </button>
        {bucketCard('TO', toId, setToId, buckets.filter((b) => b.id !== fromId), to, afterTo)}
      </div>
      <p className={clsx('text-[11px] font-bold text-center', aurora ? 'text-[#98A2C3]' : 'text-text-muted')}>Not counted as an expense. It shows only in the bucket logs.</p>

      {!sameCur && <p className={clsx('text-xs font-bold', aurora ? 'text-[#FFB38A]' : 'text-error')}>These two buckets use different currencies. Transfers need the same currency.</p>}
      {from && amt != null && amt > from.balance && sameCur && (
        <p className={clsx('text-xs font-bold rounded-xl px-3 py-2', aurora ? 'bg-[#FFB38A]/12 text-[#FFB38A]' : 'bg-amber-50 text-amber-700')}>{from.name} has {fmt(from.balance, from.currency)}, less than this amount. You can still save it.</p>
      )}

      <div className="grid grid-cols-[1fr_1.4fr] gap-2">
        <input type="date" value={date} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setDate(e.target.value || date)} className={clsx(fieldCls(aurora), 'text-sm')} />
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={60} placeholder="Note (optional)" className={clsx(fieldCls(aurora), 'text-sm')} />
      </div>

      {error && <p className={clsx('text-xs font-bold', aurora ? 'text-[#ff8fa3]' : 'text-error')}>{error}</p>}
      <button type="button" onClick={save} disabled={busy} className={primaryBtn(aurora)} style={primaryStyle(aurora)}>{busy ? 'Saving…' : 'Save transfer'}</button>
    </Shell>
  );
}
