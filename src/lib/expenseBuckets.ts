import { collection, doc, getDoc, increment, query, setDoc, updateDoc, where, writeBatch, getDocs } from 'firebase/firestore';
import { db } from './firebase';
import { useLiveCollection } from './liveCache';

// Expense buckets: where the money for an expense came from (a bank account, a UPI wallet, a credit card, cash). Private to the person who made them.
// Nothing to do with Goals > Accounts.
//
// How balances work (kept deliberately simple):
//  - A bucket stores one number, `balance`. Bank / UPI / cash: the money you have. Credit card: the amount spent on it so far.
//  - Adding an expense from a bucket moves that number (bank/UPI/cash go down, a card's "spent" goes up); income into a bank/UPI/cash goes up.
//  - Every movement also writes a row to `bucketEntries` (id = the expense id), which is what the log screen reads: nothing is read from the groups.
//  - Editing an amount or deleting an expense reverses the old movement and applies the new one (see adjustBucketEntry / reverseBucketEntry).
//  - "Update balance" simply sets the number to what the person says is true, and logs the difference, so any drift is one tap to fix.

export type BucketKind = 'bank' | 'upi' | 'card' | 'cash' | 'other';

export const BUCKET_KINDS: { id: BucketKind; name: string; icon: string; hint: string }[] = [
  { id: 'bank', name: 'Bank account', icon: '🏦', hint: 'Balance goes down when you spend, up with income' },
  { id: 'upi', name: 'UPI wallet', icon: '📱', hint: 'Balance goes down when you spend, up with income' },
  { id: 'card', name: 'Credit card', icon: '💳', hint: 'Tracks how much you have spent on it' },
  { id: 'cash', name: 'Cash', icon: '💵', hint: 'Balance goes down when you spend, up with income' },
  { id: 'other', name: 'Other', icon: '👛', hint: 'Balance goes down when you spend, up with income' },
];

export const kindInfo = (k: string) => BUCKET_KINDS.find((x) => x.id === k) || BUCKET_KINDS[4];

export type Bucket = {
  id: string;
  ownerUid: string;
  name: string;
  kind: BucketKind;
  balance: number; // card: spent so far
  creditLimit?: number; // card only
  currency: string;
  createdAt: string;
  updatedAt: string;
};

export type BucketEntry = {
  id: string;
  ownerUid: string;
  bucketId: string;
  bucketKind: BucketKind;
  type: 'expense' | 'income' | 'adjust' | 'payment' | 'transfer';
  amount: number;
  delta: number; // what it did to the bucket's number
  description: string;
  category?: string;
  groupId?: string;
  groupName?: string;
  expenseId?: string;
  transferId?: string; // transfer rows: both sides of one transfer share this
  date: string; // yyyy-mm-dd
  time?: string;
  month: string; // yyyy-mm
  createdAt: string;
};

// What an entry does to the bucket's number.
export function bucketDelta(kind: BucketKind | string, type: string, amount: number): number {
  const a = Math.abs(Number(amount) || 0);
  const isIncome = type === 'income';
  if (kind === 'card') return isIncome ? -a : a; // a refund lowers what is owed
  return isIncome ? a : -a;
}

export const isCard = (kind: string) => kind === 'card';
const nowIso = () => new Date().toISOString();
const monthOf = (date: string) => (typeof date === 'string' && /^\d{4}-\d{2}/.test(date) ? date.slice(0, 7) : nowIso().slice(0, 7));

// Live list of this person's buckets (one small listener, shared by every screen that asks).
export function useBuckets(uid?: string | null): { buckets: Bucket[]; loading: boolean } {
  const [snap, loading] = useLiveCollection(
    uid ? `buckets:${uid}` : null,
    () => query(collection(db, 'expenseBuckets'), where('ownerUid', '==', uid as string)),
  );
  const buckets = (snap?.docs.map((d) => ({ id: d.id, ...(d.data() as any) })) || [])
    .sort((a: any, b: any) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))) as Bucket[];
  return { buckets, loading };
}

// A month of log rows, optionally for one bucket. Two (or three) equality filters, so no extra index is needed; sorted here.
export function useBucketEntries(uid: string | null | undefined, month: string, bucketId?: string | null): { entries: BucketEntry[]; loading: boolean } {
  const [snap, loading] = useLiveCollection(
    uid ? `bucketEntries:${uid}:${month}:${bucketId || 'all'}` : null,
    () => {
      const base = [where('ownerUid', '==', uid as string), where('month', '==', month)];
      if (bucketId) base.push(where('bucketId', '==', bucketId));
      return query(collection(db, 'bucketEntries'), ...base);
    },
  );
  const entries = (snap?.docs.map((d) => ({ id: d.id, ...(d.data() as any) })) || [])
    .sort((a: any, b: any) =>
      String(b.date || '').localeCompare(String(a.date || ''))
      || String(b.time || '').localeCompare(String(a.time || ''))
      || String(b.createdAt || '').localeCompare(String(a.createdAt || ''))) as BucketEntry[];
  return { entries, loading };
}

