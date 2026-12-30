import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { collection, doc, query, setDoc, updateDoc, deleteDoc, where } from 'firebase/firestore';
import { useLiveQuery, useRememberedState } from '../lib/liveCache';
import { clsx } from 'clsx';
import { useAuth } from '../context/AuthContext';
import { useLanguage } from '../context/LanguageContext';
import { db, auth } from '../lib/firebase';
import { getCurrencySymbol, formatAmountCompact } from '../lib/constants';
import { todayLocalDateString } from '../lib/dateUtils';
import { toMinorUnits, fromMinorUnits } from '../lib/goals';
import { decryptAmount, encryptAmount, encryptText } from '../lib/fieldCrypto';
import {
  FinancialAccount, AccountType, ACCOUNT_TYPES, CompoundFrequency, COMPOUND_FREQUENCIES, COMPOUND_PERIODS_PER_YEAR, nextInterestDate,
  ContributionFrequency, CONTRIBUTION_FREQUENCIES, nextContributionDate,
  decryptAccountsList, accountUnallocatedMinor, accountAllocatedPctTotal,
} from '../lib/accounts';
import { applyAccountChange, deallocateAccountBeforeDelete, undoLatestAccountChange, notifyGoalsMet, AccountAllocationInput } from '../lib/accountAllocations';
import { shareText } from '../lib/fileShare';
import { pushModalBackHandler, popModalBackHandler } from '../lib/modalBackHandler';
import { useFriendships } from '../lib/useFriendships';
import { useFamilies } from '../lib/useFamilies';
import ImageAttachments from '../components/ImageAttachments';
import ImageLightbox from '../components/ImageLightbox';
import { useLook } from '../lib/look';

// Accounts — HDFC, ICICI-Self, ICICI-Wife, Zerodha, Groww, Coin, whatever the user actually holds
// money in. Balances change ONLY through an explicit edit here or a Transfer Funds between two of
// the user's own accounts — nothing else in the app (expenses, income, recurring anything) ever
// touches one. There is deliberately no archive/hide action: it used to exist, but hiding an
// account with no way to unhide it from the UI is a data-loss trap, not a feature — every account
// the user creates stays visible and editable for as long as it exists, UNTIL the user explicitly
// deletes it. Balances are encrypted at rest (see lib/fieldCrypto.ts) — decrypted once here into
// plain numbers right after the live Firestore snapshot arrives, same as every other screen.
//
// An account can allocate percentages of its balance across several goals at once
// (FinancialAccount.goalAllocations) — whatever isn't allocated is this account's own unallocated
// portion, shown right on its tile, NEVER pooled anywhere else. Every balance/link change here (or
// via Transfer Funds, or an accepted Scheduled Transfer in RecurringApprovals.tsx) recomputes
// every affected goal's accountAllocatedMinor in the same step, through the single mechanism in
// src/lib/accountAllocations.ts's applyAccountChange() — see its own header comment for why that's
// the only place this ever happens. Every save also writes one entry to this account's own
// financialAccounts/{id}/log subcollection — the "History" button below shows it.

// First-time guided flow through the Add Account form — same engine as CreateGroup.tsx / GoalWizard.tsx
// (progressive reveal, a glow highlight directly on the real field via the shared `.fl-tour-glow` CSS
// class, no floating tooltip card). Add-mode only (`?guide=1`, set by the header's "Test: Create Account
// Flow" button) — editing an existing account never shows this. Order matches the form's own visual
// layout top-to-bottom so progressive reveal never has to reorder anything.
const GUIDE_STEPS = ['name', 'type', 'balance', 'nominees', 'balanceAsOf', 'interest', 'contribution', 'allocate'] as const;
type GuideStepId = typeof GUIDE_STEPS[number];

