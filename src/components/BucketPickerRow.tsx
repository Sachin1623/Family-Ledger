import React, { useState } from 'react';
import { clsx } from 'clsx';
import { Bucket, bucketDelta, isCard, kindInfo } from '../lib/expenseBuckets';
import { formatAmountCompact, type NumberSystem } from '../lib/constants';

// "Paid from" on the Add screen: one collapsed line showing the chosen expense bucket and what its balance will be after this entry,
// opening to the list of buckets. Styled with the same classes as the rest of the form, so the Aurora look picks it up automatically.
export default function BucketPickerRow({ buckets, selectedId, onSelect, amount, type, symbol, numberSystem }: {
  buckets: Bucket[]; selectedId: string; onSelect: (id: string) => void; amount: number; type: 'expense' | 'income'; symbol: string; numberSystem?: NumberSystem;
}) {
  const [open, setOpen] = useState(false);
  const sel = buckets.find((b) => b.id === selectedId) || null;
  const money = (n: number, cur?: string) => `${symbol}${formatAmountCompact(Math.abs(n), cur, numberSystem)}`;
  const after = sel && amount > 0 ? sel.balance + bucketDelta(sel.kind, type, amount) : null;
  const balLabel = (b: Bucket) => (isCard(b.kind) ? `Spent ${money(b.balance, b.currency)}` : `${b.balance < 0 ? '−' : ''}${money(b.balance, b.currency)}`);

  return (
    <section className="bg-white rounded-2xl border border-border-subtle overflow-hidden" data-tour="expense-bucket">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="w-full flex items-center gap-3 px-3 py-2.5 text-left">
        <span className="text-[20px] shrink-0">{sel ? kindInfo(sel.kind).icon : '👛'}</span>
        <span className="flex-1 min-w-0">
          <span className="block text-sm font-extrabold text-primary truncate">{sel ? `${type === 'income' ? 'Into' : 'Paid from'} ${sel.name}` : (type === 'income' ? 'Add to an expense bucket' : 'Paid from: not tracked')}</span>
          <span className="block text-[11px] font-bold text-text-muted truncate">
            {sel
              ? (after != null
                ? (isCard(sel.kind) ? `Spent ${money(sel.balance, sel.currency)} → ${money(after, sel.currency)}` : `${money(sel.balance, sel.currency)} → ${after < 0 ? '−' : ''}${money(after, sel.currency)} after this`)
                : balLabel(sel))
              : 'Pick a bank, UPI, card or cash to keep its balance up to date'}
          </span>
        </span>
        <span className="text-[11px] font-bold text-primary shrink-0">{open ? 'Done' : 'Change'}</span>
        <span className="material-symbols-outlined text-[20px] text-text-muted shrink-0">{open ? 'expand_less' : 'expand_more'}</span>
      </button>
      {open && (
        <div className="px-3 pb-3 pt-1 border-t border-border-subtle flex flex-wrap gap-2">
          <button type="button" onClick={() => { onSelect('none'); setOpen(false); }}
            className={clsx('px-3 py-2 rounded-xl border text-xs font-bold', !sel ? 'border-primary bg-primary/10 text-primary' : 'border-border-subtle text-text-muted')}>
            Not tracked
          </button>
          {buckets.map((b) => (
            <button key={b.id} type="button" onClick={() => { onSelect(b.id); setOpen(false); }}
              className={clsx('px-3 py-2 rounded-xl border text-left', b.id === selectedId ? 'border-primary bg-primary/10' : 'border-border-subtle')}>
              <span className="block text-xs font-extrabold text-primary">{kindInfo(b.kind).icon} {b.name}</span>
              <span className="block text-[10px] font-bold text-text-muted">{balLabel(b)}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