// ----- the person's last choice on the Add screen -----
const lastKey = (uid: string) => `fl_last_bucket_${uid}`;
export const getLastBucket = (uid?: string | null): string => { try { return uid ? localStorage.getItem(lastKey(uid)) || '' : ''; } catch { return ''; } };
export const setLastBucket = (uid: string | undefined | null, id: string) => { try { if (uid) localStorage.setItem(lastKey(uid), id); } catch { /* not remembered */ } };

// ----- writes -----

// Called when an expense or income is saved from a bucket. Fire-and-forget like the other writes of the Add screen (it works offline too).
export function recordBucketEntry(args: {
  bucket: Pick<Bucket, 'id' | 'kind' | 'ownerUid'>;
  expenseId: string; groupId: string; groupName?: string;
  type: 'expense' | 'income'; amount: number; description: string; category?: string; date: string; time?: string;
}): Promise<void> {
  const { bucket } = args;
  const delta = bucketDelta(bucket.kind, args.type, args.amount);
  const batch = writeBatch(db);
  batch.set(doc(db, 'bucketEntries', args.expenseId), {
    ownerUid: bucket.ownerUid, bucketId: bucket.id, bucketKind: bucket.kind,
    type: args.type, amount: Math.abs(args.amount), delta,
    description: args.description, category: args.category || '', groupId: args.groupId, groupName: args.groupName || '', expenseId: args.expenseId,
    date: args.date, ...(args.time ? { time: args.time } : {}), month: monthOf(args.date), createdAt: nowIso(),
  });
  batch.update(doc(db, 'expenseBuckets', bucket.id), { balance: increment(delta), updatedAt: nowIso() });
  return batch.commit();
}

// An expense that came from a bucket was deleted: give the money back. Safe to call for any expense; it does nothing if there is no log row.
export async function reverseBucketEntry(expense: { id: string; bucketId?: string }): Promise<void> {
  if (!expense?.bucketId) return;
  try {
    const entryRef = doc(db, 'bucketEntries', expense.id);
    const entry = await getDoc(entryRef);
    if (!entry.exists()) return;
    const d: any = entry.data();
    const batch = writeBatch(db);
    batch.delete(entryRef);
    batch.update(doc(db, 'expenseBuckets', d.bucketId), { balance: increment(-(d.delta || 0)), updatedAt: nowIso() });
    await batch.commit();
  } catch { /* not this person's bucket, or it is gone: nothing to reverse */ }
}

// An expense that came from a bucket was edited (amount, type, description, category, date): move the balance by the difference and refresh the log row.
export async function adjustBucketEntry(expense: { id: string; bucketId?: string }, patch: Partial<{ amount: number; type: string; description: string; category: string; date: string; time: string; groupId: string; groupName: string }>): Promise<void> {
  if (!expense?.bucketId) return;
  try {
    const entryRef = doc(db, 'bucketEntries', expense.id);
    const entry = await getDoc(entryRef);
    if (!entry.exists()) return;
    const d: any = entry.data();
    const type = (patch.type as any) || d.type;
    const amount = patch.amount != null ? Math.abs(patch.amount) : d.amount;
    const delta = bucketDelta(d.bucketKind, type, amount);
    const update: any = { type, amount, delta };
    (['description', 'category', 'date', 'time', 'groupId', 'groupName'] as const).forEach((k) => { if (patch[k] != null) update[k] = patch[k]; });
    if (patch.date) update.month = monthOf(patch.date);
    const batch = writeBatch(db);
    batch.update(entryRef, update);
    if (delta !== d.delta) batch.update(doc(db, 'expenseBuckets', d.bucketId), { balance: increment(delta - (d.delta || 0)), updatedAt: nowIso() });
    await batch.commit();
  } catch { /* not this person's bucket: leave it */ }
}

export async function createBucket(b: { ownerUid: string; name: string; kind: BucketKind; balance: number; creditLimit?: number; currency: string }): Promise<string> {
  const ref = doc(collection(db, 'expenseBuckets'));
  await setDoc(ref, {
    ownerUid: b.ownerUid, name: b.name.trim().slice(0, 60), kind: b.kind, balance: b.balance, currency: b.currency,
    ...(b.kind === 'card' && b.creditLimit && b.creditLimit > 0 ? { creditLimit: b.creditLimit } : {}),
    createdAt: nowIso(), updatedAt: nowIso(),
  });
  return ref.id;
}