export default function AccountsHub({ embedded = false, onShowGoalsHelp, viewingUid }: { embedded?: boolean; onShowGoalsHelp?: () => void; viewingUid?: string } = {}) {
  const { user, profile } = useAuth();
  const { t } = useLanguage();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  // Browsing someone else's switcher pill (see GoalsHub.tsx's switcher) — "Share My Reports" only
  // controls whether that person's pill shows up at all (see useReportsSharing.ts); it is NOT a
  // blanket access grant. This view is scoped to sharedWithMeAccounts below (owned by someone else,
  // shared with me via group or friend), filtered to just this one owner — NOT a broad
  // userId==viewingUid query, which would show accounts that were never actually shared with the
  // viewer (a real user testing this caught exactly that). Every mutation control below stays
  // hidden while viewing someone else either way.
  const isViewingOther = !!viewingUid && viewingUid !== user?.uid;

  // --- Sharing (accounts, group/friend membership + role data) --- Hoisted above the main
  // accounts query (this block used to sit much further down, only feeding its own "Shared With
  // Me" section) because `allAccounts` below now needs sharedWithMeAccounts too, to build a
  // specific shared-owner's filtered view instead of a broad userId==viewingUid query.
  const [membershipsValue] = useLiveQuery(user ? query(collection(db, 'members'), where('userId', '==', user.uid)) : null);
  const groupIds = membershipsValue?.docs.map((d) => d.data().groupId) || [];
  const cappedGroupIds = groupIds.slice(0, 30); // Firestore 'in' query cap, same as elsewhere in this app
  const [groupsValue] = useLiveQuery(groupIds.length > 0 ? query(collection(db, 'groups'), where('__name__', 'in', groupIds.slice(0, 30))) : null);
  const groups = groupsValue?.docs.map((d) => ({ id: d.id, ...(d.data() as any) })) || [];
  const { accepted: acceptedFriends, usersByUid: friendUsersByUid } = useFriendships(user?.uid);
  const { families: myFamilies, membersByFamilyId } = useFamilies(user?.uid);

  // --- Accounts shared with me (owned by someone else, visible to me via group or friend share) ---
  const [groupSharedAccountsValue] = useLiveQuery(cappedGroupIds.length > 0 ? query(collection(db, 'financialAccounts'), where('groupId', 'in', cappedGroupIds)) : null);
  const [friendSharedAccountsValue] = useLiveQuery(user ? query(collection(db, 'financialAccounts'), where('friendUids', 'array-contains', user.uid)) : null);
  const [sharedWithMeAccounts, setSharedWithMeAccounts] = useRememberedState<FinancialAccount[]>(user ? `accountsHub:shared:${user.uid}` : null, []);
  useEffect(() => {
    let cancelled = false;
    const byId = new Map<string, any>();
    groupSharedAccountsValue?.docs.forEach((d) => { if (d.data().userId !== user?.uid) byId.set(d.id, { id: d.id, ...d.data() }); });
    friendSharedAccountsValue?.docs.forEach((d) => { if (d.data().userId !== user?.uid) byId.set(d.id, { id: d.id, ...d.data() }); });
    decryptAccountsList(Array.from(byId.values())).then((decrypted) => { if (!cancelled) setSharedWithMeAccounts(decrypted); })
      .catch((err) => console.error('Failed to decrypt shared accounts:', err));
    return () => { cancelled = true; };
  }, [groupSharedAccountsValue, friendSharedAccountsValue, user?.uid]);

  const [accountsValue] = useLiveQuery(user ? query(collection(db, 'financialAccounts'), where('userId', '==', user.uid)) : null);
  const [ownAccounts, setOwnAccounts] = useRememberedState<FinancialAccount[]>(user ? `accountsHub:own:${user.uid}` : null, []);
  useEffect(() => {
    let cancelled = false;
    const raw = accountsValue?.docs.map((d) => ({ id: d.id, ...(d.data() as any) })) || [];
    decryptAccountsList(raw).then((decrypted) => { if (!cancelled) setOwnAccounts(decrypted); })
      .catch((err) => console.error('Failed to decrypt accounts:', err));
    return () => { cancelled = true; };
  }, [accountsValue]);
  const allAccounts = isViewingOther ? sharedWithMeAccounts.filter((a) => a.userId === viewingUid) : ownAccounts;
  const activeAccounts = allAccounts; // no archiving — every account the user creates stays visible
  const defaultCurrency = allAccounts[0]?.currency || 'INR';
  const aurora = useLook() === 'aurora';
  const totalMinor = activeAccounts.reduce((s, a) => s + a.currentBalanceMinor, 0);
  // Same split every account tile already shows for itself (accountUnallocatedMinor), summed
  // across every account — same "no cross-currency conversion" simplification totalMinor above
  // already accepts (this screen has never converted currencies; see defaultCurrency's own
  // comment). Allocated = whatever isn't unallocated, so the two always add back up to the total.
  const totalUnallocatedMinor = activeAccounts.reduce((s, a) => s + accountUnallocatedMinor(a), 0);
  const totalAllocatedMinor = totalMinor - totalUnallocatedMinor;

  // --- SIP contribution + interest compounding catch-up ---
  // Same reason GoalsHub's Cash Savings catch-up runs client-side on mount rather than as a server
  // cron: the server has no working decrypt path for an account's balance (see fieldCrypto.ts's
  // header comment) or the SIP/interest fields sitting alongside it, so nothing server-side can
  // compute the new balance itself. Walks every account with a due SIP contribution and/or due
  // interest compounding, folds ALL elapsed periods of BOTH into ONE balance credit + one
  // applyAccountChange() call per account (never two separate calls racing each other on the same
  // doc), advancing whichever of contributionNextDate/interestNextDate applied past today. Bounded
  // to 60 periods each so a years-forgotten account doesn't hang — through the exact same
  // applyAccountChange() every other balance change goes through, so it's logged in History like
  // anything else. Interest only auto-applies once `interestNextDate` is explicitly set (see
  // FinancialAccount.interestNextDate's doc comment in accounts.ts) — a rate saved before this
  // existed stays purely informational until the user re-saves and picks a next-credit date.
  const [autoApplyResults, setAutoApplyResults] = useState<{ name: string; kind: 'sip' | 'interest'; occurrences: number; amountMinor: number; currency: string }[]>([]);
  const [autoApplyRan, setAutoApplyRan] = useState(false);
  useEffect(() => {
    if (!user || autoApplyRan || allAccounts.length === 0) return;
    const today = todayLocalDateString();
    const due = allAccounts.filter(
      (a) =>
        (a.contributionFrequency && a.contributionNextDate && a.contributionAmountMinor != null && a.contributionNextDate <= today) ||
        (a.interestRatePct && a.compoundFrequency && a.interestNextDate && a.interestNextDate <= today),
    );
    if (due.length === 0) { setAutoApplyRan(true); return; }
    setAutoApplyRan(true);
    const actorName = profile?.displayName || user.displayName || 'Someone';
    (async () => {
      const results: { name: string; kind: 'sip' | 'interest'; occurrences: number; amountMinor: number; currency: string }[] = [];
      for (const a of due) {
        let balance = a.currentBalanceMinor;
        const notes: string[] = [];
        let nextContribDate = a.contributionNextDate;
        if (a.contributionFrequency && a.contributionNextDate && a.contributionAmountMinor != null) {
          let occurrences = 0;
          let addedMinor = 0;
          let cursor = a.contributionNextDate;
          while (cursor <= today && occurrences < 60) {
            addedMinor += a.contributionAmountMinor;
            occurrences += 1;
            cursor = nextContributionDate(cursor, a.contributionFrequency);
          }
          if (occurrences > 0) {
            balance += addedMinor;
            nextContribDate = cursor;
            notes.push(`SIP: ${occurrences} contribution(s), +${getCurrencySymbol(a.currency)}${formatAmountCompact(fromMinorUnits(addedMinor), a.currency, profile?.numberSystem)}`);
            results.push({ name: a.name, kind: 'sip', occurrences, amountMinor: addedMinor, currency: a.currency });
          }
        }
        let nextInterestDateVal = a.interestNextDate;
        if (a.interestRatePct && a.compoundFrequency && a.interestNextDate) {
          const periodRate = a.interestRatePct / 100 / COMPOUND_PERIODS_PER_YEAR[a.compoundFrequency];
          let occurrences = 0;
          let cursor = a.interestNextDate;
          const before = balance;
          while (cursor <= today && occurrences < 60) {
            balance = Math.round(balance * (1 + periodRate));
            occurrences += 1;
            cursor = nextInterestDate(cursor, a.compoundFrequency);
          }
          if (occurrences > 0) {
            nextInterestDateVal = cursor;
            const grown = balance - before;
            notes.push(`Interest: ${occurrences} period(s), +${getCurrencySymbol(a.currency)}${formatAmountCompact(fromMinorUnits(grown), a.currency, profile?.numberSystem)}`);
            results.push({ name: a.name, kind: 'interest', occurrences, amountMinor: grown, currency: a.currency });
          }
        }
        if (notes.length === 0) continue;
        try {
          await applyAccountChange(a.id, balance, a.goalAllocations || [], actorName, {
            name: a.name, type: a.type, currency: a.currency, balanceAsOf: today,
            interestRatePct: a.interestRatePct ?? null, compoundFrequency: a.compoundFrequency ?? null,
            contributionNextDate: nextContribDate ?? null,
            interestNextDate: nextInterestDateVal ?? null,
          }, { note: notes.join(' · ') });
        } catch (err) {
          console.error(`Auto-apply catch-up failed for account ${a.id}:`, err);
        }
      }
      if (results.length > 0) setAutoApplyResults(results);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid, allAccounts.length, autoApplyRan]);

  // Goals an account can allocate to — the user's own active real goals, never Cash Savings
  // itself (Accounts no longer interact with Cash Savings at all) and never someone else's shared
  // goal. Amount fields aren't decrypted here since only id/name/icon are needed for the picker.
  const [linkableGoalsValue] = useLiveQuery(user ? query(collection(db, 'goals'), where('userId', '==', user.uid), where('status', '==', 'active')) : null);
  const linkableGoals = (linkableGoalsValue?.docs.map((d) => ({ id: d.id, ...(d.data() as any) })) || []).filter((g: any) => !g.isCashHolding);

  // --- Add/edit account form ---
  const [showInfo, setShowInfo] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editingAccount, setEditingAccount] = useState<FinancialAccount | null>(null);
  // An account's own goalAllocations can reference a goal that's no longer active — most commonly
  // one that hit its target and got reserve-frozen (see accountAllocations.ts's reserve-on-
  // target-met), which never unwinds itself even once the goal later completes. Those entries
  // still hold a real % of this account (frozen money, not a leftover), but linkableGoals only
  // ever lists ACTIVE goals — without surfacing them separately here too, that % silently
  // disappeared from the editable rows below while still counting in the total, reading as an
  // unexplained "ghost" percentage the visible rows never add up to.
  const editingAllocations = editingAccount?.goalAllocations || [];
  const hiddenAllocations = editingAllocations.filter((a) => !linkableGoals.some((g: any) => g.id === a.goalId));
  const [name, setName] = useState('');
  const [type, setType] = useState<AccountType>('bank');
  const [currency, setCurrency] = useState('INR');
  const [balanceInput, setBalanceInput] = useState('');
  const [balanceAsOf, setBalanceAsOf] = useState(todayLocalDateString());
  const [allocPcts, setAllocPcts] = useState<Record<string, number>>({}); // goalId -> pct, only nonzero entries are saved
  const [interestRateInput, setInterestRateInput] = useState('');
  const [compoundFrequency, setCompoundFrequency] = useState<CompoundFrequency | ''>('');
  const [interestNextDateInput, setInterestNextDateInput] = useState('');
  const [accountNumberInput, setAccountNumberInput] = useState('');
  const [nominees, setNominees] = useState<{ name: string; pct: number }[]>([]);
  const [contributionAmountInput, setContributionAmountInput] = useState('');
  const [contributionFrequency, setContributionFrequency] = useState<ContributionFrequency | ''>('');
  const [contributionNextDateInput, setContributionNextDateInput] = useState('');
  const [shareGroupId, setShareGroupId] = useState<string | null>(null);
  const [shareFriendUids, setShareFriendUids] = useState<string[]>([]);
  const [shareGroupRole, setShareGroupRole] = useState<'view' | 'edit'>('view');
  const [shareFriendRoles, setShareFriendRoles] = useState<Record<string, 'view' | 'edit'>>({});
  const [friendSearch, setFriendSearch] = useState('');
  // Collapsed by default — most accounts either don't allocate to any goal or already have their
  // split set from a previous save, so showing every goal's % input up front just adds scroll for
  // no reason most of the time. Same "expanded opt-in" pattern used elsewhere in this app.
  const [allocSectionExpanded, setAllocSectionExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [menuAccount, setMenuAccount] = useState<FinancialAccount | null>(null); // the "..." actions sheet on an account card
  const [typePicked, setTypePicked] = useState(false); // a new account starts on the "what are you adding?" screen
  const [openOpt, setOpenOpt] = useState<string | null>(null); // which optional row is expanded

  const allocTotal: number = Object.keys(allocPcts).reduce((s: number, k: string) => s + (allocPcts[k] || 0), 0);
  const nomineeTotal: number = nominees.reduce((s, n) => s + (n.pct || 0), 0);

  const guide = searchParams.get('guide') === '1' && !editingAccount;
  // Part of the new-user onboarding chain (see OnboardingTour.tsx's 'group-explore' finish
  // handler) — `?onboarding=1` alongside `?guide=1` means "after this account is saved, continue
  // straight into the Create Goal guide" instead of just closing the form. A standalone "Add a
  // Financial Account" from the Guides menu never carries this marker, so it behaves exactly as it
  // does today.
  const onboardingChain = guide && searchParams.get('onboarding') === '1';
  const [guideStepIndex, setGuideStepIndex] = useState(0);
  const currentGuideStep: GuideStepId | null = guide && guideStepIndex < GUIDE_STEPS.length ? GUIDE_STEPS[guideStepIndex] : null;
  const guideDone = !guide || guideStepIndex >= GUIDE_STEPS.length;
  const guideReached = (step: GuideStepId) => !guide || GUIDE_STEPS.indexOf(step) <= guideStepIndex;
  const guideActive = (step: GuideStepId) => currentGuideStep === step;
  const goToNextGuideStep = () => setGuideStepIndex((i) => Math.min(i + 1, GUIDE_STEPS.length));
  const skipGuide = () => setGuideStepIndex(GUIDE_STEPS.length);
  const stepBadge = (step: GuideStepId) =>
    guideActive(step) && (
      <div className="flex items-center justify-between">
        <span className="text-[9px] font-black text-primary uppercase tracking-wider">
          Step {GUIDE_STEPS.indexOf(step) + 1} of {GUIDE_STEPS.length}
        </span>
        <button type="button" onClick={skipGuide} className="text-[9px] font-bold text-text-muted hover:text-primary">
          Skip guide
        </button>
      </div>
    );
  const guideWrapClass = (step: GuideStepId) =>
    clsx(guideActive(step) && 'fl-tour-glow ring-2 ring-primary/70 rounded-2xl p-3 -m-3 bg-primary/5');
  // The new layout (type cards, then name + balance, then optional rows) applies everywhere except the guided first-time tour, which keeps its
  // step-by-step stacked form. Optional rows are plain blocks kept mounted and hidden with CSS, so typed values are never lost when a row closes.
  const fresh = !guide;
  const optHidden = (id: string) => fresh && openOpt !== id;
  const optHeader = (id: string, order: string, icon: string, title: string, summary: string) => fresh && (
    <button
      type="button" onClick={() => setOpenOpt(openOpt === id ? null : id)} aria-expanded={openOpt === id}
      className={clsx('w-full flex items-center gap-3 bg-white border border-border-subtle rounded-2xl px-3.5 py-3 text-left active:scale-[0.99] transition-transform', order)}
    >
      <span className="w-9 h-9 rounded-xl bg-surface flex items-center justify-center text-lg shrink-0">{icon}</span>
      <span className="flex-1 min-w-0">
        <span className="block text-sm font-bold text-primary truncate">{title}</span>
        <span className="block text-[11.5px] text-text-muted truncate">{summary}</span>
      </span>
      <span className={clsx('material-symbols-outlined text-text-muted transition-transform', openOpt === id && 'rotate-180')}>expand_more</span>
    </button>
  );
  // The "allocate" step only has content when the account has goals it could allocate into — skip
  // straight past it (rather than showing a step with nothing to act on) when there are none.
  useEffect(() => {
    if (guide && currentGuideStep === 'allocate' && linkableGoals.length === 0 && hiddenAllocations.length === 0) {
      goToNextGuideStep();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guide, currentGuideStep, linkableGoals.length, hiddenAllocations.length]);

  // --- Share With helpers — same shape as GoalWizard.tsx's own (group + family toggle + friend
  // search/toggle, each with a 'view'/'edit' role) ---
  const isFamilyFullySelected = (familyId: string) => {
    const members = membersByFamilyId.get(familyId) || [];
    return members.length > 0 && members.every((m) => shareFriendUids.includes(m.userId));
  };
  const toggleFamily = (familyId: string) => {
    const memberUids = (membersByFamilyId.get(familyId) || []).map((m) => m.userId);
    const allSelected = isFamilyFullySelected(familyId);
    setShareFriendUids((prev) => (allSelected ? prev.filter((u) => !memberUids.includes(u)) : Array.from(new Set([...prev, ...memberUids]))));
  };
  const toggleFriend = (uid: string) => {
    setShareFriendUids((prev) => (prev.includes(uid) ? prev.filter((u) => u !== uid) : [...prev, uid]));
  };
  const setFriendRole = (uid: string, role: 'view' | 'edit') => {
    setShareFriendRoles((prev) => ({ ...prev, [uid]: role }));
  };
  const buildFriendRoles = (): Record<string, 'view' | 'edit'> =>
    Object.fromEntries(shareFriendUids.map((uid) => [uid, shareFriendRoles[uid] || 'view']));
  const filteredFriends = acceptedFriends.filter(({ friendUid }) => {
    if (!friendSearch.trim()) return true;
    const fname = friendUsersByUid.get(friendUid)?.displayName || '';
    return fname.toLowerCase().includes(friendSearch.trim().toLowerCase());
  });

  // A non-owner's effective role for a given account — friendUids takes precedence when the
  // viewer is individually listed; otherwise their access came through the shared group, so
  // groupRole applies. Missing role defaults to 'view' here (unlike goals' 'edit' default — see
  // accounts.ts's doc comment: there's no pre-existing account-sharing data to stay compatible
  // with, so the safer default applies from day one).
  const canEditAccount = (a: FinancialAccount): boolean => {
    if (!user) return false;
    if (a.userId === user.uid) return true;
    if (a.friendUids?.includes(user.uid)) return (a.friendRoles?.[user.uid] || 'view') === 'edit';
    return (a.groupRole || 'view') === 'edit';
  };

  const openAdd = () => {
    setEditingAccount(null);
    setName('');
    setType('bank');
    setCurrency(defaultCurrency);
    setBalanceInput('');
    setBalanceAsOf(todayLocalDateString());
    setAllocPcts({});
    setInterestRateInput('');
    setCompoundFrequency('');
    setInterestNextDateInput('');
    setAccountNumberInput('');
    setNominees([]);
    setContributionAmountInput('');
    setContributionFrequency('');
    setContributionNextDateInput('');
    setShareGroupId(null);
    setShareFriendUids([]);
    setShareGroupRole('view');
    setShareFriendRoles({});
    setAllocSectionExpanded(false);
    setFormError(null);
    setGuideStepIndex(0);
    setTypePicked(false);
    setOpenOpt(null);
    setShowForm(true);
  };
  const openEdit = (a: FinancialAccount) => {
    setEditingAccount(a);
    setName(a.name);
    setType(a.type);
    setCurrency(a.currency);
    setBalanceInput(String(fromMinorUnits(a.currentBalanceMinor)));
    setBalanceAsOf(a.balanceAsOf || a.updatedAt?.slice(0, 10) || todayLocalDateString());
    setAllocPcts(Object.fromEntries((a.goalAllocations || []).map((g) => [g.goalId, g.pct])));
    setInterestRateInput(a.interestRatePct != null ? String(a.interestRatePct) : '');
    setCompoundFrequency(a.compoundFrequency || '');
    setInterestNextDateInput(a.interestNextDate || '');
    setAccountNumberInput(a.accountNumber || '');
    setNominees(a.nominees || []);
    setContributionAmountInput(a.contributionAmountMinor != null ? String(fromMinorUnits(a.contributionAmountMinor)) : '');
    setContributionFrequency(a.contributionFrequency || '');
    setContributionNextDateInput(a.contributionNextDate || '');
    setShareGroupId(a.groupId || null);
    setShareFriendUids(a.friendUids || []);
    setShareGroupRole(a.groupRole || 'view');
    setShareFriendRoles(a.friendRoles || {});
    setAllocSectionExpanded(false);
    setFormError(null);
    setTypePicked(true);
    setOpenOpt(null);
    setShowForm(true);
  };

  // Android/gesture back button used to fall straight through this modal to the accounts route's
  // own logical parent (Dashboard) — see modalBackHandler.ts's header comment for why. Pushing a
  // close handler while the form is open makes back just close the form and land back on Accounts,
  // matching the new on-screen X button below.
  useEffect(() => {
    if (!showForm) return;
    const handler = () => setShowForm(false);
    pushModalBackHandler(handler);
    return () => popModalBackHandler(handler);
  }, [showForm]);

  // --- View Account (read-only) ---
  // Opening an account — via the deep link below, or tapping its row in the list — lands here
  // first, not straight into the editable form: a read-only summary with an explicit Edit action,
  // so a quick "what's in this account" glance never risks an accidental field change.
  // Tapping an account now navigates to its own detail screen (AccountDetail.tsx) instead of
  // opening an inline card — same as tapping a goal. `?from=accounts` (only when embedded inside
  // GoalsHub's Accounts tab) makes the detail screen's back arrow return to that tab.
  const openView = (a: FinancialAccount) => navigate(`/goals/accounts/${a.id}${embedded ? '?from=accounts' : ''}`);

  // Deep-link `?open=<accountId>` (e.g. from GoalDetail's "Where this comes from" list) — forwards
  // straight to that account's detail screen. `replace` so it doesn't leave the `?open=` URL in
  // history to bounce back to. Reactive on the param value (not a mount-only `[]` effect) since
  // React Router reuses this instance across query-only changes — see
  // feedback_mount_only_query_param_effects.
  const openAccountParam = searchParams.get('open');
  const openedParamRef = useRef<string | null>(null);
  useEffect(() => {
    if (!openAccountParam || openAccountParam === openedParamRef.current) return;
    openedParamRef.current = openAccountParam;
    navigate(`/goals/accounts/${openAccountParam}${embedded ? '?from=accounts' : ''}`, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openAccountParam]);

  // Deep-links from AccountDetail's action buttons — it isn't self-contained for Edit-details /
  // Transfer / Share / Delete (those modals live here, shared with the Add flow), so it bounces
  // back with a param and we open the right modal once. Same reactive, ref-guarded pattern.
  const editAccountParam = searchParams.get('edit');
  const shareAccountParam = searchParams.get('share');
  const deleteAccountParam = searchParams.get('delete');
  const transferParam = searchParams.get('transfer');
  const openedActionRef = useRef<string | null>(null);
  useEffect(() => {
    const key = `${editAccountParam || ''}|${shareAccountParam || ''}|${deleteAccountParam || ''}|${transferParam || ''}`;
    if (key === '|||' || key === openedActionRef.current) return;
    if (transferParam) { openedActionRef.current = key; openTransfer(); return; }
    const id = editAccountParam || shareAccountParam || deleteAccountParam;
    const match = allAccounts.find((a) => a.id === id) || sharedWithMeAccounts.find((a) => a.id === id);
    if (!match) return; // still loading
    openedActionRef.current = key;
    if (editAccountParam) openEdit(match);
    else if (shareAccountParam) openShare(match);
    else if (deleteAccountParam) setDeletingAccount(match);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editAccountParam, shareAccountParam, deleteAccountParam, transferParam, allAccounts, sharedWithMeAccounts]);

  // Deep-link from the global "New Account" FAB (Navigation.tsx — shown in place of "Add Expense"
  // while on the Accounts tab within Goals) — auto-opens the Add Account form once. Same reactive,
  // ref-guarded pattern as openAccountParam above, for the identical reason (never a mount-only
  // effect on a route React Router reuses across repeat visits).
  const openAddParam = searchParams.get('openAdd');
  const openedAddRef = useRef<string | null>(null);
  useEffect(() => {
    if (!openAddParam) { openedAddRef.current = null; return; }
    if (openAddParam === openedAddRef.current) return;
    openedAddRef.current = openAddParam;
    openAdd();
    // Consume the param: left in the URL, the floating "Add Account" button navigates to the very same address, nothing changes, and the form never reopens
    // after being closed until the user leaves the tab and comes back.
    setSearchParams((prev) => { const next = new URLSearchParams(prev); next.delete('openAdd'); return next; }, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openAddParam]);

  const handleSaveAccount = async () => {
    if (!user || saving) return;
    const trimmed = name.trim();
    if (!trimmed) { setFormError(t('accounts.nameRequired')); return; }
    const clash = allAccounts.find((a) => a.id !== editingAccount?.id && a.name.trim().toLowerCase() === trimmed.toLowerCase());
    if (clash) { setFormError(t('accounts.nameTaken')); return; }
    const balanceMinor = toMinorUnits(parseFloat(balanceInput || '0'));
    if (!Number.isFinite(balanceMinor)) { setFormError(t('accounts.enterValidBalance')); return; }
    if (allocTotal > 100) { setFormError(t('accounts.allocationOver100')); return; }
    let interestRatePct: number | null = null;
    if (interestRateInput.trim() !== '') {
      interestRatePct = parseFloat(interestRateInput);
      if (!Number.isFinite(interestRatePct) || interestRatePct < 0) { setFormError(t('accounts.enterValidInterestRate')); return; }
    }
    // Auto-crediting interest needs both a compounding frequency AND a next-credit date — a rate
    // with no frequency has nothing to compound on, and a frequency with no date has nothing to
    // start the schedule from. Entering just a rate (no frequency picked) stays purely
    // informational, exactly as before — same as leaving contributionNextDate unset for SIP.
    if (interestRatePct != null && interestRatePct > 0 && compoundFrequency && !interestNextDateInput) {
      setFormError(t('accounts.chooseInterestDate'));
      return;
    }
    // Nominees: a single nominee needs no split — always saved as 100% regardless of whatever
    // value the (hidden) pct field happens to hold. Two or more must add up to exactly 100, or
    // "40% to each of two people" silently leaves 20% of the account unaccounted for.
    const cleanedNominees = nominees.map((n) => ({ name: n.name.trim(), pct: n.pct })).filter((n) => n.name.length > 0);
    if (cleanedNominees.some((n) => !n.name)) { setFormError(t('accounts.nomineeNameRequired')); return; }
    if (cleanedNominees.length === 1) cleanedNominees[0] = { ...cleanedNominees[0], pct: 100 };
    if (cleanedNominees.length > 1 && cleanedNominees.reduce((s, n) => s + (n.pct || 0), 0) !== 100) {
      setFormError(t('accounts.nomineeAllocationNot100'));
      return;
    }
    // Contribution / SIP: amount + frequency + next date are all-or-nothing — a frequency with no
    // amount (or vice versa) has nothing sensible to apply.
    let contributionAmountMinorPlain: number | null = null;
    if (contributionFrequency) {
      contributionAmountMinorPlain = toMinorUnits(parseFloat(contributionAmountInput || '0'));
      if (!Number.isFinite(contributionAmountMinorPlain) || contributionAmountMinorPlain <= 0) { setFormError(t('accounts.enterValidContributionAmount')); return; }
      if (!contributionNextDateInput) { setFormError(t('accounts.chooseContributionDate')); return; }
    }
    setSaving(true);
    try {
      const actorName = profile?.displayName || user.displayName || 'Someone';
      const nowIso = new Date().toISOString();
      const asOf = balanceAsOf || todayLocalDateString();
      // A hidden (no-longer-active) allocation's real name has to come from the account's own
      // existing entry, not linkableGoals (which never lists it) — falling back to the raw goalId
      // would silently overwrite that goal's stored name with its own ID on this save.
      const newAllocations: AccountAllocationInput[] = Object.keys(allocPcts)
        .filter((goalId) => (allocPcts[goalId] || 0) > 0)
        .map((goalId) => ({
          goalId,
          goalName: linkableGoals.find((g: any) => g.id === goalId)?.name
            || editingAllocations.find((a) => a.goalId === goalId)?.goalName
            || goalId,
          pct: allocPcts[goalId],
        }));
      let accountId: string;
      if (editingAccount) {
        accountId = editingAccount.id;
      } else {
        // Two-phase write: the crypto/key endpoint authorizes an 'account' scope by reading
        // financialAccounts/{id} and checking its userId — which doesn't exist yet for a
        // brand-new account. Create the doc first with harmless plaintext-zero placeholders
        // (establishing ownership, satisfying isValidAccount), then applyAccountChange below
        // does the real balance/allocation write.
        const ref = doc(collection(db, 'financialAccounts'));
        await setDoc(ref, {
          userId: user.uid, name: trimmed, type, currency, currentBalanceMinor: 0, balanceAsOf: asOf,
          goalAllocations: [], allocatedGoalIds: [], interestRatePct, compoundFrequency: compoundFrequency || null,
          groupId: shareGroupId, groupRole: shareGroupId ? shareGroupRole : null,
          friendUids: shareFriendUids, friendRoles: buildFriendRoles(),
          archived: false, createdAt: nowIso, updatedAt: nowIso,
        });
        accountId = ref.id;
      }
      // accountNumber/contributionAmountMinor are ciphertext by the time they reach `fields` —
      // applyAccountChange writes AccountEditableFields straight through, it doesn't encrypt
      // anything in there itself (only the balance arg it's given directly). Encrypted here, now
      // that accountId is known either way.
      const [encAccountNumber, encContributionAmount] = await Promise.all([
        accountNumberInput.trim() ? encryptText('account', accountId, accountNumberInput.trim()) : Promise.resolve(null),
        contributionAmountMinorPlain != null ? encryptAmount('account', accountId, contributionAmountMinorPlain) : Promise.resolve(null),
      ]);
      // A shared EDITOR's save must never touch sharing settings — firestore.rules restricts a
      // non-owner's allowed fields to exactly the ones below, excluding groupId/groupRole/
      // friendUids/friendRoles, so only the owner's own save ever changes who this is shared with.
      const isOwnerSave = !editingAccount || editingAccount.userId === user.uid;
      const fields = {
        name: trimmed, type, currency, balanceAsOf: asOf, interestRatePct, compoundFrequency: compoundFrequency || null,
        accountNumber: encAccountNumber, nominees: cleanedNominees,
        contributionAmountMinor: encContributionAmount,
        contributionFrequency: contributionFrequency || null,
        contributionNextDate: contributionFrequency ? contributionNextDateInput : null,
        interestNextDate: interestRatePct != null && interestRatePct > 0 && compoundFrequency ? interestNextDateInput : null,
        ...(isOwnerSave ? { groupId: shareGroupId, groupRole: shareGroupId ? shareGroupRole : null, friendUids: shareFriendUids, friendRoles: buildFriendRoles() } : {}),
      };
      const { justCompletedGoals } = await applyAccountChange(accountId, balanceMinor, newAllocations, actorName, fields);
      notifyGoalsMet(justCompletedGoals);
      // Only the newly-added friends get notified — re-saving with the same share list (or a
      // shared editor's own save, which never touches sharing at all) shouldn't re-notify anyone.
      if (isOwnerSave) {
        const previouslyShared = new Set(editingAccount?.friendUids || []);
        const newlyAdded = shareFriendUids.filter((uid) => !previouslyShared.has(uid));
        if (newlyAdded.length > 0) {
          auth.currentUser
            ?.getIdToken()
            .then((idToken) =>
              fetch('/api/health/notify-glucose-shared', {
                method: 'POST',
                headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ friendUids: newlyAdded, readingLabel: trimmed, kind: 'account', actorName }),
              }),
            )
            .catch((err) => console.error('notify account-shared failed:', err));
        }
      }
      setShowForm(false);
      if (onboardingChain) {
        navigate('/goals/new?guide=1&onboarding=1');
      }
    } catch (err) {
      console.error('Failed to save account:', err);
      setFormError(t('goals.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  // --- Delete account ---
  const [deletingAccount, setDeletingAccount] = useState<FinancialAccount | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const handleDeleteAccount = async () => {
    if (!deletingAccount || !user || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const actorName = profile?.displayName || user.displayName || 'Someone';
      // Credits back down any goal this account was allocating to BEFORE the doc is gone, so
      // deleting an account never leaves stale money sitting on a goal with nothing to explain it.
      await deallocateAccountBeforeDelete(deletingAccount.id, actorName);
      await deleteDoc(doc(db, 'financialAccounts', deletingAccount.id));
      setDeletingAccount(null);
    } catch (err) {
      console.error('Failed to delete account:', err);
      setDeleteError(t('goals.saveFailed'));
    } finally {
      setDeleting(false);
    }
  };

  // --- Transfer funds between two of the user's own accounts ---
  const [showTransfer, setShowTransfer] = useState(false);
  const [transferFrom, setTransferFrom] = useState('');
  const [transferTo, setTransferTo] = useState('');
  const [transferAmountInput, setTransferAmountInput] = useState('');
  const [transferDate, setTransferDate] = useState(todayLocalDateString());
  const [transferProofImages, setTransferProofImages] = useState<string[]>([]);
  const [transferring, setTransferring] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);

  const openTransfer = () => {
    const from = activeAccounts[0]?.id || '';
    setTransferFrom(from);
    setTransferTo(activeAccounts.find((a) => a.id !== from)?.id || '');
    setTransferAmountInput('');
    setTransferDate(todayLocalDateString());
    setTransferProofImages([]);
    setTransferError(null);
    setShowTransfer(true);
  };

  const handleTransfer = async () => {
    if (!user || transferring) return;
    if (!transferFrom || !transferTo || transferFrom === transferTo) { setTransferError(t('accounts.chooseTwoDifferentAccounts')); return; }
    const amountMinor = toMinorUnits(parseFloat(transferAmountInput || '0'));
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) { setTransferError(t('accounts.enterValidBalance')); return; }
    const fromAcc = activeAccounts.find((a) => a.id === transferFrom);
    const toAcc = activeAccounts.find((a) => a.id === transferTo);
    if (!fromAcc || !toAcc) { setTransferError(t('accounts.enterValidBalance')); return; }
    setTransferring(true);
    setTransferError(null);
    try {
      const actorName = profile?.displayName || user.displayName || 'Someone';
      const asOf = transferDate || todayLocalDateString();
      // Each leg recomputes that account's own goal allocations against its new balance in the
      // same step — same mechanism as any other balance edit (point 3 of the rework). Both legs
      // get the same proof photo(s), visible later in either account's own History.
      const [fromResult, toResult] = await Promise.all([
        applyAccountChange(transferFrom, fromAcc.currentBalanceMinor - amountMinor, fromAcc.goalAllocations || [], actorName, {
          name: fromAcc.name, type: fromAcc.type, currency: fromAcc.currency, balanceAsOf: asOf,
          interestRatePct: fromAcc.interestRatePct ?? null, compoundFrequency: fromAcc.compoundFrequency ?? null,
        }, { images: transferProofImages }),
        applyAccountChange(transferTo, toAcc.currentBalanceMinor + amountMinor, toAcc.goalAllocations || [], actorName, {
          name: toAcc.name, type: toAcc.type, currency: toAcc.currency, balanceAsOf: asOf,
          interestRatePct: toAcc.interestRatePct ?? null, compoundFrequency: toAcc.compoundFrequency ?? null,
        }, { images: transferProofImages }),
      ]);
      notifyGoalsMet([...fromResult.justCompletedGoals, ...toResult.justCompletedGoals]);
      setShowTransfer(false);
    } catch (err) {
      console.error('Failed to transfer funds:', err);
      setTransferError(t('goals.saveFailed'));
    } finally {
      setTransferring(false);
    }
  };

  // --- Account history modal ---
  const [historyAccount, setHistoryAccount] = useState<FinancialAccount | null>(null);
  const [historyLightbox, setHistoryLightbox] = useState<string | null>(null);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);
  useEffect(() => { setConfirmUndo(false); setUndoError(null); }, [historyAccount]);

  const handleUndoLatest = async () => {
    if (!historyAccount || undoBusy) return;
    setUndoBusy(true);
    setUndoError(null);
    try {
      const actorName = profile?.displayName || user?.displayName || 'Someone';
      await undoLatestAccountChange(historyAccount.id, actorName);
      setConfirmUndo(false);
      setHistoryAccount(null); // re-open shows the fresh state; the live snapshot repaints the tile
    } catch (err: any) {
      console.error('Failed to undo latest account change:', err);
      setUndoError(err?.message === 'stale' ? t('accounts.undoStale') : t('accounts.undoFailed'));
    } finally {
      setUndoBusy(false);
    }
  };
  const [logValue] = useLiveQuery(historyAccount ? collection(db, 'financialAccounts', historyAccount.id, 'log') : null);
  const [logEntries, setLogEntries] = useState<any[]>([]);
  useEffect(() => {
    let cancelled = false;
    if (!historyAccount) { setLogEntries([]); return; }
    const raw = (logValue?.docs.map((d) => ({ id: d.id, ...(d.data() as any) })) || [])
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    Promise.all(raw.map(async (e) => ({
      ...e,
      balanceBeforeMinor: await decryptAmount('account', historyAccount.id, e.balanceBeforeMinor),
      balanceAfterMinor: await decryptAmount('account', historyAccount.id, e.balanceAfterMinor),
      allocationChanges: await Promise.all((e.allocationChanges || []).map(async (c: any) => ({
        ...c,
        beforeAmountMinor: await decryptAmount('account', historyAccount.id, c.beforeAmountMinor),
        afterAmountMinor: await decryptAmount('account', historyAccount.id, c.afterAmountMinor),
      }))),
    }))).then((decrypted) => { if (!cancelled) setLogEntries(decrypted); })
      .catch((err) => console.error('Failed to decrypt account history:', err));
    return () => { cancelled = true; };
  }, [logValue, historyAccount]);

  // --- Reveal/mask account number on the tile ---
  // Already-decrypted in memory (decryptAccountsList runs on every load, same as balance) — this
  // is purely a display toggle, not a re-fetch, so there's no extra network round-trip per reveal.
  const [revealedAccountIds, setRevealedAccountIds] = useState<Set<string>>(new Set());
  const toggleRevealAccountNumber = (id: string) =>
    setRevealedAccountIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  const maskAccountNumber = (num: string) => (num.length <= 4 ? num : `••••${num.slice(-4)}`);

  // --- Share account details ---
  const [shareAccount, setShareAccount] = useState<FinancialAccount | null>(null);
  const [shareIncludeNumber, setShareIncludeNumber] = useState(false);
  const [shareIncludeBalance, setShareIncludeBalance] = useState(true);
  const [shareResult, setShareResult] = useState<string | null>(null);

  const openShare = (a: FinancialAccount) => {
    setShareAccount(a);
    setShareIncludeNumber(false); // default OFF — a full account number is the most sensitive
    // field on this screen, sharing it should be a deliberate opt-in, not a pre-ticked default
    setShareIncludeBalance(true);
    setShareResult(null);
  };
  const shareText_ = (a: FinancialAccount) => {
    const lines = [`${a.name} (${t(`accounts.type.${a.type}`)})`];
    if (a.accountNumber) {
      lines.push(`${t('accounts.accountNumber')}: ${shareIncludeNumber ? a.accountNumber : maskAccountNumber(a.accountNumber)}`);
    }
    if (shareIncludeBalance) {
      lines.push(`${t('accounts.balance')}: ${getCurrencySymbol(a.currency)}${formatAmountCompact(fromMinorUnits(a.currentBalanceMinor), a.currency, profile?.numberSystem)} (${t('accounts.asOf', { date: new Date(a.balanceAsOf || a.updatedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) })})`);
    }
    if ((a.nominees || []).length > 0) {
      lines.push(`${t('accounts.nominees')}: ${a.nominees!.map((n) => (a.nominees!.length > 1 ? `${n.name} (${n.pct}%)` : n.name)).join(', ')}`);
    }
    return lines.join('\n');
  };
  const handleShare = async () => {
    if (!shareAccount) return;
    const outcome = await shareText(shareAccount.name, shareText_(shareAccount));
    if (outcome === 'copied') setShareResult(t('accounts.copiedToClipboard'));
    else if (outcome === 'shared') setShareAccount(null);
  };

  return (
    <div className={embedded ? 'space-y-5' : 'p-4 md:p-8 max-w-lg mx-auto space-y-5 pb-32 md:pb-32'}>
      {!embedded && (
        <div className="flex items-center justify-between">
          <h1 className="text-xl font-bold text-primary">{t('accounts.title')}</h1>
          <button onClick={() => navigate(-1)} className="p-2 text-text-muted hover:bg-surface rounded-full">
            <span className="material-symbols-outlined text-[20px] block">close</span>
          </button>
        </div>
      )}

      {/* Two distinct help topics (this account-privacy explainer, plus GoalsHub's own
          "what are accounts for" workflow explainer when embedded there) — icon-only and
          right-aligned rather than the full-width labeled rows this used to be, since together
          they were costing two whole lines before any real content showed. */}
      <div className="flex items-center justify-end gap-1">
        {onShowGoalsHelp && (
          <button type="button" onClick={onShowGoalsHelp} className="p-1.5 text-primary hover:bg-primary/10 rounded-full" aria-label={t('goals.accountsHelpTitle')} title={t('goals.accountsHelpTitle')}>
            <span className="material-symbols-outlined text-[18px] block">help</span>
          </button>
        )}
        <button type="button" onClick={() => setShowInfo(true)} className="p-1.5 text-primary hover:bg-primary/10 rounded-full" aria-label={t('accounts.whyWeAsk')} title={t('accounts.whyWeAsk')}>
          <span className="material-symbols-outlined text-[18px] block">info</span>
        </button>
      </div>

      {autoApplyResults.length > 0 && (
        <div className="bg-success/10 border border-success/30 rounded-xl p-3 space-y-1">
          <p className="text-xs font-black text-success flex items-center gap-1.5">
            <span className="material-symbols-outlined text-[16px]">autorenew</span>
            {t('accounts.autoApplyCatchUpTitle')}
          </p>
          {autoApplyResults.map((r, i) => (
            <p key={`${r.name}-${r.kind}-${i}`} className="text-[11px] text-on-surface">
              {t(r.kind === 'sip' ? 'accounts.sipCatchUpLine' : 'accounts.interestCatchUpLine', { name: r.name, count: r.occurrences, amount: `${getCurrencySymbol(r.currency)}${formatAmountCompact(fromMinorUnits(r.amountMinor), r.currency, profile?.numberSystem)}` })}
            </p>
          ))}
          <button type="button" onClick={() => setAutoApplyResults([])} className="text-[10px] font-bold text-success underline">{t('common.dismiss')}</button>
        </div>
      )}

      {aurora ? (
        <div className="bg-white rounded-3xl border border-border-subtle p-5">
          <p className="text-[10px] font-extrabold tracking-[0.12em] uppercase text-text-muted">{t('accounts.totalAcrossAccounts')}</p>
          <p className="text-[34px] leading-tight font-extrabold mt-1 fl-acc-total">{getCurrencySymbol(defaultCurrency)}{formatAmountCompact(fromMinorUnits(totalMinor), defaultCurrency, profile?.numberSystem)}</p>
          {activeAccounts.length > 0 && totalMinor > 0 && (
            <>
              <div className="flex gap-[3px] h-3 mt-3">
                {ACCOUNT_TYPES.map((tp, i) => {
                  const sum = activeAccounts.filter((x) => x.type === tp.id).reduce((n, x) => n + x.currentBalanceMinor, 0);
                  return sum > 0 ? <span key={tp.id} className="h-full rounded-full" style={{ width: `${(sum / totalMinor) * 100}%`, background: ['#5EEAD4', '#FFB38A', '#A78BFA', '#7DD3FC', '#F9A8D4', '#FDE68A'][i % 6] }} /> : null;
                })}
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-1 mt-2.5">
                {ACCOUNT_TYPES.map((tp, i) => {
                  const sum = activeAccounts.filter((x) => x.type === tp.id).reduce((n, x) => n + x.currentBalanceMinor, 0);
                  return sum > 0 ? (
                    <span key={tp.id} className="text-[11px] font-semibold text-text-muted"><span style={{ color: ['#5EEAD4', '#FFB38A', '#A78BFA', '#7DD3FC', '#F9A8D4', '#FDE68A'][i % 6] }}>●</span> {t(`accounts.type.${tp.id}`)} getCurrencySymbol(defaultCurrency){formatAmountCompact(fromMinorUnits(sum), defaultCurrency, profile?.numberSystem)}</span>
                  ) : null;
                })}
              </div>
              <div className="h-px bg-white/10 my-3" />
              <div className="flex items-center justify-between text-xs text-text-muted">
                <span><b className="text-[14px] text-[#5EEAD4]">{getCurrencySymbol(defaultCurrency)}{formatAmountCompact(fromMinorUnits(totalAllocatedMinor), defaultCurrency, profile?.numberSystem)}</b> {t('accounts.allocatedToGoals').toLowerCase()}</span>
                <span><b className="text-[14px] text-on-surface">{getCurrencySymbol(defaultCurrency)}{formatAmountCompact(fromMinorUnits(totalUnallocatedMinor), defaultCurrency, profile?.numberSystem)}</b> {t('accounts.unallocated').toLowerCase()}</span>
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="bg-[#06222f] text-white rounded-3xl p-5 shadow-sm">
          <p className="text-[11px] font-extrabold tracking-[0.12em] uppercase text-[#5fe0c4]">{t('accounts.totalAcrossAccounts')}</p>
          <p className="text-[34px] leading-tight font-extrabold mt-1">{getCurrencySymbol(defaultCurrency)}{formatAmountCompact(fromMinorUnits(totalMinor), defaultCurrency, profile?.numberSystem)}</p>
          {activeAccounts.length > 0 && totalMinor > 0 && (
            <>
              <div className="h-2.5 rounded-full bg-white/15 overflow-hidden mt-3">
                <div className="h-full rounded-full bg-[#10b394]" style={{ width: `${Math.max(0, Math.min(100, (totalAllocatedMinor / totalMinor) * 100))}%` }} />
              </div>
              <div className="flex items-center justify-between text-xs text-[#9fbccb] mt-2.5">
                <span><b className="text-white">{getCurrencySymbol(defaultCurrency)}{formatAmountCompact(fromMinorUnits(totalAllocatedMinor), defaultCurrency, profile?.numberSystem)}</b> {t('accounts.allocatedToGoals').toLowerCase()}</span>
                <span><b className="text-white">{getCurrencySymbol(defaultCurrency)}{formatAmountCompact(fromMinorUnits(totalUnallocatedMinor), defaultCurrency, profile?.numberSystem)}</b> {t('accounts.unallocated').toLowerCase()}</span>
              </div>
            </>
          )}
        </div>
      )}

      {/* Only when NOT embedded — inside GoalsHub's Accounts tab, the global FAB (Navigation.tsx)
          already becomes "New Account" while this tab is active, so a second button here would
          just duplicate it. The standalone /goals/accounts route has no such FAB, so it keeps this
          as its only way to add an account. */}
      {!embedded && !isViewingOther && (
        <button type="button" onClick={openAdd} className="w-full py-2.5 rounded-xl border border-primary/20 bg-primary/5 text-primary text-xs font-bold flex items-center justify-center gap-1.5">
          <span className="material-symbols-outlined text-[16px]">add</span>
          {t('accounts.addAccount')}
        </button>
      )}
      {!isViewingOther && activeAccounts.length > 1 && (
        <button type="button" onClick={openTransfer} className="w-full py-2.5 rounded-xl border border-primary/20 bg-primary/5 text-primary text-xs font-bold flex items-center justify-center gap-1.5">
          <span className="material-symbols-outlined text-[16px]">swap_horiz</span>
          {t('accounts.transferFunds')}
        </button>
      )}

      {activeAccounts.length === 0 ? (
        <div className="bg-white rounded-2xl border border-border-subtle shadow-sm p-8 text-center space-y-2" data-tour="goals-accounts-list">
          <span className="text-3xl block">🏦</span>
          <p className="text-sm font-bold text-on-surface">{t('accounts.emptyTitle')}</p>
          <p className="text-xs text-text-muted">{t('accounts.emptyDesc')}</p>
        </div>
      ) : (
        aurora ? (
          <div className="space-y-3" data-tour="goals-accounts-list">
            {ACCOUNT_TYPES.map((tp) => ({ tp, list: activeAccounts.filter((x) => x.type === tp.id) })).filter((g) => g.list.length > 0).map(({ tp, list }) => {
              const sameCurrency = list.every((x) => x.currency === list[0].currency);
              const subtotal = list.reduce((sum, x) => sum + x.currentBalanceMinor, 0);
              return (
                <div key={tp.id} className="bg-white rounded-3xl border border-border-subtle px-4 pt-3.5 pb-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-extrabold tracking-[0.1em] uppercase text-text-muted">{tp.icon} {t(`accounts.type.${tp.id}`)}</span>
                    {sameCurrency && <span className="text-[12px] font-extrabold text-text-muted">{getCurrencySymbol(list[0].currency)}{formatAmountCompact(fromMinorUnits(subtotal), list[0].currency, profile?.numberSystem)}</span>}
                  </div>
                  {list.map((a, idx) => {
                    const allocatedPct = accountAllocatedPctTotal(a);
                    const allocs = a.goalAllocations || [];
                    const ringC = 2 * Math.PI * 19;
                    return (
                      <div
                        key={a.id} role="button" tabIndex={0} onClick={() => openView(a)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') openView(a); }}
                        className={clsx('flex items-center gap-3 py-3 cursor-pointer', idx < list.length - 1 && 'border-b border-white/10')}
                      >
                        <span className="relative w-11 h-11 shrink-0 flex items-center justify-center text-[18px]">
                          <svg width="44" height="44" className="absolute inset-0 -rotate-90"><circle cx="22" cy="22" r="19" fill="none" strokeWidth="5" stroke="rgba(255,255,255,.1)" /><circle cx="22" cy="22" r="19" fill="none" strokeWidth="5" strokeLinecap="round" stroke="#5EEAD4" strokeDasharray={`${(Math.min(100, allocatedPct) / 100) * ringC} ${ringC}`} /></svg>
                          {tp.icon}
                        </span>
                        <div className="flex-1 min-w-0">
                          <p className="text-[14px] font-extrabold text-primary truncate flex items-center gap-1.5">
                            <span className="truncate">{a.name}</span>
                            {(a.groupId || (a.friendUids && a.friendUids.length > 0)) && (
                              <span className="shrink-0 rounded-full bg-[#A78BFA]/20 px-2 py-0.5 text-[10px] font-extrabold text-[#C4B5FD]" title={t('accounts.sharedByYou')}>Shared</span>
                            )}
                          </p>
                          <p className="text-[11px] text-text-muted truncate">
                            {[a.accountNumber ? maskAccountNumber(a.accountNumber) : '', a.interestRatePct != null ? `${a.interestRatePct}% p.a.` : ''].filter(Boolean).join(' · ') || t(`accounts.type.${a.type}`)} · {t('accounts.asOf', { date: new Date(a.balanceAsOf || a.updatedAt || a.createdAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) })}
                          </p>
                          <div className="flex items-center gap-1.5 mt-1 min-w-0 text-[10.5px] font-bold text-text-muted">
                            {allocs.length > 0 ? (
                              <>
                                <span className="flex -space-x-1.5 shrink-0">
                                  {allocs.slice(0, 4).map((g) => (
                                    <span key={g.goalId} title={g.goalName} className="w-6 h-6 rounded-full bg-[#1d2745] border-2 border-[#141b30] flex items-center justify-center text-[12px]">
                                      {(linkableGoals.find((lg: any) => lg.id === g.goalId) as any)?.icon || '🎯'}
                                    </span>
                                  ))}
                                  {allocs.length > 4 && <span className="w-6 h-6 rounded-full bg-[#1d2745] border-2 border-[#141b30] text-[9px] font-extrabold flex items-center justify-center">+{allocs.length - 4}</span>}
                                </span>
                                <span className="truncate">{allocatedPct}% in {allocs.length === 1 ? allocs[0].goalName : `${allocs.length} goals`}</span>
                              </>
                            ) : (
                              <span>Not in any goal yet</span>
                            )}
                          </div>
                        </div>
                        <div className="text-right shrink-0 flex flex-col items-end">
                          <p className="text-[16px] font-extrabold text-primary">{getCurrencySymbol(a.currency)}{formatAmountCompact(fromMinorUnits(a.currentBalanceMinor), a.currency, profile?.numberSystem)}</p>
                          <button
                            type="button" onClick={(e) => { e.stopPropagation(); setMenuAccount(a); }}
                            className="-mr-1.5 mt-0.5 w-8 h-8 rounded-full text-text-muted flex items-center justify-center" aria-label="More actions"
                          >
                            <span className="material-symbols-outlined text-[20px]">more_horiz</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="space-y-4" data-tour="goals-accounts-list">
            {ACCOUNT_TYPES.map((tp) => ({ tp, list: activeAccounts.filter((x) => x.type === tp.id) })).filter((g) => g.list.length > 0).map(({ tp, list }) => {
              const sameCurrency = list.every((x) => x.currency === list[0].currency);
              const subtotal = list.reduce((sum, x) => sum + x.currentBalanceMinor, 0);
              return (
                <div key={tp.id} className="space-y-2">
                  <div className="flex items-center justify-between px-1">
                    <span className="text-[11px] font-extrabold tracking-[0.1em] uppercase text-text-muted">{t(`accounts.type.${tp.id}`)}</span>
                    {sameCurrency && <span className="text-[11px] font-bold text-text-muted">{getCurrencySymbol(list[0].currency)}{formatAmountCompact(fromMinorUnits(subtotal), list[0].currency, profile?.numberSystem)}</span>}
                  </div>
                  {list.map((a) => {
                    const allocatedPct = accountAllocatedPctTotal(a);
                    const allocs = a.goalAllocations || [];
                    return (
                      <div
                        key={a.id} role="button" tabIndex={0} onClick={() => openView(a)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') openView(a); }}
                        className="bg-white rounded-2xl border border-border-subtle shadow-sm p-3.5 cursor-pointer active:scale-[0.995] transition-transform"
                      >
                        <div className="flex items-center gap-3">
                          <span className="w-10 h-10 rounded-xl bg-surface flex items-center justify-center text-[22px] shrink-0">{tp.icon}</span>
                          <div className="flex-1 min-w-0">
                            <p className="text-[15px] font-bold text-primary truncate flex items-center gap-1.5">
                              <span className="truncate">{a.name}</span>
                              {(a.groupId || (a.friendUids && a.friendUids.length > 0)) && (
                                <span className="shrink-0 rounded-full bg-surface-container px-2 py-0.5 text-[10px] font-extrabold text-text-muted" title={t('accounts.sharedByYou')}>Shared</span>
                              )}
                            </p>
                            <p className="text-xs text-text-muted truncate">
                              {[a.accountNumber ? maskAccountNumber(a.accountNumber) : '', a.interestRatePct != null ? `${a.interestRatePct}% p.a.` : ''].filter(Boolean).join(' · ') || t(`accounts.type.${a.type}`)}
                            </p>
                          </div>
                          <div className="text-right shrink-0">
                            <p className="text-[17px] font-extrabold text-primary">{getCurrencySymbol(a.currency)}{formatAmountCompact(fromMinorUnits(a.currentBalanceMinor), a.currency, profile?.numberSystem)}</p>
                            <p className="text-[11px] text-text-muted">{t('accounts.asOf', { date: new Date(a.balanceAsOf || a.updatedAt || a.createdAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) })}</p>
                          </div>
                        </div>
                        <div className="h-1.5 rounded-full bg-surface-container overflow-hidden mt-3">
                          <div className="h-full rounded-full bg-[#10b394]" style={{ width: `${Math.min(100, allocatedPct)}%` }} />
                        </div>
                        <div className="flex items-center justify-between gap-2 mt-2">
                          <div className="flex items-center gap-1.5 min-w-0 text-[11.5px] text-text-muted">
                            {allocs.length > 0 ? (
                              <>
                                <span className="flex -space-x-1.5 shrink-0">
                                  {allocs.slice(0, 4).map((g) => (
                                    <span key={g.goalId} title={g.goalName} className="w-6 h-6 rounded-full bg-white border border-border-subtle flex items-center justify-center text-[13px]">
                                      {(linkableGoals.find((lg: any) => lg.id === g.goalId) as any)?.icon || '🎯'}
                                    </span>
                                  ))}
                                  {allocs.length > 4 && <span className="w-6 h-6 rounded-full bg-surface-container border border-white text-[10px] font-bold flex items-center justify-center">+{allocs.length - 4}</span>}
                                </span>
                                <span className="truncate">{allocatedPct}% in {allocs.length === 1 ? allocs[0].goalName : `${allocs.length} goals`}</span>
                              </>
                            ) : (
                              <span>Not in any goal yet</span>
                            )}
                          </div>
                          <button
                            type="button" onClick={(e) => { e.stopPropagation(); setMenuAccount(a); }}
                            className="shrink-0 -mr-1.5 w-8 h-8 rounded-full text-text-muted hover:bg-surface flex items-center justify-center" aria-label="More actions"
                          >
                            <span className="material-symbols-outlined text-[20px]">more_horiz</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )
      )}

      {!isViewingOther && sharedWithMeAccounts.length > 0 && (
        <div className="space-y-2">
          <p className="text-[10px] font-bold text-text-muted uppercase tracking-wider px-1">{t('accounts.sharedWithMe')}</p>
          {sharedWithMeAccounts.map((a) => {
            const meta = ACCOUNT_TYPES.find((tp) => tp.id === a.type);
            return (
              <div
                key={a.id} role="button" tabIndex={0} onClick={() => openView(a)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') openView(a); }}
                className="bg-white rounded-xl border border-border-subtle shadow-sm p-3 flex items-center gap-3 cursor-pointer"
              >
                <span className="text-xl shrink-0">{meta?.icon || '💰'}</span>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-bold text-on-surface truncate flex items-center gap-1">
                    {a.name}
                    <span className="material-symbols-outlined text-[13px] text-text-muted shrink-0">{canEditAccount(a) ? 'edit' : 'visibility'}</span>
                  </p>
                  <p className="text-[10px] text-text-muted truncate">{t(`accounts.type.${a.type}`)}</p>
                </div>
                <span className="text-sm font-bold text-primary shrink-0">{getCurrencySymbol(a.currency)}{formatAmountCompact(fromMinorUnits(a.currentBalanceMinor), a.currency, profile?.numberSystem)}</span>
              </div>
            );
          })}
        </div>
      )}

      {/* --- Account actions sheet (the "..." on a card) --- */}
      {menuAccount && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-end justify-center" onClick={() => setMenuAccount(null)}>
          <div className="bg-white w-full max-w-lg rounded-t-[26px] px-4 pt-2.5 pb-[max(1.25rem,env(safe-area-inset-bottom))]" onClick={(e) => e.stopPropagation()}>
            <div className="w-11 h-1.5 rounded-full bg-border-subtle mx-auto mb-3" />
            <p className="text-base font-extrabold text-primary px-1 pb-2 truncate">{menuAccount.name}</p>
            {([
              { icon: 'open_in_new', label: 'Open details', show: true, run: () => openView(menuAccount) },
              { icon: 'history', label: t('accounts.history'), show: true, run: () => setHistoryAccount(menuAccount) },
              { icon: 'share', label: t('accounts.shareDetails'), show: !isViewingOther, run: () => openShare(menuAccount) },
              { icon: 'edit', label: t('common.edit'), show: !isViewingOther, run: () => openEdit(menuAccount) },
              { icon: 'delete', label: t('common.delete'), show: !isViewingOther, danger: true, run: () => { setDeletingAccount(menuAccount); setDeleteError(null); } },
            ] as { icon: string; label: string; show: boolean; danger?: boolean; run: () => void }[]).filter((m) => m.show).map((m) => (
              <button
                key={m.icon} type="button" onClick={() => { const go = m.run; setMenuAccount(null); go(); }}
                className={clsx('w-full flex items-center gap-3.5 px-1 py-3.5 border-t border-border-subtle first:border-t-0 text-[15px] font-bold text-left', m.danger ? 'text-error' : 'text-primary')}
              >
                <span className="material-symbols-outlined text-[22px] w-7 text-center">{m.icon}</span>{m.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* --- Add account, step 1: what is it? (new accounts only; the guided tour and edits skip straight to the form) --- */}
      {showForm && fresh && !editingAccount && !typePicked && (
        <div className="fixed inset-0 z-50 bg-[#f6f9fb] flex flex-col">
          <div className="bg-[#06222f] text-white px-6 pt-5 pb-10 relative shrink-0">
            <button type="button" onClick={() => setShowForm(false)} className="absolute right-4 top-4 w-9 h-9 rounded-full bg-white/15 flex items-center justify-center" aria-label={t('common.close')}>
              <span className="material-symbols-outlined text-[20px]">close</span>
            </button>
            <p className="text-xs font-bold tracking-[0.12em] uppercase text-[#5fe0c4]">New account</p>
            <h1 className="text-[26px] leading-tight font-extrabold tracking-tight mt-1.5">What are you adding?</h1>
            <p className="text-sm text-[#9fbccb] mt-1.5">Pick one. You can change it later.</p>
          </div>
          <div className="flex-1 overflow-y-auto -mt-6 rounded-t-[28px] bg-[#f6f9fb] px-5 pt-9 pb-28">
            <div className="max-w-lg mx-auto">
              <div className="grid grid-cols-3 gap-2.5">
                {ACCOUNT_TYPES.map((tp) => (
                  <button
                    key={tp.id} type="button" onClick={() => setType(tp.id)}
                    className={clsx('rounded-2xl border-[1.5px] py-3.5 px-1 text-center active:scale-95 transition-transform', type === tp.id ? 'border-[#10b394] bg-[#e8faf5]' : 'border-border-subtle bg-white')}
                  >
                    <span className="block text-[26px] mb-1">{tp.icon}</span>
                    <span className="block text-xs font-bold text-primary">{t(`accounts.type.${tp.id}`)}</span>
                  </button>
                ))}
              </div>
              <p className="text-[13px] text-text-muted mt-4 px-1">{t('accounts.typeDesc')}</p>
            </div>
          </div>
          <div className="fixed left-0 right-0 bottom-0 z-[51] px-5 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))] bg-gradient-to-t from-[#f6f9fb] via-[#f6f9fb] to-transparent">
            <button type="button" onClick={() => setTypePicked(true)} className="w-full max-w-lg mx-auto h-14 rounded-2xl bg-[#10b394] text-[#04221b] font-extrabold text-base flex items-center justify-center gap-2 shadow-lg active:scale-[0.99]">
              {t('common.continue') !== 'common.continue' ? t('common.continue') : 'Continue'} <span className="material-symbols-outlined text-[20px]">arrow_forward</span>
            </button>
          </div>
        </div>
      )}

      {/* --- Add/Edit account modal --- */}
      {showForm && (!fresh || !!editingAccount || typePicked) && (
        <div className={clsx('fixed inset-0 z-50', fresh ? 'bg-[#f6f9fb] flex flex-col' : 'bg-black/40 flex items-center justify-center p-4')} onClick={() => { if (!fresh) setShowForm(false); }}>
          <div className={clsx('w-full flex flex-col overflow-hidden', fresh ? 'flex-1 min-h-0' : 'bg-white max-w-sm rounded-2xl shadow-2xl max-h-[85vh]')} onClick={(e) => e.stopPropagation()}>
            {fresh ? (
              <div className="bg-[#06222f] text-white px-6 pt-5 pb-10 relative shrink-0">
                <button type="button" onClick={() => setShowForm(false)} className="absolute right-4 top-4 w-9 h-9 rounded-full bg-white/15 flex items-center justify-center" aria-label={t('common.close')}>
                  <span className="material-symbols-outlined text-[20px]">close</span>
                </button>
                <p className="text-xs font-bold tracking-[0.12em] uppercase text-[#5fe0c4]">{editingAccount ? t('accounts.editAccount') : `New ${t(`accounts.type.${type}`).toLowerCase()} account`}</p>
                <h1 className="text-[26px] leading-tight font-extrabold tracking-tight mt-1.5">{editingAccount ? 'Update the details' : 'Name it, add the balance'}</h1>
                {!editingAccount && (
                  <button type="button" onClick={() => setTypePicked(false)} className="inline-flex items-center gap-1.5 mt-3 rounded-full bg-[#10b394]/20 text-[#5fe0c4] pl-3 pr-2 py-1 text-xs font-bold active:scale-95">
                    {(ACCOUNT_TYPES.find((x) => x.id === type)?.icon || '')} {t(`accounts.type.${type}`)} · {currency}
                    <span className="underline underline-offset-2 opacity-80">Change type</span>
                  </button>
                )}
              </div>
            ) : (
              <div className="flex items-center justify-between px-5 py-4 border-b border-border-subtle shrink-0">
                <h3 className="text-base font-black text-primary">{editingAccount ? t('accounts.editAccount') : t('accounts.addAccount')}</h3>
                <button type="button" onClick={() => setShowForm(false)} className="p-1.5 -mr-1.5 text-text-muted hover:bg-surface rounded-full shrink-0" aria-label={t('common.close')}>
                  <span className="material-symbols-outlined text-[20px] block">close</span>
                </button>
              </div>
            )}
            <div className={clsx('flex-1 overflow-y-auto flex flex-col', fresh ? 'gap-4 -mt-6 rounded-t-[28px] bg-[#f6f9fb] px-5 pt-9 pb-28 w-full max-w-lg mx-auto [&_p.px-1]:hidden' : 'gap-3 p-5')}>
            {guideReached('name') && (
              <div className={clsx('space-y-1.5', guideWrapClass('name'), fresh && 'order-1')}>
                {stepBadge('name')}
                <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.name')}</label>
                <p className="text-[10px] text-text-muted px-1">{t('accounts.nameDesc')}</p>
                <input
                  type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('accounts.namePlaceholder')} autoFocus={guideActive('name') || !guide}
                  onKeyDown={(e) => { if (e.key === 'Enter' && guideActive('name') && name.trim()) { e.preventDefault(); goToNextGuideStep(); } }}
                  className="w-full h-12 bg-surface px-4 rounded-xl border border-border-subtle text-sm outline-none focus:ring-2 focus:ring-primary/20"
                />
                {guideActive('name') && (
                  <button type="button" onClick={goToNextGuideStep} disabled={!name.trim()} className="text-[11px] font-bold text-primary hover:underline disabled:opacity-40 disabled:no-underline mt-1">Next →</button>
                )}
              </div>
            )}
            {guideReached('type') && (
              <div className={clsx('space-y-1.5', guideWrapClass('type'), fresh && 'hidden')}>
                {stepBadge('type')}
                <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.type')}</label>
                <p className="text-[10px] text-text-muted px-1">{t('accounts.typeDesc')}</p>
                <div className="flex flex-wrap gap-1.5">
                  {ACCOUNT_TYPES.map((tp) => (
                    <button
                      key={tp.id} type="button" onClick={() => { setType(tp.id); if (guideActive('type')) goToNextGuideStep(); }}
                      className={clsx('px-3 py-2 rounded-xl text-xs font-bold border flex items-center gap-1', type === tp.id ? 'border-primary bg-primary/10 text-primary' : 'border-border-subtle text-text-muted')}
                    >
                      <span>{tp.icon}</span>{t(`accounts.type.${tp.id}`)}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {guideReached('balance') && (
              <div className={clsx('space-y-2', guideWrapClass('balance'), fresh && 'order-2')}>
                {stepBadge('balance')}
                <div className={clsx('space-y-1.5', fresh && 'hidden')}>
                  <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.accountNumber')}</label>
                  <input
                    type="text" value={accountNumberInput} onChange={(e) => setAccountNumberInput(e.target.value)} placeholder={t('accounts.accountNumberPlaceholder')}
                    className="w-full h-12 bg-surface px-4 rounded-xl border border-border-subtle text-sm outline-none focus:ring-2 focus:ring-primary/20"
                  />
                  <p className="text-[11px] text-text-muted px-1">{t('accounts.accountNumberNote')}</p>
                </div>
                <div className="space-y-1.5">
                  <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.balance')}</label>
                  <div className="flex gap-2">
                    <div className="relative flex-1">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm font-bold text-text-muted">{getCurrencySymbol(currency)}</span>
                      <input
                        type="text" inputMode="decimal" autoFocus={guideActive('balance')} value={balanceInput} onChange={(e) => setBalanceInput(e.target.value)}
                        placeholder={editingAccount ? t('accounts.balancePlaceholder') : t('accounts.startingBalancePlaceholder')}
                        className={clsx('w-full bg-surface rounded-xl border border-border-subtle outline-none focus:ring-2 focus:ring-primary/20', fresh ? 'h-14 pl-9 pr-3 text-2xl font-extrabold text-primary' : 'h-12 pl-8 pr-3 text-sm')}
                      />
                    </div>
                    <select value={currency} onChange={(e) => setCurrency(e.target.value)} className="w-24 h-12 bg-surface px-2 rounded-xl border border-border-subtle text-sm font-bold text-primary outline-none">
                      {Array.from(new Set([currency, 'INR', 'USD', 'EUR', 'GBP'])).map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </div>
                  <p className="text-[11px] text-text-muted px-1">{editingAccount ? t('accounts.balanceDesc') : t('accounts.startingBalanceNote')}</p>
                </div>
                {guideActive('balance') && (
                  <button type="button" onClick={goToNextGuideStep} className="text-[11px] font-bold text-primary hover:underline">Next →</button>
                )}
              </div>
            )}

            {optHeader('nominees', 'order-7', '📝', 'More details', nominees.length || accountNumberInput ? [accountNumberInput && 'Account number added', nominees.length && `${nominees.length} nominee${nominees.length > 1 ? 's' : ''}`].filter(Boolean).join(' · ') : 'Account number, nominees, balance date')}
            {fresh && (
              <div className={clsx('space-y-1.5 order-7', optHidden('nominees') && 'hidden')}>
                <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.accountNumber')}</label>
                <input
                  type="text" value={accountNumberInput} onChange={(e) => setAccountNumberInput(e.target.value)} placeholder={t('accounts.accountNumberPlaceholder')}
                  className="w-full h-12 bg-white px-4 rounded-xl border border-border-subtle text-sm outline-none focus:ring-2 focus:ring-primary/20"
                />
                <p className="text-[11px] text-text-muted px-1">{t('accounts.accountNumberNote')}</p>
              </div>
            )}
            {guideReached('nominees') && (
            <div className={clsx('space-y-1.5', guideWrapClass('nominees'), fresh && 'order-7', optHidden('nominees') && 'hidden')}>
              {stepBadge('nominees')}
              <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.nomineesOptional')}</label>
              <p className="text-[10px] text-text-muted px-1">{t('accounts.nomineesDesc')}</p>
              <div className="space-y-2">
                {nominees.map((nom, idx) => (
                  <div key={idx} className="flex items-center gap-2 bg-surface rounded-xl p-2.5">
                    <input
                      type="text" value={nom.name} placeholder={t('accounts.nomineeNamePlaceholder')}
                      onChange={(e) => setNominees(nominees.map((n, i) => (i === idx ? { ...n, name: e.target.value } : n)))}
                      className="flex-1 h-9 bg-white border border-border-subtle rounded-lg px-2.5 text-xs font-bold text-on-surface outline-none min-w-0"
                    />
                    {nominees.length > 1 && (
                      <>
                        <input
                          type="text" inputMode="numeric" value={nom.pct || 0}
                          onChange={(e) => setNominees(nominees.map((n, i) => (i === idx ? { ...n, pct: Math.max(0, Math.min(100, Number(e.target.value.replace(/[^0-9]/g, '')) || 0)) } : n)))}
                          className="w-12 h-9 text-center bg-white border border-border-subtle rounded-lg font-black text-primary text-xs outline-none shrink-0"
                        />
                        <span className="text-[10px] font-bold text-text-muted shrink-0">%</span>
                      </>
                    )}
                    <button type="button" onClick={() => setNominees(nominees.filter((_, i) => i !== idx))} className="p-1 text-text-muted hover:text-error shrink-0">
                      <span className="material-symbols-outlined text-[16px] block">close</span>
                    </button>
                  </div>
                ))}
              </div>
              <button
                type="button" onClick={() => setNominees([...nominees, { name: '', pct: 0 }])}
                className="w-full py-2 rounded-lg text-xs font-bold text-primary border border-dashed border-primary/30 hover:bg-primary/5 transition-colors"
              >
                + {t('accounts.addNominee')}
              </button>
              {nominees.length > 1 && (
                <p className={clsx('text-[11px] font-bold text-center', nomineeTotal !== 100 ? 'text-error' : 'text-text-muted')}>
                  {t('accounts.nomineeAllocationTotal', { pct: nomineeTotal })}
                </p>
              )}
              {guideActive('nominees') && (
                <button type="button" onClick={goToNextGuideStep} className="text-[11px] font-bold text-primary hover:underline">{nominees.length ? 'Next →' : 'Skip, Next →'}</button>
              )}
            </div>
            )}
            {guideReached('balanceAsOf') && (
            <div className={clsx('space-y-1.5', guideWrapClass('balanceAsOf'), fresh && 'order-7', optHidden('nominees') && 'hidden')}>
              {stepBadge('balanceAsOf')}
              <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.balanceAsOf')}</label>
              <p className="text-[10px] text-text-muted px-1">{t('accounts.balanceAsOfDesc')}</p>
              <input
                type="date" value={balanceAsOf} max={todayLocalDateString()} onChange={(e) => setBalanceAsOf(e.target.value)}
                className="w-full h-12 bg-surface px-4 rounded-xl border border-border-subtle text-sm outline-none focus:ring-2 focus:ring-primary/20"
              />
              {guideActive('balanceAsOf') && (
                <button type="button" onClick={goToNextGuideStep} className="text-[11px] font-bold text-primary hover:underline">Next →</button>
              )}
            </div>
            )}
            {optHeader('interest', 'order-4', '📈', 'Interest & regular deposits', interestRateInput || contributionAmountInput ? [interestRateInput && `${interestRateInput}% interest`, contributionAmountInput && contributionFrequency && 'regular deposits'].filter(Boolean).join(' · ') : 'Rate, compounding, monthly top-ups')}
            {guideReached('interest') && (
            <div className={clsx('space-y-1.5', guideWrapClass('interest'), fresh && 'order-4', optHidden('interest') && 'hidden')}>
              {stepBadge('interest')}
              <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.interestRateOptional')}</label>
              <div className="relative">
                <input
                  type="text" inputMode="decimal" value={interestRateInput} onChange={(e) => setInterestRateInput(e.target.value)}
                  placeholder="e.g. 6.5" className="w-full h-12 bg-surface pr-8 pl-3 rounded-xl border border-border-subtle text-sm outline-none focus:ring-2 focus:ring-primary/20"
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-sm font-bold text-text-muted">%</span>
              </div>
            </div>
            )}
            {guideReached('interest') && (
            <div className={clsx('space-y-1.5', fresh && 'order-4', optHidden('interest') && 'hidden')}>
              <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.compoundFrequencyLabel')}</label>
              <select
                value={compoundFrequency}
                onChange={(e) => {
                  const freq = e.target.value as CompoundFrequency | '';
                  setCompoundFrequency(freq);
                  if (freq && !interestNextDateInput) setInterestNextDateInput(todayLocalDateString());
                }}
                className="w-full h-12 bg-surface px-3 rounded-xl border border-border-subtle text-sm font-bold text-primary outline-none"
              >
                <option value="">{t('accounts.compoundFrequencyNone')}</option>
                {COMPOUND_FREQUENCIES.map((f) => <option key={f.id} value={f.id}>{t(`accounts.compound.${f.id}`)}</option>)}
              </select>
              {compoundFrequency && (
                <div className="space-y-1 pt-1">
                  <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.interestNextDate')}</label>
                  <input
                    type="date" value={interestNextDateInput} onChange={(e) => setInterestNextDateInput(e.target.value)}
                    className="w-full h-12 bg-surface px-4 rounded-xl border border-border-subtle text-sm outline-none focus:ring-2 focus:ring-primary/20"
                  />
                  <p className="text-[11px] text-text-muted px-1">{t('accounts.interestNextDateHint')}</p>
                </div>
              )}
              <p className="text-[11px] text-text-muted px-1">{compoundFrequency ? t('accounts.interestAutoApplyNote') : t('accounts.interestRateNote')}</p>
              {guideActive('interest') && (
                <button type="button" onClick={goToNextGuideStep} className="text-[11px] font-bold text-primary hover:underline">{interestRateInput ? 'Next →' : 'Skip, Next →'}</button>
              )}
            </div>
            )}

            {guideReached('contribution') && (
            <div className={clsx('space-y-1.5', guideWrapClass('contribution'), fresh && 'order-4', optHidden('interest') && 'hidden')}>
              {stepBadge('contribution')}
              <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.contributionOptional')}</label>
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm font-bold text-text-muted">{getCurrencySymbol(currency)}</span>
                  <input
                    type="text" inputMode="decimal" value={contributionAmountInput} onChange={(e) => setContributionAmountInput(e.target.value)}
                    placeholder={t('accounts.contributionAmountPlaceholder')}
                    className="w-full h-12 bg-surface pl-8 pr-3 rounded-xl border border-border-subtle text-sm outline-none focus:ring-2 focus:ring-primary/20"
                  />
                </div>
                <select
                  value={contributionFrequency}
                  onChange={(e) => {
                    const freq = e.target.value as ContributionFrequency | '';
                    setContributionFrequency(freq);
                    if (freq && !contributionNextDateInput) setContributionNextDateInput(todayLocalDateString());
                  }}
                  className="w-32 h-12 bg-surface px-2 rounded-xl border border-border-subtle text-sm font-bold text-primary outline-none"
                >
                  <option value="">{t('accounts.contributionFrequencyNone')}</option>
                  {CONTRIBUTION_FREQUENCIES.map((f) => <option key={f.id} value={f.id}>{t(`accounts.contributionFrequency.${f.id}`)}</option>)}
                </select>
              </div>
              {contributionFrequency && (
                <input
                  type="date" value={contributionNextDateInput} onChange={(e) => setContributionNextDateInput(e.target.value)}
                  className="w-full h-12 bg-surface px-4 rounded-xl border border-border-subtle text-sm outline-none focus:ring-2 focus:ring-primary/20"
                />
              )}
              <p className="text-[11px] text-text-muted px-1">{t('accounts.contributionNote')}</p>
              {guideActive('contribution') && (
                <button type="button" onClick={goToNextGuideStep} className="text-[11px] font-bold text-primary hover:underline">{contributionAmountInput ? 'Next →' : 'Skip, Next →'}</button>
              )}
            </div>
            )}
            {fresh && (linkableGoals.length > 0 || hiddenAllocations.length > 0) && optHeader('allocate', 'order-5', '🎯', 'Use for goals', allocTotal > 0 ? `${allocTotal}% set aside` : 'Set aside a share for each goal')}
            {guideReached('allocate') && (linkableGoals.length > 0 || hiddenAllocations.length > 0) && (
              <div className={clsx('space-y-1.5', guideWrapClass('allocate'), fresh && 'order-5', optHidden('allocate') && 'hidden')}>
                {stepBadge('allocate')}
                <button
                  type="button"
                  onClick={() => setAllocSectionExpanded((v) => !v)}
                  className={clsx('w-full flex items-center justify-between px-1', fresh && 'hidden')}
                >
                  <span className="text-[10px] font-bold text-text-muted uppercase tracking-wider">{t('accounts.allocateToGoals')}</span>
                  <span className="flex items-center gap-1 text-[10px] font-bold text-primary">
                    {allocTotal > 0 && `${allocTotal}%`}
                    <span className={clsx('material-symbols-outlined text-[16px] transition-transform', allocSectionExpanded && 'rotate-180')}>expand_more</span>
                  </span>
                </button>
                <p className="text-[10px] text-text-muted px-1">{t('accounts.allocateToGoalsDesc')}</p>
                {(allocSectionExpanded || fresh) && (
                  <>
                    <div className="space-y-2">
                      {linkableGoals.map((g: any) => (
                        <div key={g.id} className="flex items-center gap-2 bg-surface rounded-xl p-2.5">
                          <span className="text-lg shrink-0">{g.icon || '🎯'}</span>
                          <span className="flex-1 text-xs font-bold text-on-surface truncate">{g.name}</span>
                          <input
                            type="text" inputMode="numeric" value={allocPcts[g.id] || 0}
                            onChange={(e) => setAllocPcts({ ...allocPcts, [g.id]: Math.max(0, Math.min(100, Number(e.target.value.replace(/[^0-9]/g, '')) || 0)) })}
                            className="w-14 h-9 text-center bg-white border border-border-subtle rounded-lg font-black text-primary text-sm outline-none"
                          />
                          <span className="text-xs font-bold text-text-muted">%</span>
                        </div>
                      ))}
                      {/* Not editable here — a hidden allocation belongs to a goal that's no
                          longer active, most often reserve-frozen after hitting its target (see
                          accountAllocations.ts). Shown read-only so the % total is never
                          unexplained; freeing it up means Reset Allocation on that goal itself. */}
                      {hiddenAllocations.map((a) => (
                        <div key={a.goalId} className="flex items-center gap-2 bg-surface rounded-xl p-2.5 opacity-70">
                          <span className="text-lg shrink-0">🎯</span>
                          <span className="flex-1 text-xs font-bold text-on-surface truncate">{a.goalName}</span>
                          <span className="text-[9px] font-bold text-text-muted bg-surface-container px-1.5 py-0.5 rounded-full uppercase tracking-wider shrink-0">
                            {a.reservedAmountMinor != null ? t('goals.reserved') : t('accounts.inactiveGoal')}
                          </span>
                          <span className="text-xs font-bold text-text-muted">{a.pct}%</span>
                        </div>
                      ))}
                    </div>
                    <p className={clsx('text-[11px] font-bold text-center', allocTotal > 100 ? 'text-error' : 'text-text-muted')}>
                      {t('accounts.allocationTotal', { pct: allocTotal })}
                    </p>
                    <p className="text-[11px] text-text-muted px-1">{t('accounts.allocationNote')}</p>
                    {hiddenAllocations.length > 0 && (
                      <p className="text-[11px] text-text-muted px-1">{t('accounts.hiddenAllocationsNote')}</p>
                    )}
                  </>
                )}
                {guideActive('allocate') && (
                  <button type="button" onClick={goToNextGuideStep} className="text-[11px] font-bold text-primary hover:underline">{allocTotal > 0 ? 'Next →' : 'Skip, Next →'}</button>
                )}
              </div>
            )}
            {fresh && (!editingAccount || editingAccount.userId === user?.uid) && optHeader('share', 'order-6', '👪', 'Share with a group', shareGroupId || shareFriendUids.length ? `Shared · ${shareGroupRole === 'edit' ? 'can edit' : 'can view'}` : 'Not shared')}
            {guideDone && (!editingAccount || editingAccount.userId === user?.uid) && (
              <div className={clsx('space-y-1.5', fresh ? 'order-6' : 'pt-1 border-t border-border-subtle', optHidden('share') && 'hidden')}>
                <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('goals.shareWith')}</label>
                <p className="text-[11px] text-text-muted px-1">{t('accounts.shareWithDesc')}</p>
                <select
                  value={shareGroupId || ''}
                  onChange={(e) => setShareGroupId(e.target.value || null)}
                  className="w-full bg-surface border border-border-subtle rounded-lg px-3 py-2 text-sm font-bold text-primary outline-none"
                >
                  <option value="">{t('goals.noGroupShare')}</option>
                  {groups.map((g: any) => (
                    <option key={g.id} value={g.id}>{g.name}</option>
                  ))}
                </select>
                {shareGroupId && (
                  <div className="flex bg-surface rounded-lg border border-border-subtle p-0.5 gap-0.5">
                    {(['view', 'edit'] as const).map((role) => (
                      <button
                        key={role} type="button" onClick={() => setShareGroupRole(role)}
                        className={clsx('flex-1 py-1.5 rounded-md text-[10px] font-bold transition-all', shareGroupRole === role ? 'bg-primary text-white' : 'text-text-muted')}
                      >
                        {t(role === 'view' ? 'goals.shareRoleView' : 'goals.shareRoleEdit')}
                      </button>
                    ))}
                  </div>
                )}
                {myFamilies.length > 0 && (
                  <div className="space-y-1">
                    {myFamilies.map((fam: any) => {
                      const fmembers = membersByFamilyId.get(fam.id) || [];
                      const selected = isFamilyFullySelected(fam.id);
                      return (
                        <button
                          key={fam.id} type="button" onClick={() => toggleFamily(fam.id)}
                          className={clsx('w-full flex items-center justify-between px-2.5 py-2 rounded-lg border text-left transition-all', selected ? 'bg-primary/5 border-primary' : 'bg-white border-border-subtle')}
                        >
                          <span className="text-xs font-bold flex items-center gap-1.5">
                            <span className={clsx('w-4 h-4 rounded border flex items-center justify-center shrink-0', selected ? 'bg-primary border-primary' : 'border-border-subtle')}>
                              {selected && <span className="material-symbols-outlined text-white text-[12px]">check</span>}
                            </span>
                            {fam.name}
                          </span>
                          <span className="text-[10px] font-bold text-text-muted shrink-0">{fmembers.length}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
                {acceptedFriends.length > 0 && (
                  <div className="space-y-1">
                    <input
                      type="text" value={friendSearch} onChange={(e) => setFriendSearch(e.target.value)} placeholder={t('health.searchFriends')}
                      className="w-full bg-surface border border-border-subtle rounded-lg px-3 py-1.5 text-xs outline-none"
                    />
                    <div className="max-h-32 overflow-y-auto rounded-lg border border-border-subtle divide-y divide-border-subtle">
                      {filteredFriends.length === 0 ? (
                        <p className="text-[11px] text-text-muted text-center py-3">{t('health.noFriendsFound')}</p>
                      ) : (
                        filteredFriends.map(({ friendUid }) => {
                          const friend = friendUsersByUid.get(friendUid);
                          const selected = shareFriendUids.includes(friendUid);
                          const role = shareFriendRoles[friendUid] || 'view';
                          return (
                            <div key={friendUid} className="w-full flex items-center gap-2 px-2.5 py-2 hover:bg-surface transition-colors">
                              <button type="button" onClick={() => toggleFriend(friendUid)} className="flex-1 min-w-0 flex items-center gap-2 text-left">
                                <img src={friend?.photoURL || `https://ui-avatars.com/api/?name=${friend?.displayName || '?'}`} className="w-6 h-6 rounded-full object-cover shrink-0" alt="" />
                                <span className="flex-1 min-w-0 text-xs font-bold truncate">{friend?.displayName || t('common.someone')}</span>
                                <span className={clsx('w-4 h-4 rounded border flex items-center justify-center shrink-0', selected ? 'bg-primary border-primary' : 'border-border-subtle')}>
                                  {selected && <span className="material-symbols-outlined text-white text-[12px]">check</span>}
                                </span>
                              </button>
                              {selected && (
                                <div className="flex bg-surface rounded-md border border-border-subtle p-0.5 gap-0.5 shrink-0">
                                  {(['view', 'edit'] as const).map((r) => (
                                    <button
                                      key={r} type="button" onClick={() => setFriendRole(friendUid, r)}
                                      className={clsx('px-2 py-1 rounded text-[9px] font-bold transition-all', role === r ? 'bg-primary text-white' : 'text-text-muted')}
                                    >
                                      {t(r === 'view' ? 'goals.shareRoleView' : 'goals.shareRoleEdit')}
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
            {fresh && (
              <div className="fixed left-0 right-0 bottom-0 z-[51] px-5 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))] bg-gradient-to-t from-[#f6f9fb] via-[#f6f9fb] to-transparent">
                <div className="max-w-lg mx-auto space-y-2">
                  {formError && <p className="text-xs text-error font-bold text-center bg-white rounded-lg py-1.5">{formError}</p>}
                  <button onClick={handleSaveAccount} disabled={saving} className="w-full h-14 rounded-2xl bg-[#10b394] text-[#04221b] font-extrabold text-base shadow-lg disabled:opacity-50 active:scale-[0.99]">
                    {saving ? t('goals.saving') : editingAccount ? t('common.save') : t('accounts.addAccount')}
                  </button>
                </div>
              </div>
            )}
            {!fresh && guideDone && (
              <>
                {formError && <p className="text-xs text-error font-bold">{formError}</p>}
                <div className="flex gap-2">
                  <button onClick={() => setShowForm(false)} disabled={saving} className="flex-1 py-3 border border-border-subtle text-text-muted font-bold rounded-xl disabled:opacity-50">
                    {t('common.cancel')}
                  </button>
                  <button onClick={handleSaveAccount} disabled={saving} className="flex-1 py-3 bg-primary text-white font-bold rounded-xl disabled:opacity-50">
                    {saving ? t('goals.saving') : t('common.save')}
                  </button>
                </div>
              </>
            )}
            </div>
          </div>
        </div>
      )}

      {/* --- Transfer funds modal --- */}
      {showTransfer && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-end sm:items-center justify-center p-4" onClick={() => setShowTransfer(false)}>
          <div className="bg-white w-full max-w-sm rounded-2xl p-5 space-y-3 max-h-[85vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-black text-primary">{t('accounts.transferFunds')}</h3>

            <div className="space-y-1.5">
              <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.fromAccount')}</label>
              <select
                value={transferFrom}
                onChange={(e) => {
                  const val = e.target.value;
                  setTransferFrom(val);
                  if (val === transferTo) setTransferTo(activeAccounts.find((a) => a.id !== val)?.id || '');
                }}
                className="w-full h-12 bg-surface px-3 rounded-xl border border-border-subtle text-sm font-bold text-primary outline-none"
              >
                {activeAccounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name} ({getCurrencySymbol(a.currency)}{formatAmountCompact(fromMinorUnits(a.currentBalanceMinor), a.currency, profile?.numberSystem)})</option>
                ))}
              </select>
            </div>

            <div className="flex justify-center">
              <span className="material-symbols-outlined text-text-muted">arrow_downward</span>
            </div>

            <div className="space-y-1.5">
              <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.toAccount')}</label>
              <select value={transferTo} onChange={(e) => setTransferTo(e.target.value)} className="w-full h-12 bg-surface px-3 rounded-xl border border-border-subtle text-sm font-bold text-primary outline-none">
                {activeAccounts.filter((a) => a.id !== transferFrom).map((a) => (
                  <option key={a.id} value={a.id}>{a.name} ({getCurrencySymbol(a.currency)}{formatAmountCompact(fromMinorUnits(a.currentBalanceMinor), a.currency, profile?.numberSystem)})</option>
                ))}
              </select>
            </div>

            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm font-bold text-text-muted">
                {getCurrencySymbol(activeAccounts.find((a) => a.id === transferFrom)?.currency)}
              </span>
              <input
                type="text" inputMode="decimal" value={transferAmountInput} onChange={(e) => setTransferAmountInput(e.target.value)}
                placeholder={t('accounts.amountToTransfer')}
                className="w-full h-12 bg-surface pl-8 pr-3 rounded-xl border border-border-subtle text-sm outline-none focus:ring-2 focus:ring-primary/20"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('accounts.transferDate')}</label>
              <input
                type="date" value={transferDate} max={todayLocalDateString()} onChange={(e) => setTransferDate(e.target.value)}
                className="w-full h-12 bg-surface px-4 rounded-xl border border-border-subtle text-sm outline-none focus:ring-2 focus:ring-primary/20"
              />
            </div>

            <ImageAttachments images={transferProofImages} onChange={setTransferProofImages} label={t('accounts.attachProof')} maxImages={2} />

            {transferError && <p className="text-xs text-error font-bold">{transferError}</p>}
            <button onClick={handleTransfer} disabled={transferring} className="w-full py-3 bg-primary text-white font-bold rounded-xl disabled:opacity-50">
              {transferring ? t('goals.saving') : t('accounts.transferFunds')}
            </button>
          </div>
        </div>
      )}

      {/* --- Share account details --- */}
      {shareAccount && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-end sm:items-center justify-center p-4" onClick={() => setShareAccount(null)}>
          <div className="bg-white w-full max-w-sm rounded-2xl p-5 space-y-3 max-h-[85vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-black text-primary">{t('accounts.shareDetailsFor', { name: shareAccount.name })}</h3>

            <div className="space-y-2">
              {shareAccount.accountNumber && (
                <label className="flex items-center gap-2 text-xs font-bold text-on-surface">
                  <input type="checkbox" checked={shareIncludeNumber} onChange={(e) => setShareIncludeNumber(e.target.checked)} className="w-4 h-4" />
                  {t('accounts.shareIncludeFullNumber')}
                </label>
              )}
              <label className="flex items-center gap-2 text-xs font-bold text-on-surface">
                <input type="checkbox" checked={shareIncludeBalance} onChange={(e) => setShareIncludeBalance(e.target.checked)} className="w-4 h-4" />
                {t('accounts.shareIncludeBalance')}
              </label>
            </div>

            <pre className="w-full bg-surface rounded-xl p-3 text-xs text-on-surface whitespace-pre-wrap font-sans">{shareText_(shareAccount)}</pre>

            {shareResult && <p className="text-xs text-success font-bold">{shareResult}</p>}
            <button onClick={handleShare} className="w-full py-3 bg-primary text-white font-bold rounded-xl flex items-center justify-center gap-1.5">
              <span className="material-symbols-outlined text-[16px]">share</span>
              {t('accounts.shareDetails')}
            </button>
            <button onClick={() => setShareAccount(null)} className="w-full py-2 text-xs font-bold text-text-muted">{t('common.close')}</button>
          </div>
        </div>
      )}

      {/* --- "Why are we asking for this?" explainer --- */}
      {showInfo && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-end sm:items-center justify-center p-4" onClick={() => setShowInfo(false)}>
          <div className="bg-white w-full max-w-sm rounded-2xl p-5 space-y-4 max-h-[85vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-primary text-2xl">info</span>
              <h3 className="text-base font-black text-primary">{t('accounts.whyWeAsk')}</h3>
            </div>

            <div className="space-y-1">
              <p className="text-[10px] font-bold text-text-muted uppercase tracking-wider">{t('accounts.whyTitle')}</p>
              <p className="text-sm text-on-surface leading-relaxed">{t('accounts.whyBody')}</p>
            </div>

            <div className="space-y-1">
              <p className="text-[10px] font-bold text-text-muted uppercase tracking-wider">{t('accounts.howUsedTitle')}</p>
              <ul className="text-sm text-on-surface leading-relaxed list-disc pl-4 space-y-1">
                <li>{t('accounts.howUsed1')}</li>
                <li>{t('accounts.howUsed2')}</li>
                <li>{t('accounts.howUsed3')}</li>
              </ul>
            </div>

            <div className="bg-success/10 border border-success/30 rounded-xl p-3 space-y-1">
              <p className="text-xs font-black text-success flex items-center gap-1.5">
                <span className="material-symbols-outlined text-[16px]">lock</span>
                {t('accounts.privacyTitle')}
              </p>
              <p className="text-xs text-on-surface leading-relaxed">{t('accounts.privacyBody')}</p>
            </div>

            <button onClick={() => setShowInfo(false)} className="w-full py-3 bg-primary text-white font-bold rounded-xl">
              {t('common.close')}
            </button>
          </div>
        </div>
      )}

      {/* --- Account history --- */}
      {historyAccount && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setHistoryAccount(null)}>
          <div className="bg-white w-full max-w-sm rounded-2xl p-5 space-y-3 max-h-[85vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="text-base font-black text-primary">{t('accounts.historyFor', { name: historyAccount.name })}</h3>
              <button onClick={() => setHistoryAccount(null)} className="p-1 text-text-muted hover:bg-surface rounded-full">
                <span className="material-symbols-outlined text-[18px] block">close</span>
              </button>
            </div>
            {logEntries.length === 0 ? (
              <p className="text-xs text-text-muted text-center py-6">{t('accounts.noHistoryYet')}</p>
            ) : (
              <div className="space-y-2">
                {logEntries.map((e, idx) => (
                  <div key={e.id} className="bg-surface rounded-xl p-3 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-bold text-text-muted">{(e.createdAt || '').slice(0, 16).replace('T', ' ')} · {e.createdByName}</span>
                      <span className="text-xs font-bold text-primary">
                        {getCurrencySymbol(historyAccount.currency)}{formatAmountCompact(fromMinorUnits(e.balanceBeforeMinor), historyAccount.currency, profile?.numberSystem)}
                        {' → '}
                        {getCurrencySymbol(historyAccount.currency)}{formatAmountCompact(fromMinorUnits(e.balanceAfterMinor), historyAccount.currency, profile?.numberSystem)}
                      </span>
                    </div>
                    {e.note && <p className="text-[10px] text-text-muted">{e.note}</p>}
                    {e.allocationChanges.filter((c: any) => c.beforePct !== c.afterPct).map((c: any, i: number) => (
                      <p key={i} className="text-[10px] text-text-muted">
                        {c.goalName}: {c.beforePct}% ({getCurrencySymbol(historyAccount.currency)}{formatAmountCompact(fromMinorUnits(c.beforeAmountMinor), historyAccount.currency, profile?.numberSystem)})
                        {' → '}
                        {c.afterPct}% ({getCurrencySymbol(historyAccount.currency)}{formatAmountCompact(fromMinorUnits(c.afterAmountMinor), historyAccount.currency, profile?.numberSystem)})
                      </p>
                    ))}
                    {e.images?.length > 0 && (
                      <div className="flex gap-1.5 pt-1">
                        {e.images.map((src: string, i: number) => (
                          <button key={i} type="button" onClick={() => setHistoryLightbox(src)} className="w-12 h-12 rounded-lg overflow-hidden border border-border-subtle shrink-0">
                            <img src={src} alt="" className="w-full h-full object-cover" />
                          </button>
                        ))}
                      </div>
                    )}
                    {/* Undo — only ever the most recent entry (idx 0): reverting an older one would
                        need a "restore to a past state" that wipes every later change. */}
                    {idx === 0 && canEditAccount(historyAccount) && (
                      confirmUndo ? (
                        <div className="pt-1 space-y-1.5">
                          <p className="text-[10px] font-bold text-text-muted">{t('accounts.undoConfirm')}</p>
                          {undoError && <p className="text-[10px] font-bold text-error">{undoError}</p>}
                          <div className="flex gap-2">
                            <button
                              type="button" onClick={handleUndoLatest} disabled={undoBusy}
                              className="flex-1 py-1.5 rounded-lg bg-error/10 text-error text-[11px] font-bold disabled:opacity-50"
                            >
                              {undoBusy ? t('goals.saving') : t('accounts.undoConfirmYes')}
                            </button>
                            <button
                              type="button" onClick={() => { setConfirmUndo(false); setUndoError(null); }} disabled={undoBusy}
                              className="flex-1 py-1.5 rounded-lg border border-border-subtle text-text-muted text-[11px] font-bold disabled:opacity-50"
                            >
                              {t('common.cancel')}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button" onClick={() => setConfirmUndo(true)}
                          className="pt-1 flex items-center gap-1 text-[11px] font-bold text-text-muted hover:text-error"
                        >
                          <span className="material-symbols-outlined text-[14px]">undo</span>
                          {t('accounts.undoLatest')}
                        </button>
                      )
                    )}
                  </div>
                ))}
              </div>
            )}
            <button onClick={() => setHistoryAccount(null)} className="w-full py-2 text-xs font-bold text-text-muted">{t('common.close')}</button>
          </div>
        </div>
      )}
      {historyLightbox && <ImageLightbox src={historyLightbox} onClose={() => setHistoryLightbox(null)} />}

      {/* --- Delete account confirmation --- */}
      {deletingAccount && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => !deleting && setDeletingAccount(null)}>
          <div className="bg-white w-full max-w-sm rounded-2xl p-5 space-y-4 text-center max-h-[85vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <span className="material-symbols-outlined text-error text-4xl">warning</span>
            <p className="text-sm text-on-surface">{t('accounts.confirmDelete', { name: deletingAccount.name })}</p>
            {deleteError && <p className="text-xs text-error font-bold">{deleteError}</p>}
            <button onClick={handleDeleteAccount} disabled={deleting} className="w-full py-3 bg-error text-white font-bold rounded-xl disabled:opacity-50">
              {deleting ? t('goals.saving') : t('accounts.deleteAccount')}
            </button>
            <button onClick={() => setDeletingAccount(null)} disabled={deleting} className="w-full py-2 text-xs font-bold text-text-muted">{t('common.close')}</button>
          </div>
        </div>
      )}
    </div>
  );
}
