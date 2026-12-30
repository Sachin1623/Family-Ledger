import React from 'react';
import { clsx } from 'clsx';
import { setLook, useLook, type Look } from '../lib/look';

// Profile > App Settings row: switch between the Classic look and the new Aurora look. Applies instantly and is remembered on this phone.
const OPTIONS: { id: Look; name: string; hint: string }[] = [
  { id: 'aurora', name: 'Aurora', hint: 'Dark glass Home, floating bar' },
  { id: 'classic', name: 'Classic', hint: 'White cards, as before' },
];

export default function LookSetting() {
  const look = useLook();
  return (
    <div className="p-4 space-y-3">
      <div className="flex items-center gap-4">
        <div className="w-10 h-10 rounded-xl bg-primary/5 flex items-center justify-center text-primary">
          <span className="material-symbols-outlined">auto_awesome</span>
        </div>
        <div className="text-left">
          <p className="font-bold text-sm text-on-surface">Look</p>
          <p className="text-xs text-text-muted">Choose how the app looks</p>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        {OPTIONS.map((o) => (
          <button
            key={o.id}
            type="button"
            onClick={() => setLook(o.id)}
            className={clsx('rounded-xl border-2 px-3 py-2.5 text-left active:scale-[0.98] transition', look === o.id ? 'border-primary bg-primary/5' : 'border-border-subtle')}
          >
            <span className="block text-sm font-bold text-on-surface">{o.name}{look === o.id ? ' ✓' : ''}</span>
            <span className="block text-[11px] text-text-muted">{o.hint}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