// Rename / change the kind, limit or currency. (Changing the balance goes through setBucketBalance so it is logged.)
export async function updateBucketDetails(id: string, patch: { name?: string; kind?: BucketKind; creditLimit?: number | null; currency?: string }) {
  const u: any = { updatedAt: nowIso() };
  if (patch.name != null) u.name = patch.name.trim().slice(0, 60);
  if (patch.kind != null) u.kind = patch.kind;
  if (patch.currency != null) u.currency = patch.currency;
  if (patch.creditLimit !== undefined) u.creditLimit = patch.creditLimit && patch.creditLimit > 0 ? patch.creditLimit : null;
  if (u.creditLimit === null) delete u.creditLimit; // never store null
  await updateDoc(doc(db, 'expenseBuckets', id), u);
}

// "Update balance": set the number to what the person says is true and log the difference.
export async function setBucketBalance(bucket: Bucket, newBalance: number, note?: string) {
  const diff = newBalance - bucket.balance;
  const batch = writeBatch(db);
  batch.update(doc(db, 'expenseBuckets', bucket.id), { balance: newBalance, updatedAt: nowIso() });
  if (diff !== 0) {
    const today = nowIso().slice(0, 10);
    batch.set(doc(collection(db, 'bucketEntries')), {
      ownerUid: bucket.ownerUid, bucketId: bucket.id, bucketKind: bucket.kind, type: 'adjust', amount: Math.abs(diff), delta: diff,
      description: note || (isCard(bucket.kind) ? 'Spent updated' : 'Balance updated'), date: today, month: today.slice(0, 7), createdAt: nowIso(),
    });
  }
  await batch.commit();
}

// Credit card: "I paid the bill" lowers what is owed by the amount paid.
export async function payCardBill(bucket: Bucket, paid: number) {
  const p = Math.max(0, paid);
  const batch = writeBatch(db);
  batch.update(doc(db, 'expenseBuckets', bucket.id), { balance: increment(-p), updatedAt: nowIso() });
  const today = nowIso().slice(0, 10);
  batch.set(doc(collection(db, 'bucketEntries')), {
    ownerUid: bucket.ownerUid, bucketId: bucket.id, bucketKind: bucket.kind, type: 'payment', amount: p, delta: -p,
    description: 'Card bill paid', date: today, month: today.slice(0, 7), createdAt: nowIso(),
  });
  await batch.commit();
}

// Move money between two of the person's own buckets (cash withdrawal, deposit, wallet top-up, card bill). Not an expense: it only changes the two
// balances and leaves a row in each bucket's log. A card can only be the destination (it lowers what is owed). Both sides are written in one batch.
export async function transferBetweenBuckets(from: Bucket, to: Bucket, amount: number, date: string, note?: string) {
  const a = Math.abs(Number(amount) || 0);
  if (!(a > 0) || from.id === to.id || isCard(from.kind) || from.currency !== to.currency) throw new Error('invalid transfer');
  const transferId = doc(collection(db, 'bucketEntries')).id;
  const batch = writeBatch(db);
  const base = { ownerUid: from.ownerUid, type: 'transfer', amount: a, transferId, date, month: monthOf(date), createdAt: nowIso() };
  const n = (note || '').trim().slice(0, 80);
  batch.update(doc(db, 'expenseBuckets', from.id), { balance: increment(-a), updatedAt: nowIso() });
  batch.update(doc(db, 'expenseBuckets', to.id), { balance: increment(isCard(to.kind) ? -a : a), updatedAt: nowIso() });
  batch.set(doc(collection(db, 'bucketEntries')), { ...base, bucketId: from.id, bucketKind: from.kind, delta: -a, description: `Transfer to ${to.name}${n ? ` · ${n}` : ''}` });
  batch.set(doc(collection(db, 'bucketEntries')), { ...base, bucketId: to.id, bucketKind: to.kind, delta: isCard(to.kind) ? -a : a, description: `${isCard(to.kind) ? 'Card bill paid from' : 'Transfer from'} ${from.name}${n ? ` · ${n}` : ''}` });
  await batch.commit();
}

// Delete the bucket and its log rows. The expenses themselves are untouched; they just no longer point at anything.
export async function deleteBucket(bucket: Pick<Bucket, 'id' | 'ownerUid'>) {
  const rows = await getDocs(query(collection(db, 'bucketEntries'), where('ownerUid', '==', bucket.ownerUid), where('bucketId', '==', bucket.id)));
  for (let i = 0; i < rows.docs.length; i += 400) {
    const batch = writeBatch(db);
    rows.docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
  const last = writeBatch(db);
  last.delete(doc(db, 'expenseBuckets', bucket.id));
  await last.commit();
}
