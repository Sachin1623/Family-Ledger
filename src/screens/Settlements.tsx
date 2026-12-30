import React, { useState, useMemo, useEffect, useRef } from 'react';
import CategoryBadge from '../components/CategoryBadge';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { db } from '../lib/firebase';
import { collection, query, where, getDocs, doc, getDoc, deleteDoc } from 'firebase/firestore';
import { useLiveCollection, useLiveGroupDocs } from '../lib/liveCache';
import { motion, AnimatePresence } from 'motion/react';
import { clsx } from 'clsx';
import { getCurrencySymbol, currencyForCountry, guessLocationCurrency, EXPENSE_CATEGORIES, formatAmountCompact } from '../lib/constants';
import { parseLocalDate } from '../lib/dateUtils';
import { useLanguage } from '../context/LanguageContext';
import SettlementDetailModal, { SettlementDetailInfo } from '../components/SettlementDetailModal';
import ExpenseQuickView from '../components/ExpenseQuickView';
import SettleSheet from '../components/SettleSheet';
import { netBalances, simplifyDebts } from '../lib/settleMath';
import { useLook } from '../lib/look';

interface Balance {
  userId: string;
  displayName: string;
  photoURL: string;
  amount: number; // Positive means they are owed, negative means they owe
}

interface SettlementInfo {
  owerId: string;
  owerName: string;
  owerPhoto: string;
  receiverId: string;
  receiverName: string;
  receiverPhoto: string;
  amount: number;
  groupId: string;
  groupName: string;
}

export default function Settlements() {
  const { user, profile } = useAuth();
  const navigate = useNavigate();
  const { t } = useLanguage();
  const aurora = useLook() === 'aurora';
  const { groupId: urlGroupId } = useParams();
  const [searchParams] = useSearchParams();
  const [stTab, setStTab] = useState<'owe' | 'history' | 'spend'>(() => (searchParams.get('members') || searchParams.get('member') ? 'spend' : 'owe'));

  const [selectedGroupId, setSelectedGroupId] = useState<string>(urlGroupId || 'overall');
  // `/settlements/:groupId` is one route pattern — React Router reuses this component instance
  // across same-pattern navigations (e.g. a deep link from a different group's Manage Members
  // page while Settlements is already mounted), so the `useState` initializer above only fires on
  // the very first mount. This keeps `selectedGroupId` in sync on every actual param change too.
  const appliedGroupParamRef = useRef<string | undefined>(urlGroupId);
  useEffect(() => {
    if (urlGroupId === appliedGroupParamRef.current) return;
    appliedGroupParamRef.current = urlGroupId;
    setSelectedGroupId(urlGroupId || 'overall');
  }, [urlGroupId]);
  const [loading, setLoading] = useState(false);
  const [selectedSettlement, setSelectedSettlement] = useState<SettlementDetailInfo | null>(null);
  const [quickViewExpense, setQuickViewExpense] = useState<any>(null);
  // The Settle sheet (choose how much to pay back), which spend item is open, and the All / Mine / I paid chips over the list
  const [settleTarget, setSettleTarget] = useState<SettlementInfo | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [spendScope, setSpendScope] = useState<'all' | 'mine' | 'paid'>('all');

  // Fetch groups
  const [membershipsValue] = useLiveCollection(
    user ? `members:user:${user.uid}` : null,
    () => query(collection(db, 'members'), where('userId', '==', user!.uid)),
  );
  const memberships = membershipsValue?.docs.map(doc => doc.data()) || [];
  const groupIds = memberships.map((m: any) => m.groupId);

  const [groupsValue] = useLiveCollection(
    groupIds.length > 0 ? `groups:in:${groupIds.join(',')}` : null,
    () => query(collection(db, 'groups'), where('__name__', 'in', groupIds)),
  );
  const groups = groupsValue?.docs.map(doc => ({ id: doc.id, ...doc.data() })) || [] as any[];

  // Fetch expenses for EVERY group the user's in, not just currently split-enabled ones — a
  // group's `splitEnabled` toggle only controls whether NEW expenses get split going forward;
  // each expense doc carries its own `splitInfo` from whenever it was actually added, regardless
  // of the group's setting today. Gating this fetch by splitEnabled meant flipping a group's
  // splitting off silently dropped ALL of that group's real, already-split (and possibly still
  // unsettled) expenses from every balance calculation — the bug this fixes.
  const [expensesValue, expensesLoading, expensesError] = useLiveGroupDocs('expenses', groupIds);
  // A transient read failure (e.g. a momentary quota/network error) makes expensesValue
  // undefined again after an earlier successful snapshot — without this cache, balances
  // would flash correct then silently drop to zero. Keep the last good snapshot instead.
  const lastGoodExpensesRef = useRef<any[]>([]);
  if (expensesValue) {
    lastGoodExpensesRef.current = expensesValue.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  }
  const expenses = lastGoodExpensesRef.current;

  // Payments between members (the `settlements` collection): not spending, they only move the balances below.
  const [paymentsValue] = useLiveGroupDocs('settlements', groupIds);
  const lastGoodPaymentsRef = useRef<any[]>([]);
  if (paymentsValue) {
    lastGoodPaymentsRef.current = paymentsValue.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  }
  const payments = lastGoodPaymentsRef.current;

  // A group belongs in Balances (as an "Overall" contributor and as its own tab) if it's
  // CURRENTLY split-enabled, OR it has ever had a real split expense — that second clause is what
  // keeps a group's balance/settlement history visible after someone toggles splitting off.
  const splitEnabledGroups = useMemo(() => {
    const idsWithSplitHistory = new Set(
      expenses.filter((e: any) => (e.splitInfo?.splits?.length || 0) > 0).map((e: any) => e.groupId),
    );
    return groups.filter((g: any) => g.splitEnabled || idsWithSplitHistory.has(g.id));
  }, [groups, expenses]);

  const splitEnabledGroupIds = useMemo(() => {
    return splitEnabledGroups.map((g: any) => g.id);
  }, [splitEnabledGroups]);

  // Fetch all members for all groups the user is in to get names/photos
  const [allMembersValue, , allMembersError] = useLiveGroupDocs('members', groupIds);
  const lastGoodMembersRef = useRef<any>({});
  if (allMembersValue) {
    lastGoodMembersRef.current = allMembersValue.docs.reduce((acc: any, doc) => {
      const data = doc.data();
      acc[data.userId] = {
        displayName: data.displayName,
        photoURL: data.photoURL
      };
      return acc;
    }, {});
  }
  // Real members + placeholder trip participants, in one id -> {displayName, photoURL} map, so a
  // split id that belongs to a name-only participant still resolves instead of showing "Unknown".
  const allMembers = useMemo(() => {
    const merged: Record<string, { displayName: string; photoURL: string }> = { ...lastGoodMembersRef.current };
    for (const g of groups) {
      const pmap = ((g as any)?.participants || {}) as Record<string, any>;
      for (const [id, p] of Object.entries(pmap)) {
        if (p && typeof p.name === 'string' && !merged[id]) merged[id] = { displayName: p.name, photoURL: '' };
      }
    }
    return merged;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allMembersValue, groupsValue]);
  const hasStaleDataWarning = Boolean((expensesError || allMembersError) && (lastGoodExpensesRef.current.length > 0));

  const { balances, settlements, summary } = useMemo(() => {
    // Debts must never be netted across groups — a debt in one group is unrelated to a
    // debt in another (different members, possibly different currencies), so simplification
    // runs independently per group, even in the "Overall" view. Only the resulting settlement
    // lists get combined, never the raw balances.
    const relevantGroupIds = selectedGroupId === 'overall' ? splitEnabledGroupIds : [selectedGroupId];

    const settlements: SettlementInfo[] = [];
    const globalBalances: Record<string, number> = {};
    // Same "never net across groups" reasoning as the comment above applies here too — the
    // current user's own balance, bucketed by each contributing group's OWN currency code, so the
    // Overall summary cards can show "you're owed ₹100.00 + A$50.00" instead of silently adding a
    // ₹ figure to an A$ one and calling the blended result ₹150 (see the bug this fixes: the old
    // code hardcoded a single '₹' symbol over `currentBalance`, a plain sum across every group's
    // raw numbers regardless of currency).
    const userBalanceByCurrency: Record<string, number> = {};

    relevantGroupIds.forEach((gid: string) => {
      const groupExpenses = expenses.filter(e => e.groupId === gid);
      // Shared with Dashboard.tsx's GroupCard and the GroupExpenses retroactive-edit warning —
      // one netting implementation (including multi-payer expenses), not a second copy that could
      // silently drift out of sync with theirs. See settleMath.ts's own header comment.
      const groupBalances = netBalances(groupExpenses, payments.filter((p) => p.groupId === gid));
      Object.entries(groupBalances).forEach(([uid, amt]) => {
        globalBalances[uid] = (globalBalances[uid] || 0) + amt;
      });

      const userGroupBalance = groupBalances[user?.uid || ''] || 0;
      if (userGroupBalance !== 0) {
        const currencyCode = groups.find((g: any) => g.id === gid)?.currency || '';
        userBalanceByCurrency[currencyCode] = (userBalanceByCurrency[currencyCode] || 0) + userGroupBalance;
      }

      const groupName = groups.find((g: any) => g.id === gid)?.name || 'Group';
      // Same minimal-transaction matching as before, scoped to this group's members only — now
      // via the shared simplifyDebts() rather than an inline copy of the same algorithm.
      simplifyDebts(groupBalances).forEach(({ owerId, receiverId, amount }) => {
        settlements.push({
          owerId,
          owerName: allMembers[owerId]?.displayName || 'Unknown',
          owerPhoto: allMembers[owerId]?.photoURL || '',
          receiverId,
          receiverName: allMembers[receiverId]?.displayName || 'Unknown',
          receiverPhoto: allMembers[receiverId]?.photoURL || '',
          amount,
          groupId: gid,
          groupName,
        });
      });
    });

    // Per-currency only now — a single blended currentBalance (summed across every group
    // regardless of currency) is exactly the shape that produced the mislabeled-total bug this
    // fix addresses, so there's no safe single number left to derive here.
    const owedByCurrency = Object.entries(userBalanceByCurrency)
      .filter(([, amt]) => amt > 0.01)
      .map(([currencyCode, amount]) => ({ currencyCode, amount }));
    const oweByCurrency = Object.entries(userBalanceByCurrency)
      .filter(([, amt]) => amt < -0.01)
      .map(([currencyCode, amount]) => ({ currencyCode, amount: Math.abs(amount) }));

    return {
      balances: globalBalances,
      settlements,
      summary: {
        owedByCurrency,
        oweByCurrency,
      }
    };
  }, [selectedGroupId, expenses, payments, allMembers, user, splitEnabledGroupIds, groups]);

  // Only meaningful as a single figure when exactly one currency is actually in play — the
  // "Overall" balance cards below use owedByCurrency/oweByCurrency instead, precisely because
  // Overall can span groups in different currencies (this was hardcoded to '₹' here before,
  // silently mislabeling a mixed- or non-INR total as Rupees — see the fix on those cards).
  // Still correct as-is for every OTHER currencySymbol usage in this file (settlement rows, the
  // detail modal, etc.), which are all scoped to one specific group already.
  // The zero-balance placeholder ("You are owed $0.00") has no group/settlement to read a real
  // currency off at all — used to fall straight to getCurrencySymbol(undefined)'s hardcoded '$'
  // regardless of who was looking at it. Preference order: the viewer's own explicit profile
  // currency, then the currency of their explicit profile Country (a real user choice, more
  // reliable than guessing), then a last-resort device-timezone guess for the rare case neither
  // is set.
  const currencySymbol = useMemo(() => {
    if (selectedGroupId === 'overall') {
      return getCurrencySymbol(profile?.currency || currencyForCountry(profile?.country) || guessLocationCurrency());
    }
    const group = groups.find(g => g.id === selectedGroupId);
    return getCurrencySymbol(group?.currency);
  }, [selectedGroupId, groups, profile?.currency, profile?.country]);

  // The expense lines actually behind a given settlement row — any expense in that group where
  // BOTH people appear (one paid, the other is in the split), in either direction, since a net
  // debt can be built from several expenses that partly offset each other.
  const settlementTransactions = useMemo(() => {
    if (!selectedSettlement) return [];
    const { owerId, receiverId, groupId } = selectedSettlement;
    return expenses
      .filter((e: any) => {
        if (e.groupId !== groupId || !e.splitInfo?.splits) return false;
        const splitUids = new Set(e.splitInfo.splits.map((s: any) => s.userId));
        const pair = [owerId, receiverId];
        return pair.includes(e.paidBy) && splitUids.has(pair.find((uid) => uid !== e.paidBy)!);
      })
      .sort((a: any, b: any) => new Date(b.createdAt || b.date).getTime() - new Date(a.createdAt || a.date).getTime());
  }, [selectedSettlement, expenses]);

  // Paying someone back is saved as an ordinary expense that the form marks `isSettlement` (older ones are recognised by their description).
  const isSettlementExpense = (e: any) => !!e.isSettlement || /^settlement to /i.test(String(e.description || ''));

  // My balance in each group, shown on the group chips: red when I owe, green when I am owed.
  const myGroupBalances = useMemo(() => {
    const out: Record<string, number> = {};
    splitEnabledGroupIds.forEach((gid: string) => {
      out[gid] = netBalances(expenses.filter((e) => e.groupId === gid), payments.filter((p) => p.groupId === gid))[user?.uid || ''] || 0;
    });
    return out;
  }, [expenses, payments, splitEnabledGroupIds, user]);

  // One plain sentence at the top: what the person owes or is owed in this view.
  const netLine = useMemo(() => {
    const fmtc = (code: string, amt: number) => `${getCurrencySymbol(code)}${formatAmountCompact(amt, code, profile?.numberSystem)}`;
    const owe = summary.oweByCurrency.map((x) => fmtc(x.currencyCode, x.amount)).join(' + ');
    const owed = summary.owedByCurrency.map((x) => fmtc(x.currencyCode, x.amount)).join(' + ');
    if (owe && owed) return { text: `You owe ${owe} · You are owed ${owed}`, tone: 'mixed' as const };
    if (owe) return { text: `You owe ${owe}${selectedGroupId === 'overall' ? ' overall' : ''}`, tone: 'owe' as const };
    if (owed) return { text: `You are owed ${owed}${selectedGroupId === 'overall' ? ' overall' : ''}`, tone: 'owed' as const };
    return { text: 'All settled 🎉', tone: 'settled' as const };
  }, [summary, selectedGroupId, profile?.numberSystem]);

  // Payments made to settle up, newest first, for the Settlement history section (only ones that involve me).
  // Real payments, plus any older ones still saved as expenses (those are converted to payments by the migration).
  const settlementHistory = useMemo(
    () =>
      [
        ...payments.map((p) => ({ ...p, legacy: false })),
        ...expenses
          .filter((e) => isSettlementExpense(e))
          .map((e) => ({ id: e.id, groupId: e.groupId, fromUid: e.paidBy, toUid: e.settledWith || e.splitInfo?.splits?.[0]?.userId, amount: e.amount, date: e.date, createdAt: e.createdAt, addedBy: e.addedBy, legacy: true, expense: e })),
      ]
        .filter((e: any) => selectedGroupId === 'overall' || e.groupId === selectedGroupId)
        .filter((e: any) => e.fromUid === user?.uid || e.toUid === user?.uid)
        .sort((a: any, b: any) => String(b.date || '').localeCompare(String(a.date || '')) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
        .slice(0, 5),
    [expenses, payments, selectedGroupId, user],
  );

  const undoPayment = async (id: string) => {
    if (!window.confirm('Remove this payment? The amount will be owed again.')) return;
    try {
      await deleteDoc(doc(db, 'settlements', id));
    } catch {
      alert('Could not remove the payment. Only the person who recorded it or a group admin can.');
    }
  };

  const membersArray = useMemo(
    () => Object.entries(allMembers).map(([userId, m]: [string, any]) => ({ userId, ...m })),
    [allMembers],
  );

  // --- Spend Items: who's currently in view, and the "filter by person" picker ---
  // Sorted newest-first by spend date so the list (and its "10 most recent" cap) always shows
  // the most recent spend items, regardless of Firestore's unordered `in`-query return order.
  const scopedSpendExpenses = useMemo(
    () =>
      expenses
        .filter((e) => e.splitInfo && (selectedGroupId === 'overall' || e.groupId === selectedGroupId))
        .sort((a: any, b: any) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)),
    [expenses, selectedGroupId],
  );
  // Only people who actually appear in the currently-scoped list (payer or split participant) —
  // not every member of every group — so the picker never offers someone who'd just filter down
  // to zero results.
  const spendFilterCandidates = useMemo(() => {
    const ids = new Set<string>();
    scopedSpendExpenses.forEach((e: any) => {
      if (e.paidBy) ids.add(e.paidBy);
      (e.splitInfo?.splits || []).forEach((s: any) => { if (s.userId) ids.add(s.userId); });
    });
    return Array.from(ids)
      .map((id) => ({
        id,
        name: id === user?.uid ? t('common.me') : (allMembers[id]?.displayName || t('common.unknown')),
        photoURL: allMembers[id]?.photoURL || '',
      }))
      .sort((a, b) => (a.id === user?.uid ? -1 : b.id === user?.uid ? 1 : a.name.localeCompare(b.name)));
  }, [scopedSpendExpenses, allMembers, user?.uid, t]);
  const [spendUserFilter, setSpendUserFilter] = useState<Set<string>>(new Set());
  const [showSpendFilterModal, setShowSpendFilterModal] = useState(false);
  // Drop anyone no longer in view (switched group, etc.) so a stale selection can't silently
  // hide the whole list with no visible reason.
  useEffect(() => {
    setSpendUserFilter((prev) => {
      const candidateIds = new Set(spendFilterCandidates.map((c) => c.id));
      const next = new Set(Array.from(prev).filter((id) => candidateIds.has(id)));
      return next.size === prev.size ? prev : next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spendFilterCandidates]);
  const toggleSpendFilterUser = (id: string) => {
    setSpendUserFilter((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };
  // AND logic: when multiple people are selected, only show expenses that involve every one of
  // them (as payer or split participant) — not expenses that involve any one of them.
  // (the list under Spend items hides settlement payments, which have their own section, and follows the All / Mine / I paid chips)
  const filteredSpendExpenses = useMemo(() => {
    if (spendUserFilter.size === 0) return scopedSpendExpenses;
    return scopedSpendExpenses.filter((e: any) => {
      const involved = new Set<string>();
      if (e.paidBy) involved.add(e.paidBy);
      (e.splitInfo?.splits || []).forEach((s: any) => { if (s.userId) involved.add(s.userId); });
      for (const id of spendUserFilter) {
        if (!involved.has(id)) return false;
      }
      return true;
    });
  }, [scopedSpendExpenses, spendUserFilter]);

  // Deep-link from ManageGroup's "in use" block message — pre-selects this person in the Spend
  // Items filter and scrolls the section into view, so "delete blocked because of these expenses"
  // leads straight to seeing them. Ref-guarded so it only applies once per distinct `member`
  // value (this component instance is reused across same-pattern route navigations).
  //
  // Gated on `expensesValue !== undefined` rather than `!expensesLoading` — while `groupIds` is
  // still empty (memberships not yet loaded), the expenses query passed to useCollection is
  // `null`, which makes `expensesLoading` false prematurely (no query means "not loading", not
  // "loaded"). Firing on that premature false would set spendUserFilter before real data exists,
  // and the pre-existing "drop stale candidates" effect below would then immediately wipe it back
  // out against that still-empty candidate list the moment it (re-)runs.
  //
  // `members` is the multi-person form of the same thing (comma-separated uids): it's how the
  // quick view's "edit" round-trip (see `quickViewReturnTo` below) puts the person filter back after
  // the user finishes editing/deleting on the Group Expenses screen.
  const visibleSpend = useMemo(
    () =>
      filteredSpendExpenses.filter((e: any) => {
        if (isSettlementExpense(e)) return false;
        const inSplit = (e.splitInfo?.splits || []).some((x: any) => x.userId === user?.uid);
        const iPaid = e.paidBy === user?.uid || (Array.isArray(e.payers) && e.payers.some((p: any) => p.userId === user?.uid));
        if (spendScope === 'mine') return inSplit || iPaid;
        if (spendScope === 'paid') return iPaid;
        return true;
      }),
    [filteredSpendExpenses, spendScope, user],
  );

  const memberParam = searchParams.get('members') || searchParams.get('member');
  const appliedMemberParamRef = useRef<string | null>(null);
  useEffect(() => {
    if (!memberParam || memberParam === appliedMemberParamRef.current || !expensesValue) return;
    appliedMemberParamRef.current = memberParam;
    setSpendUserFilter(new Set(memberParam.split(',').filter(Boolean)));
    setStTab('spend');
    requestAnimationFrame(() => {
      document.getElementById('spend-items-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }, [memberParam, expensesValue]);

  // Where the quick view's edit/delete flow (which happens on the Group Expenses screen) sends the
  // user back to: this same screen, same group chip and same person filter, instead of dropping
  // them on the Group Expenses list.
  const quickViewReturnTo =
    `/settlements${selectedGroupId && selectedGroupId !== 'overall' ? `/${selectedGroupId}` : ''}` +
    (spendUserFilter.size > 0 ? `?members=${encodeURIComponent(Array.from(spendUserFilter).join(','))}` : '');

  if (expensesLoading) {
    return <div className="p-8 text-center text-text-muted">Loading settlements...</div>;
  }

  return (
    <div className={clsx('flex flex-col min-h-screen', aurora ? 'fl-aurora-home' : 'bg-surface')}>
      <main className="flex-1 p-4 md:p-6 max-w-2xl mx-auto w-full space-y-6 pb-36 md:pb-36">
        {hasStaleDataWarning && (
          <div className="p-3 bg-warning/10 text-warning text-xs font-bold rounded-xl border border-warning/20 text-center">
            {t('settlements.serverTrouble')}
          </div>
        )}
        <header className="space-y-3">
          <h1 className="text-2xl font-black text-primary tracking-tight">{t('settlements.title')}</h1>
          <p className={clsx('text-[15px] font-black', netLine.tone === 'owe' ? 'text-error' : netLine.tone === 'owed' ? 'text-success' : 'text-primary')}>{netLine.text}</p>

          <div className="flex gap-2 overflow-x-auto pb-2 no-scrollbar" data-tour="settlements-filter">
            <button
              onClick={() => setSelectedGroupId('overall')}
              className={clsx(
                'flex-none px-4 py-2 rounded-xl font-bold border text-xs transition-all active:scale-95 shadow-sm whitespace-nowrap',
                selectedGroupId === 'overall' ? 'bg-primary text-white border-primary' : 'bg-white text-on-surface border-border-subtle hover:bg-surface-container',
              )}
            >
              {t('settlements.overall') === 'Overall' ? 'All' : t('settlements.overall')}
            </button>
            {splitEnabledGroups.map((group) => {
              const bal = myGroupBalances[group.id] || 0;
              const sym = getCurrencySymbol(group.currency);
              return (
                <button
                  key={group.id}
                  onClick={() => setSelectedGroupId(group.id)}
                  className={clsx(
                    'flex-none px-4 py-2 rounded-xl font-bold border text-xs transition-all active:scale-95 shadow-sm whitespace-nowrap min-w-max',
                    selectedGroupId === group.id ? 'bg-primary text-white border-primary' : 'bg-white text-on-surface border-border-subtle hover:bg-surface-container',
                  )}
                >
                  {group.name}
                  {Math.abs(bal) > 0.01 && (
                    <span className={clsx('ml-1.5 font-black', selectedGroupId === group.id ? 'text-white' : bal < 0 ? 'text-error' : 'text-success')}>
                      {bal < 0 ? '−' : '+'}{sym}{formatAmountCompact(Math.abs(bal), group.currency, profile?.numberSystem)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </header>

        {/* User Balance Cards — "Overall" can span groups in different currencies (INR debt in
            one, AUD in another), so a single blended number would either be meaningless (raw sum
            of two different currencies) or mislabeled (this used to hardcode '₹' over that sum
            regardless of what currencies actually made it up). One line per currency instead —
            almost always just one line in practice, since most people's groups share a currency. */}
        {aurora && summary.owedByCurrency.length <= 1 && summary.oweByCurrency.length <= 1 && (() => {
          const owedX = summary.owedByCurrency[0];
          const oweX = summary.oweByCurrency[0];
          const code = (owedX || oweX)?.currencyCode;
          const owed = owedX?.amount || 0;
          const owe = oweX?.amount || 0;
          const total = owed + owe;
          const fmt = (n: number) => `${getCurrencySymbol(code) || currencySymbol}${formatAmountCompact(n, code, profile?.numberSystem)}`;
          return (
            <div className="bg-white rounded-3xl border border-border-subtle overflow-hidden" data-tour="settlements-summary">
              <div className="flex">
                <div className="flex-1 p-4">
                  <span className="block text-[10px] font-black text-text-muted uppercase tracking-widest">{t('settlements.youAreOwed')}</span>
                  <span className="block text-[26px] leading-tight font-black text-success">{fmt(owed)}</span>
                </div>
                <div className="w-px bg-white/10" />
                <div className="flex-1 p-4">
                  <span className="block text-[10px] font-black text-text-muted uppercase tracking-widest">{t('settlements.youOwe')}</span>
                  <span className="block text-[26px] leading-tight font-black text-error">{fmt(owe)}</span>
                </div>
              </div>
              <div className="h-1.5 flex">
                <div style={{ width: total > 0 ? `${(owed / total) * 100}%` : '50%', background: '#5EEAD4' }} />
                <div style={{ width: total > 0 ? `${(owe / total) * 100}%` : '50%', background: '#FFB38A' }} />
              </div>
            </div>
          );
        })()}
        {aurora && (
          <div className="flex rounded-2xl p-1 gap-1 bg-white/10" role="tablist">
            {([
              ['owe', `${t('settlements.whoOwesWho')} · ${settlements.length}`],
              ['history', `History · ${settlementHistory.length}`],
              ['spend', t('settlements.spendItems')],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={stTab === id}
                onClick={() => setStTab(id)}
                className={clsx('flex-1 py-2.5 rounded-xl text-[11px] font-extrabold transition-all leading-tight', stTab === id ? 'text-[#062a2a] shadow-md' : 'text-[#98A2C3]')}
                style={stTab === id ? { backgroundImage: 'linear-gradient(90deg,#5EEAD4,#38bdf8)' } : undefined}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <div className={clsx('grid grid-cols-2 gap-3', aurora && summary.owedByCurrency.length <= 1 && summary.oweByCurrency.length <= 1 && 'hidden')} data-tour="settlements-summary">
          <div className="bg-white p-4 rounded-3xl border border-border-subtle shadow-sm flex flex-col items-center">
            <span className="text-[10px] font-black text-text-muted uppercase tracking-widest mb-1">{t('settlements.youAreOwed')}</span>
            {summary.owedByCurrency.length === 0 ? (
              <span className="text-2xl font-black text-success">{currencySymbol}0.00</span>
            ) : summary.owedByCurrency.length === 1 ? (
              <span className="text-2xl font-black text-success">{getCurrencySymbol(summary.owedByCurrency[0].currencyCode)}{formatAmountCompact(summary.owedByCurrency[0].amount, summary.owedByCurrency[0].currencyCode, profile?.numberSystem)}</span>
            ) : (
              <div className="flex flex-col items-center gap-0.5">
                {summary.owedByCurrency.map(({ currencyCode, amount }) => (
                  <span key={currencyCode} className="text-base font-black text-success">{getCurrencySymbol(currencyCode)}{formatAmountCompact(amount, currencyCode, profile?.numberSystem)}</span>
                ))}
              </div>
            )}
          </div>
          <div className="bg-white p-4 rounded-3xl border border-border-subtle shadow-sm flex flex-col items-center">
            <span className="text-[10px] font-black text-text-muted uppercase tracking-widest mb-1">{t('settlements.youOwe')}</span>
            {summary.oweByCurrency.length === 0 ? (
              <span className="text-2xl font-black text-error">{currencySymbol}0.00</span>
            ) : summary.oweByCurrency.length === 1 ? (
              <span className="text-2xl font-black text-error">{getCurrencySymbol(summary.oweByCurrency[0].currencyCode)}{formatAmountCompact(summary.oweByCurrency[0].amount, summary.oweByCurrency[0].currencyCode, profile?.numberSystem)}</span>
            ) : (
              <div className="flex flex-col items-center gap-0.5">
                {summary.oweByCurrency.map(({ currencyCode, amount }) => (
                  <span key={currencyCode} className="text-base font-black text-error">{getCurrencySymbol(currencyCode)}{formatAmountCompact(amount, currencyCode, profile?.numberSystem)}</span>
                ))}
              </div>
            )}
          </div>
        </div>

        <section className={clsx('space-y-4', aurora && stTab !== 'owe' && 'hidden')} data-tour="settlements-list">
          <h2 className={clsx('text-sm font-black text-primary uppercase tracking-wider px-1', aurora && 'hidden')}>{t('settlements.whoOwesWho')}</h2>

          <div className="space-y-3">
            {settlements.length === 0 ? (
              <div className="p-8 text-center bg-white rounded-3xl border border-dashed border-border-subtle text-text-muted text-sm italic">
                {t('settlements.noActiveDebts')}
              </div>
            ) : (
              settlements.map((s, idx) => (
                <motion.div 
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: idx * 0.05 }}
                  key={`${s.groupId}-${s.owerId}-${s.receiverId}`}
                  onClick={() => setSelectedSettlement(s)}
                  className="bg-white p-4 rounded-3xl border border-border-subtle shadow-sm flex flex-wrap items-center gap-x-4 gap-y-3 transition-all active:scale-[0.98] cursor-pointer hover:bg-surface"
                >
                  <div className="relative">
                    <div className="w-10 h-10 rounded-full overflow-hidden bg-primary/10 border-2 border-white shadow-sm">
                      {s.owerPhoto ? <img src={s.owerPhoto} className="w-full h-full object-cover" /> : <div className="flex items-center justify-center h-full"><span className="material-symbols-outlined text-sm">person</span></div>}
                    </div>
                  </div>

                  <div className="flex-1 flex flex-col min-w-0">
                    <div className="flex items-center gap-1.5 leading-none mb-1">
                      <span className="text-xs font-black text-primary truncate max-w-[80px]">
                        {s.owerId === user?.uid ? t('settlements.you') : s.owerName.split(' ')[0]}
                      </span>
                      <span className="material-symbols-outlined text-sm text-text-muted">trending_flat</span>
                      <span className="text-xs font-black text-primary truncate max-w-[80px]">
                        {s.receiverId === user?.uid ? t('settlements.you') : s.receiverName.split(' ')[0]}
                      </span>
                    </div>
                    <span className="text-[10px] text-text-muted">
                      {t('settlements.owesLine', {
                        ower: s.owerId === user?.uid ? t('settlements.you') : s.owerName.split(' ')[0],
                        receiver: s.receiverId === user?.uid ? t('settlements.you') : s.receiverName.split(' ')[0],
                      })}
                    </span>
                    {selectedGroupId === 'overall' && (
                      <span className="text-[9px] font-bold text-primary/70 uppercase tracking-wide truncate mt-0.5">{s.groupName}</span>
                    )}
                  </div>

                  <div className="text-right shrink-0">
                    <div className={clsx('text-lg font-black', aurora && s.owerId === user?.uid ? 'text-error' : aurora && s.receiverId === user?.uid ? 'text-success' : 'text-primary')}>
                      {aurora && (s.owerId === user?.uid ? '−' : s.receiverId === user?.uid ? '+' : '')}
                      {selectedGroupId === 'overall' ? getCurrencySymbol(groups.find((g: any) => g.id === s.groupId)?.currency) : currencySymbol}
                      {formatAmountCompact(s.amount, selectedGroupId === 'overall' ? groups.find((g: any) => g.id === s.groupId)?.currency : undefined, profile?.numberSystem)}
                    </div>
                  </div>
                  {(s.owerId === user?.uid || s.receiverId === user?.uid) && (
                    <div className="w-full flex gap-2" onClick={(e) => e.stopPropagation()}>
                      {s.owerId === user?.uid ? (
                        <button type="button" onClick={() => setSettleTarget(s)} className="flex-1 py-2.5 rounded-xl bg-primary text-white text-xs font-black active:scale-95 transition-all">
                          {t('settlements.settle') === 'settlements.settle' ? 'Settle' : t('settlements.settle')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            const sym = getCurrencySymbol(groups.find((g: any) => g.id === s.groupId)?.currency);
                            const msg = `Hey ${s.owerName.split(' ')[0]}! Friendly reminder: you owe me ${sym}${formatAmountCompact(s.amount, undefined, profile?.numberSystem)} in "${s.groupName}" on FamilyLedger. 🙏`;
                            window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank');
                          }}
                          className="flex-1 py-2.5 rounded-xl bg-[#25D366]/15 text-[#128C4A] text-xs font-black active:scale-95 transition-all"
                        >
                          Remind
                        </button>
                      )}
                      <button type="button" onClick={() => setSelectedSettlement(s)} className="px-4 py-2.5 rounded-xl bg-surface text-text-muted text-xs font-black active:scale-95 transition-all">
                        Details
                      </button>
                    </div>
                  )}
                </motion.div>
              ))
            )}
          </div>
        </section>

        {settlementHistory.length > 0 && (
          <section className={clsx('space-y-3', aurora && stTab !== 'history' && 'hidden')}>
            <h2 className="text-sm font-black text-primary uppercase tracking-wider px-1">Settlement history</h2>
            <div className="bg-white rounded-3xl border border-border-subtle shadow-sm divide-y divide-border-subtle/60">
              {settlementHistory.map((e: any) => {
                const fromName = e.fromUid === user?.uid ? 'You' : (allMembers[e.fromUid]?.displayName || e.fromName || t('common.unknown')).split(' ')[0];
                const toName = e.toUid === user?.uid ? 'you' : (allMembers[e.toUid]?.displayName || e.toName || t('common.unknown')).split(' ')[0];
                const sym = getCurrencySymbol(groups.find((g: any) => g.id === e.groupId)?.currency);
                return (
                  <button key={e.id} type="button" onClick={() => (e.legacy ? setQuickViewExpense(e.expense) : e.addedBy === user?.uid ? undoPayment(e.id) : undefined)} className="w-full flex items-center gap-3 p-3.5 text-left active:bg-surface transition-colors">
                    <span className="w-8 h-8 rounded-full bg-success/15 text-success flex items-center justify-center shrink-0">
                      <span className="material-symbols-outlined text-[18px]">check</span>
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="block text-[13px] font-bold text-primary truncate">
                        {fromName} paid {toName} <span className="font-black">{sym}{formatAmountCompact(e.amount, undefined, profile?.numberSystem)}</span>
                      </span>
                      <span className="block text-[10px] text-text-muted">
                        {parseLocalDate(e.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} · {groups.find((g: any) => g.id === e.groupId)?.name || ''}
                      </span>
                    </span>
                    <span className="text-[11px] font-black text-primary/70">{e.legacy ? 'View' : e.addedBy === user?.uid ? 'Undo' : ''}</span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Details of items */}
        <section id="spend-items-section" className={clsx('space-y-4', aurora && stTab !== 'spend' && 'hidden')}>
          {/* Label gets a fixed 50% so the filter control always has equal room on the other
              half — `min-w-0` lets the label itself shrink instead of forcing the row to
              overflow, and the responsive text size is a second line of defense on very narrow
              screens (the label is short enough this never actually needs to kick in). */}
          <div className="flex items-center gap-2">
            <div className="w-1/2 min-w-0">
              <h2 className="text-xs sm:text-sm font-black text-primary uppercase tracking-wider px-1 leading-tight">
                {t('settlements.spendItems')}
              </h2>
            </div>
            <div className="w-1/2 min-w-0 flex justify-end">
              <button
                type="button"
                onClick={() => setShowSpendFilterModal(true)}
                disabled={spendFilterCandidates.length === 0}
                className={clsx(
                  'flex items-center gap-1 pl-2.5 pr-2 py-1.5 rounded-full border text-[10px] sm:text-[11px] font-bold min-w-0 max-w-full disabled:opacity-40 transition-all',
                  spendUserFilter.size > 0
                    ? 'bg-primary text-white border-primary'
                    : 'bg-white text-text-muted border-border-subtle hover:bg-surface',
                )}
              >
                <span className="material-symbols-outlined text-[14px] shrink-0">filter_list</span>
                <span className="truncate">
                  {spendUserFilter.size === 0 ? t('settlements.filterBySpender') : t('settlements.filteredByCount', { count: spendUserFilter.size })}
                </span>
              </button>
            </div>
          </div>
          <div className="flex gap-2">
            {([['all', 'All'], ['mine', 'Mine'], ['paid', 'I paid']] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setSpendScope(id)}
                className={clsx('px-3.5 py-1.5 rounded-full text-[11px] font-black border transition-all active:scale-95', spendScope === id ? 'bg-primary/10 text-primary border-primary/30' : 'bg-white text-text-muted border-border-subtle')}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="space-y-2">
            {visibleSpend.length === 0 ? (
              <p className="text-xs text-text-muted text-center py-6">{t('settlements.noMatchingSpendItems')}</p>
            ) : visibleSpend.slice(0, 10).map((expense) => {
              const payerName = allMembers[expense.paidBy]?.displayName || t('common.unknown');
              const payerIsMe = expense.paidBy === user?.uid;
              // what this spend means for ME: what I lent (green) or my share of it (red)
              const myShare = (expense.splitInfo?.splits || []).find((x: any) => x.userId === user?.uid)?.amount || 0;
              const iPaid = payerIsMe || (Array.isArray(expense.payers) && expense.payers.some((p: any) => p.userId === user?.uid));
              const myNet = iPaid ? Number(expense.amount) - myShare : -myShare;
              const rowCurrency = groups.find((g: any) => g.id === expense.groupId)?.currency;
              
              return (
                <div 
                  key={expense.id}
                  onClick={() => setExpandedId((cur) => (cur === expense.id ? null : expense.id))}
                  className="bg-white p-4 rounded-3xl border border-border-subtle shadow-sm flex flex-col gap-3 active:scale-[0.99] transition-all cursor-pointer"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-8 h-8 rounded-full bg-primary/5 flex items-center justify-center text-primary shrink-0">
                        <span className="text-lg">
                          <CategoryBadge id={expense.category} icon={EXPENSE_CATEGORIES.find(c => c.id === expense.category)?.icon || '🧾'} size={22} />
                        </span>
                      </div>
                      <div className="min-w-0">
                        <div className="text-xs font-black text-primary truncate">{expense.description}</div>
                        <div className="text-[9px] font-bold text-text-muted uppercase tracking-wider">{parseLocalDate(expense.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</div>
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="text-sm font-black text-primary">
                        {selectedGroupId === 'overall' ? getCurrencySymbol(groups.find(g => g.id === expense.groupId)?.currency) : currencySymbol}
                        {formatAmountCompact(expense.amount, selectedGroupId === 'overall' ? groups.find(g => g.id === expense.groupId)?.currency : undefined, profile?.numberSystem)}
                      </div>
                      <div className={clsx('text-[11px] font-black mt-0.5', myNet > 0.01 ? 'text-success' : myNet < -0.01 ? 'text-error' : 'text-text-muted')}>
                        {Math.abs(myNet) < 0.01 ? 'not in this' : `${myNet > 0 ? 'you lent ' : 'your share '}${myNet > 0 ? '+' : '−'}${getCurrencySymbol(rowCurrency)}${formatAmountCompact(Math.abs(myNet), rowCurrency, profile?.numberSystem)}`}
                      </div>
                    </div>
                  </div>

                  <div className={clsx('grid grid-cols-2 gap-4 pt-2 border-t border-border-subtle/50', expandedId !== expense.id && 'hidden')}>
                    <div className="space-y-1">
                      {/* This was labeled "Added by" but always showed expense.paidBy, not
                          expense.addedBy — a real mislabel (who paid vs. who happened to log it
                          in the app aren't necessarily the same person). Fixed to actually say
                          "Paid by," and now shows the amount too, not just the name. */}
                      <span className="text-[8px] font-black text-text-muted uppercase tracking-widest">{t('addExpense.paidBy')}</span>
                      {Array.isArray(expense.payers) && expense.payers.length > 0 ? (
                        <div className="space-y-0.5">
                          {expense.payers.map((p: any) => {
                            const name = allMembers[p.userId]?.displayName || t('common.unknown');
                            const isMe = p.userId === user?.uid;
                            return (
                              <div key={p.userId} className="flex items-center gap-1.5">
                                <div className="w-4 h-4 rounded-full overflow-hidden bg-primary/10 border border-border-subtle shrink-0">
                                  {allMembers[p.userId]?.photoURL ? (
                                    <img src={allMembers[p.userId].photoURL} className="w-full h-full object-cover" />
                                  ) : (
                                    <div className="flex items-center justify-center h-full text-[8px] font-bold">{name.slice(0, 1)}</div>
                                  )}
                                </div>
                                <span className="text-[10px] font-bold text-primary truncate">
                                  {isMe ? t('common.me') : name.split(' ')[0]}
                                  <span className="text-text-muted font-bold"> · {selectedGroupId === 'overall' ? getCurrencySymbol(groups.find(g => g.id === expense.groupId)?.currency) : currencySymbol}{formatAmountCompact(p.amount || 0, selectedGroupId === 'overall' ? groups.find(g => g.id === expense.groupId)?.currency : undefined, profile?.numberSystem)}</span>
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="flex items-center gap-1.5">
                          <div className="w-4 h-4 rounded-full overflow-hidden bg-primary/10 border border-border-subtle shrink-0">
                            {allMembers[expense.paidBy]?.photoURL ? (
                              <img src={allMembers[expense.paidBy].photoURL} className="w-full h-full object-cover" />
                            ) : (
                              <div className="flex items-center justify-center h-full text-[8px] font-bold">{payerName.slice(0, 1)}</div>
                            )}
                          </div>
                          <span className="text-[10px] font-bold text-primary truncate">
                            {payerIsMe ? t('common.me') : payerName.split(' ')[0]}
                            <span className="text-text-muted font-bold"> · {selectedGroupId === 'overall' ? getCurrencySymbol(groups.find(g => g.id === expense.groupId)?.currency) : currencySymbol}{formatAmountCompact(expense.amount, selectedGroupId === 'overall' ? groups.find(g => g.id === expense.groupId)?.currency : undefined, profile?.numberSystem)}</span>
                          </span>
                        </div>
                      )}
                    </div>
                    <div className="space-y-1">
                      <button type="button" onClick={(ev) => { ev.stopPropagation(); setQuickViewExpense(expense); }} className="float-right text-[10px] font-black text-primary underline">Open</button>
                      <span className="text-[8px] font-black text-text-muted uppercase tracking-widest">{t('addExpense.splitWith')}</span>
                      <div className="flex flex-wrap gap-1">
                        {expense.splitInfo.splits.map((s: any) => {
                          const name = allMembers[s.userId]?.displayName || t('common.unknown');
                          const isMe = s.userId === user?.uid;
                          return (
                            <div key={s.userId} className="flex items-center gap-1 bg-surface px-1.5 py-0.5 rounded-full border border-border-subtle shrink-0">
                              <span className="text-[9px] font-bold text-primary/80">{isMe ? t('common.me') : name.split(' ')[0]}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
            {visibleSpend.length > 10 && (
              <p className="text-center text-[10px] text-text-muted italic">{t('settlements.onlyShowingRecent')}</p>
            )}
          </div>
        </section>
      </main>

      {settleTarget && (
        <SettleSheet
          settlement={settleTarget}
          currencySymbol={getCurrencySymbol(groups.find((g: any) => g.id === settleTarget.groupId)?.currency)}
          onClose={() => setSettleTarget(null)}
        />
      )}

      {selectedSettlement && (
        <SettlementDetailModal
          settlement={selectedSettlement}
          currencySymbol={getCurrencySymbol(groups.find((g: any) => g.id === selectedSettlement.groupId)?.currency)}
          transactions={settlementTransactions}
          onClose={() => setSelectedSettlement(null)}
          onOpenExpense={(expense) => setQuickViewExpense(expense)}
        />
      )}

      {quickViewExpense && (
        <ExpenseQuickView
          expense={quickViewExpense}
          groupId={quickViewExpense.groupId}
          currencySymbol={getCurrencySymbol(groups.find((g: any) => g.id === quickViewExpense.groupId)?.currency)}
          payerName={allMembers[quickViewExpense.paidBy]?.displayName || t('common.unknown')}
          payerPhoto={allMembers[quickViewExpense.paidBy]?.photoURL}
          members={membersArray}
          onClose={() => setQuickViewExpense(null)}
          returnTo={quickViewReturnTo}
        />
      )}

      {showSpendFilterModal && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setShowSpendFilterModal(false)}>
          <div className="bg-white w-full max-w-sm rounded-2xl p-5 space-y-3 max-h-[85vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="text-base font-black text-primary">{t('settlements.filterSpendItemsTitle')}</h3>
              <button onClick={() => setShowSpendFilterModal(false)} className="p-1 text-text-muted hover:bg-surface rounded-full">
                <span className="material-symbols-outlined text-[18px] block">close</span>
              </button>
            </div>
            <p className="text-xs text-text-muted">{t('settlements.filterSpendItemsHint')}</p>
            <div className="space-y-1.5">
              {spendFilterCandidates.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => toggleSpendFilterUser(c.id)}
                  className={clsx(
                    'w-full flex items-center gap-2.5 p-2.5 rounded-xl border text-left transition-all',
                    spendUserFilter.has(c.id) ? 'bg-primary/5 border-primary' : 'bg-white border-border-subtle hover:bg-surface',
                  )}
                >
                  <div className="w-8 h-8 rounded-full overflow-hidden bg-primary/10 border border-border-subtle shrink-0">
                    {c.photoURL ? (
                      <img src={c.photoURL} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-xs font-bold text-primary">{c.name.slice(0, 1)}</div>
                    )}
                  </div>
                  <span className="flex-1 text-sm font-bold text-on-surface truncate">{c.name}</span>
                  <span className={clsx(
                    'w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0',
                    spendUserFilter.has(c.id) ? 'bg-primary border-primary' : 'border-border-subtle',
                  )}>
                    {spendUserFilter.has(c.id) && <span className="material-symbols-outlined text-[14px] text-white">check</span>}
                  </span>
                </button>
              ))}
            </div>
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => setSpendUserFilter(new Set())}
                disabled={spendUserFilter.size === 0}
                className="flex-1 py-2.5 border border-border-subtle text-text-muted text-xs font-bold rounded-xl disabled:opacity-40"
              >
                {t('settlements.clearFilter')}
              </button>
              <button
                type="button"
                onClick={() => setShowSpendFilterModal(false)}
                className="flex-1 py-2.5 bg-primary text-white text-xs font-bold rounded-xl"
              >
                {t('common.done')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
