import React, { useState } from 'react';
import CategoryBadge from '../components/CategoryBadge';
import { useNavigate, useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { db, trackEvent } from '../lib/firebase';
import { collection, query, where, doc, setDoc, updateDoc, increment, getDoc, arrayRemove } from 'firebase/firestore';
import { useCollection, useDocument } from 'react-firebase-hooks/firestore';
import { motion, AnimatePresence } from 'motion/react';
import { clsx } from 'clsx';
import { updateGlobalStats } from '../services/statsService';
import { notifyGroupActivity } from '../lib/notifyGroupActivity';
import { fireWrite } from '../lib/offlineWrite';
import { recordSettlement } from '../lib/recordSettlement';
import { claimPoints } from '../lib/pointsApi';
import ImageAttachments from '../components/ImageAttachments';
import FrequencyPicker from '../components/FrequencyPicker';
import { FrequencyConfig, nextOccurrenceAfter, sanitizeFrequencyConfig } from '../lib/frequency';
import { todayLocalDateString, currentLocalMonthKey } from '../lib/dateUtils';
import { getParentPath } from '../lib/navigationParents';
import { evaluateAmountSum, hasAmountSumOperator } from '../lib/amountMath';
import { markExpenseAdded } from '../lib/recentlyAddedExpenses';
import AddFamilyMemberPrompt from '../components/AddFamilyMemberPrompt';
import GroupQuickActionsMenu from '../components/GroupQuickActionsMenu';
import PayerPicker from '../components/PayerPicker';

import ReceiptBanner, { type ReceiptInfo } from '../components/ReceiptBanner';
import { useLook } from '../lib/look';
import { useBuckets, recordBucketEntry, getLastBucket, setLastBucket } from '../lib/expenseBuckets';
import BucketPickerRow from '../components/BucketPickerRow';
import { getCurrencySymbol, EXPENSE_CATEGORIES, INCOME_CATEGORIES, getCategoryClassification, getGroupCategories, getCategoryNameOverride } from '../lib/constants';
import { buildRoster, placeholderRows } from '../lib/groupParticipants';
import InviteSplitNudge, { nudgeIsDue, type SplitNudge } from '../components/InviteSplitNudge';
import { useLanguage } from '../context/LanguageContext';
import VoiceExpenseSheet from '../components/VoiceExpenseSheet';
import { speechAvailableHere } from '../lib/speech';
import { parseSpokenExpense, type SpokenStructured } from '../lib/voiceExpense';

const CATEGORIES = EXPENSE_CATEGORIES;
const LAST_EXPENSE_GROUP_KEY = 'fl_last_expense_group';

// First-time guided flow through this form — same engine as CreateGroup.tsx / GoalWizard.tsx /
// AccountsHub.tsx's Add Account modal (progressive reveal, a glow highlight directly on the real
// field via the shared `.fl-tour-glow` CSS class, no floating tooltip card). Only runs when
// `?guide=1` arrives with none of this screen's OTHER deep-link params also present — a real poke/
// reminder/settle-up/group-tile link should always behave normally, never accidentally launch the
// walkthrough. 'favorite' and 'split' both auto-skip themselves when there's nothing to act on
// (see the effect below) — no favorites saved yet, or the group has splitting off / too few
// members.
const GUIDE_STEPS = ['amount', 'description', 'category', 'favorite', 'group', 'recurring', 'split'] as const;
type GuideStepId = typeof GUIDE_STEPS[number];

export default function AddExpense() {
  const navigate = useNavigate();
  const location = useLocation();
  const { user, profile } = useAuth();
  const look = useLook();
  // open with the amount field ready to type in (a value already filled in, e.g. from a receipt or voice, is selected so typing replaces it)
  const amountInputRef = React.useRef<HTMLInputElement>(null);
  // Focused the moment the screen mounts (while the tap that opened it still counts as a user action, which phones need before they show the keyboard),
  // then again shortly after in case the slide-in animation took the first attempt.
  React.useLayoutEffect(() => {
    const go = () => { const el = amountInputRef.current; if (el && document.activeElement !== el) { el.focus({ preventScroll: true }); el.select(); } };
    go();
    const ids = [120, 350].map((ms) => window.setTimeout(go, ms));
    return () => ids.forEach((id) => window.clearTimeout(id));
  }, []);
  const { t } = useLanguage();
  const [searchParams] = useSearchParams();
  const handleClose = () => navigate(getParentPath(location.pathname));

  // Pre-fills from a poke, expense-reminder notification tap, or a group tile's own "Add
  // Expense" icon (see pushNotifications.ts / Dashboard.tsx) — all link here as
  // /add-expense?groupId=...&category=...&amount=.... A groupId arriving this way locks the
  // group (no picker shown) since the caller already made that choice; everything else given
  // is filled in, the rest left for the user to complete.
  const [groupId, setGroupId] = useState(() => searchParams.get('groupId') || '');
  const [groupLocked, setGroupLocked] = useState(() => !!searchParams.get('groupId'));
  const [amount, setAmount] = useState(() => searchParams.get('amount') || '');
  const [description, setDescription] = useState(() => searchParams.get('description') || '');
  const [entryType, setEntryType] = useState<'expense' | 'income'>('expense');
  const [category, setCategory] = useState(() => searchParams.get('category') || 'food');
  const paymentMethod = 'cash';
  // A shared payment receipt (see ReceiptShare.tsx) can pre-fill the payment date as ?date=YYYY-MM-DD.
  const [date, setDate] = useState(() => {
    const d = searchParams.get('date');
    return d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : todayLocalDateString();
  });
  const [time, setTime] = useState(() => { const n = new Date(); return `${String(n.getHours()).padStart(2, '0')}:${String(n.getMinutes()).padStart(2, '0')}`; });
  const [loading, setLoading] = useState(false);
  const [splitOpen, setSplitOpen] = useState(false);
  // Expense bucket (bank / UPI / card / cash) this entry is paid from. '' = not chosen yet (use the last one), 'none' = not tracked.
  const { buckets: myBuckets } = useBuckets(user?.uid);
  const [bucketChoice, setBucketChoice] = useState('');
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [showSuccess, setShowSuccess] = useState(false);
  // Invite-flow spec's second trigger: same one-tap invite prompt as CreateGroup.tsx's
  // ?justCreated=1, fired instead on a user's genuinely first-ever LOGGED expense (detected below
  // via profile.lastExpenseAddedAt being unset going into this save — already-active users never
  // trigger it again, since that field is long since set for them).
  const [invitePromptGroupId, setInvitePromptGroupId] = useState<string | null>(null);
  const [closeAfterInvitePrompt, setCloseAfterInvitePrompt] = useState(false);
  const [splitNudge, setSplitNudge] = useState<SplitNudge | null>(null);
  const [showVoice, setShowVoice] = useState(false);
  const [voiceHeard, setVoiceHeard] = useState<string | null>(null);

  const [paidBy, setPaidBy] = useState('');
  // Multiple payers ("we both chipped in for this") — deliberately separate atoms from paidBy
  // rather than replacing it; a single-payer expense is written exactly as before with these
  // simply unused. See PayerPicker.tsx's own header comment for why this is a shared component.
  const [payerMode, setPayerMode] = useState<'single' | 'multiple'>('single');
  const [payerIds, setPayerIds] = useState<string[]>([]);
  const [payerAmounts, setPayerAmounts] = useState<Record<string, number>>({});
  const [splitMembers, setSplitMembers] = useState<string[]>([]);
  const [splitType, setSplitType] = useState<'equally' | 'percentage' | 'amount'>('equally');
  const [memberSplits, setMemberSplits] = useState<Record<string, number>>({});
  // A receipt shared from another app (ReceiptShare.tsx) arrives as router state, already compressed.
  const [images, setImages] = useState<string[]>(() => {
    const shared = (location.state as { receiptImages?: unknown } | null)?.receiptImages;
    return Array.isArray(shared) ? shared.filter((x): x is string => typeof x === 'string') : [];
  });

  // Inline "add a member" for split-enabled groups — lets the user add a placeholder trip
  // participant (someone not on the app yet) right from the split picker, without navigating
  // away to Manage Group. Writes straight to the live `groups` doc, so `groupMembers` (built via
  // buildRoster, above) picks the new name up automatically via the existing useCollection query.
  const [addingSplitMember, setAddingSplitMember] = useState(false);
  const [newSplitMemberName, setNewSplitMemberName] = useState('');
  const [addingSplitMemberBusy, setAddingSplitMemberBusy] = useState(false);
  const [addSplitMemberError, setAddSplitMemberError] = useState<string | null>(null);

  // Optional "also make this recurring" — creates a normal recurringExpenses rule (same schema
  // RecurringExpenses.tsx writes) alongside the one-time entry being saved right now, so a user
  // doesn't have to separately visit Recurring Expenses to set up next month's rent right after
  // paying this month's. Expense-only (recurringExpenses has no income variant) — the toggle is
  // hidden entirely for entryType 'income'. Defaults dayOfMonth to today's date, since the rule
  // is most often meant to repeat "this same day, going forward."
  const [makeRecurring, setMakeRecurring] = useState(false);
  const [recurFreqConfig, setRecurFreqConfig] = useState<FrequencyConfig>(() => ({ frequency: 'monthly', dayOfMonth: new Date().getDate() }));
  const [isFavorite, setIsFavorite] = useState(false);

  // A "Scheduled" expense reminder (ExpenseReminders.tsx) can carry preset photos, but those are
  // base64 data URIs — too large for a push payload or URL query string — so only the reminder's
  // own doc id arrives via ?reminderId=..., and this fetches it once to pull presetImages in.
  const reminderId = searchParams.get('reminderId');
  React.useEffect(() => {
    if (!reminderId) return;
    getDoc(doc(db, 'expenseReminders', reminderId))
      .then((snap) => {
        const presetImages = snap.data()?.presetImages;
        if (Array.isArray(presetImages) && presetImages.length > 0) setImages(presetImages);
      })
      .catch((err) => console.error('Failed to load reminder preset photo:', err));
  }, [reminderId]);

  const [membershipsValue] = useCollection(
    user ? query(collection(db, 'members'), where('userId', '==', user.uid)) : null
  );

  const memberships = membershipsValue?.docs.map(doc => doc.data()) || [];
  const groupIds = memberships.map((m: any) => m.groupId);

  const [groupsValue] = useCollection(
    groupIds.length > 0 ? query(collection(db, 'groups'), where('__name__', 'in', groupIds)) : null
  );

  const allMyGroups = groupsValue?.docs.map(doc => ({ id: doc.id, ...doc.data() })) || [] as any[];
  // A Payments group is a record of payments between members, not a place for expenses: it is never offered here.
  const groups = allMyGroups.filter((g: any) => g.groupType !== 'payments');
  // A link or shortcut that points at a Payments group goes to its own add-a-payment form instead
  const paymentsGroupTarget = groupId && allMyGroups.some((g: any) => g.id === groupId && g.groupType === 'payments') ? groupId : '';
  React.useEffect(() => {
    if (paymentsGroupTarget) navigate(`/groups/${paymentsGroupTarget}?add=1`, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paymentsGroupTarget]);
  // Archived groups stay fully usable if one is already selected (a deep link, or a favorite that
  // happened to get archived later) — only the picker's own option list hides them, so you can't
  // newly pick one to log an expense against.
  const selectableGroups = groups.filter((g: any) => !g.archived);

  React.useEffect(() => {
    if (groups.length === 1 && !groupId) {
      setGroupId(groups[0].id);
    }
  }, [groups, groupId]);

  // Always start on the group the person last used (still changeable). A link that names a group (a group's own Add button, a payment reminder)
  // and the first-time guide keep what they ask for.
  const fromReceipt = !!(location.state as { fromReceipt?: boolean } | null)?.fromReceipt;
  const receiptInfo = (location.state as { receipt?: ReceiptInfo } | null)?.receipt;
  React.useEffect(() => {
    if (groupId || searchParams.get('guide') === '1') return;
    let last = '';
    try { last = localStorage.getItem(LAST_EXPENSE_GROUP_KEY) || ''; } catch { /* private mode etc. */ }
    if (last && groups.some((g: any) => g.id === last && !g.archived)) setGroupId(last);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, groupId]);
  // remembered the moment a group is chosen, not only after saving
  React.useEffect(() => {
    if (!groupId) return;
    try { localStorage.setItem(LAST_EXPENSE_GROUP_KEY, groupId); } catch { /* ignore */ }
  }, [groupId]);

  const [groupMembersValue] = useCollection(
    groupId ? query(collection(db, 'members'), where('groupId', '==', groupId)) : null
  );
  const groupMembersReal = groupMembersValue?.docs.map(doc => ({ id: doc.id, ...doc.data() })) || [] as any[];
  // `groupMembers` for the split pickers = real members + this group's placeholder trip
  // participants (name-only people who can still owe a share — see lib/groupParticipants.ts).
  // Their id flows straight into splitInfo.splits[].userId / paidBy; the balance engine already
  // handles it, and Settlements/QuickView resolve the name via the same participant map.
  const groupMembers = buildRoster(groupMembersReal, groups.find((g: any) => g.id === groupId));

  const handleAddSplitMember = async () => {
    const name = newSplitMemberName.trim();
    if (!name || !groupId || !user || addingSplitMemberBusy) return;
    setAddingSplitMemberBusy(true);
    setAddSplitMemberError(null);
    try {
      const id = doc(collection(db, 'groups')).id; // reuse Firestore's id generator for a safe key
      await updateDoc(doc(db, 'groups', groupId), {
        [`participants.${id}`]: { name, addedBy: user.uid, linkedUserId: null, createdAt: new Date().toISOString() },
      });
      // They were just added specifically to be part of this expense — include them right away.
      setSplitMembers((prev) => [...prev, id]);
      setNewSplitMemberName('');
      setAddingSplitMember(false);
    } catch (err) {
      console.error('Failed to add split participant:', err);
      setAddSplitMemberError(t('addExpense.addParticipantFailed'));
    } finally {
      setAddingSplitMemberBusy(false);
    }
  };

  // A "settle up" deep link from Settlements.tsx's who-owes-who view or a payment-reminder tap
  // (see server.ts's /api/settlement-reminder and pushNotifications.ts/FeedList.tsx's
  // `settlement_reminder` routing) — arrives as ?settleWith=<uid>&amount=<debt>&groupId=<id>.
  // Rather than the usual "split equally among everyone," the whole amount goes to just that one
  // person: paidBy defaults to the signer-in (the person paying back, matching the default below),
  // and the single split target IS the person being paid, for exactly the debt amount — recording
  // this expense nets their balance back toward zero, the same shape a real settlement takes.
  const settleWith = searchParams.get('settleWith');
  React.useEffect(() => {
    if (user && !paidBy) {
      setPaidBy(user.uid);
    }
    if (groupMembers.length > 0 && splitMembers.length === 0) {
      if (settleWith) {
        setSplitType('amount');
        setSplitMembers([settleWith]);
        setMemberSplits({ [settleWith]: parseFloat(amount) || 0 });
      } else {
        setSplitMembers(groupMembers.map(m => m.userId));
      }
    }
  }, [user, paidBy, groupMembers, splitMembers, settleWith, amount]);


  const selectedGroup = groups.find(g => g.id === groupId);
  // Only when the person paying is the signed-in person alone (not someone else, not several people), and the bucket is in the group's currency.
  const iPayAlone = payerMode === 'single' && (!paidBy || paidBy === user?.uid) && !searchParams.get('settleWith');
  const bucketChoices = iPayAlone ? myBuckets.filter((b) => b.currency === selectedGroup?.currency && !(b.kind === 'card' && entryType === 'income')) : [];
  const wantedBucketId = bucketChoice || getLastBucket(user?.uid);
  const activeBucket = bucketChoices.find((b) => b.id === wantedBucketId) || null;
  // "Add a friend or family member" under who paid, opening the same invite sheet as the group page, without leaving this expense
  const [showInviteSheet, setShowInviteSheet] = useState(false);
  // Blank (not a "$" default) until a group is actually selected, since there's no currency
  // to show yet — getCurrencySymbol()'s own "$" fallback is meant for contexts that always
  // have a group, which isn't true here before the user's picked one.
  const currencySymbol = groupId ? getCurrencySymbol(selectedGroup?.currency) : '';
  const evaluatedAmount = evaluateAmountSum(amount);

  // Settling up: the whole amount typed goes to the person being paid, so changing it (paying back only part of what is owed) keeps that one split
  // equal to the amount. The rest simply stays owed, because the balances are worked out from what was actually paid.
  React.useEffect(() => {
    if (settleWith && splitType === 'amount' && splitMembers.length === 1 && splitMembers[0] === settleWith && evaluatedAmount !== null && evaluatedAmount !== undefined) {
      const next = Number.isFinite(evaluatedAmount) ? evaluatedAmount : 0;
      setMemberSplits((prev) => (prev[settleWith] === next ? prev : { [settleWith]: next }));
    }
  }, [settleWith, splitType, splitMembers, evaluatedAmount]);
  const voiceAvailable = speechAvailableHere();
  // Group-aware: hides whatever this group's admin has hidden and appends its custom categories —
  // falls back to the raw global list before a group is picked (nothing to scope it to yet).
  const activeCategories = groupId ? getGroupCategories(selectedGroup, entryType === 'income' ? 'income' : 'expense') : (entryType === 'income' ? INCOME_CATEGORIES : CATEGORIES);

  // "Talk to add": fills the form from a spoken sentence. Only fields that were actually heard are changed, and nothing is saved here.
  const applySpoken = (sentence: string, _alternatives?: string[], structured?: SpokenStructured) => {
    const incomeAllowed = !!selectedGroup?.incomeEnabled;
    const wantIncome = (structured && structured.amount ? structured.isIncome : parseSpokenExpense(sentence, [...INCOME_CATEGORIES], new Date()).isIncome) && incomeAllowed;
    const list = wantIncome ? INCOME_CATEGORIES : activeCategories;
    let parsed = parseSpokenExpense(sentence, list as any, new Date());
    if (structured && structured.amount) {
      // The voice service listened to the recording itself: use what it read out, and fill any gap from the words.
      const stCategory = structured.categoryId && (list as any[]).some((c) => c.id === structured.categoryId) ? structured.categoryId : undefined;
      parsed = {
        amount: structured.amount,
        description: structured.description || parsed.description,
        categoryId: stCategory || parsed.categoryId,
        date: structured.date || parsed.date,
        isIncome: wantIncome,
      };
    }
    if (parsed.amount) setAmount(String(parsed.amount));
    if (parsed.description) setDescription(parsed.description);
    if (parsed.date) setDate(parsed.date);
    if (wantIncome && entryType !== 'income') setEntryType('income');
    // Changing the entry type resets the category (see the effect below), so the heard category is applied just after it.
    if (parsed.categoryId) window.setTimeout(() => setCategory(parsed.categoryId!), wantIncome ? 60 : 0);
    setVoiceHeard(sentence);
    setFormErrors({});
  };
  // Words spoken on a mic outside this screen (the Add Expense button's mic, or a group's) arrive with the navigation.
  const spokenOnArrival = (location.state as { voiceText?: string } | null)?.voiceText;
  const spokenApplied = React.useRef(false);
  React.useEffect(() => {
    if (spokenOnArrival && !spokenApplied.current) {
      spokenApplied.current = true;
      applySpoken(spokenOnArrival);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spokenOnArrival]);

  // Income isn't split, and its categories are a different list — switching type resets the
  // category to the new list's first option (skipped on initial mount, so a category arriving
  // via ?category=... from a poke/reminder link isn't immediately clobbered), and switching to
  // a group without income tracking enabled falls back to 'expense' so the form never gets
  // stuck in an unreachable state.
  const mountedRef = React.useRef(false);
  React.useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    setCategory(activeCategories[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entryType]);
  React.useEffect(() => {
    if (!selectedGroup?.incomeEnabled) setEntryType('expense');
  }, [selectedGroup?.incomeEnabled]);

  // Shows the group's remaining monthly budget as the amount is typed, so members see the
  // impact of what they're about to add before submitting.
  const monthKey = currentLocalMonthKey();
  const [budgetValue] = useDocument(groupId ? doc(db, 'groupBudgets', `${groupId}_${monthKey}`) : null);
  const budget = budgetValue?.data();
  const [groupExpensesForBudgetValue] = useCollection(
    groupId ? query(collection(db, 'expenses'), where('groupId', '==', groupId)) : null
  );
  // Budget tracks spending only — income entries are excluded outright rather than netted
  // against spend (matching the same fix in Dashboard.tsx/ManageGroup.tsx's budget bars), so
  // logging income this month can't make the live remaining-budget preview look more under
  // control than it actually is.
  const monthSpendSoFar = React.useMemo(() => {
    return (groupExpensesForBudgetValue?.docs || [])
      .map((d) => d.data())
      .filter((e: any) => typeof e.date === 'string' && e.date.startsWith(monthKey) && e.type !== 'income')
      .reduce((sum, e: any) => sum + (e.amount || 0), 0);
  }, [groupExpensesForBudgetValue, monthKey]);
  // Same idea, scoped to whichever category is currently selected — only meaningful if that
  // category actually has a % of the budget set aside for it (ManageGroup's Split by Category);
  // otherwise there's no per-category cap to preview against.
  const categoryBudgetPct = (budget?.categoryAllocations as Record<string, number> | undefined)?.[category] || 0;
  const categorySpendSoFar = React.useMemo(() => {
    return (groupExpensesForBudgetValue?.docs || [])
      .map((d) => d.data())
      .filter((e: any) => typeof e.date === 'string' && e.date.startsWith(monthKey) && e.type !== 'income' && e.category === category)
      .reduce((sum, e: any) => sum + (e.amount || 0), 0);
  }, [groupExpensesForBudgetValue, monthKey, category]);

  // Browse-and-reuse favorites — shared across every group the user belongs to (any member's
  // favorite, `favoritedBy` non-empty, regardless of WHICH member(s) starred it or who originally
  // added the underlying expense), so this needs to work even before a group is picked here — a
  // per-selected-group query (like the budget one above) would show nothing until then. Firestore
  // caps `in` at 30 values; not chunked further here, matching how this app's other "across all my
  // groups" queries (e.g. GroupExpenses.tsx's "all groups" view) already handle that same cap.
  // Once a group is picked, its favorites come from the group listener above (budgetValue's query already holds that
  // group's expenses) — so this all-groups query only runs while no group is chosen yet. Previously both ran together,
  // re-reading every expense of every group each time this screen opened.
  const [allGroupsFavoritesValue] = useCollection(
    !groupId && groupIds.length > 0 ? query(collection(db, 'expenses'), where('groupId', 'in', groupIds.slice(0, 30))) : null,
  );
  const favoritesValue = groupId ? groupExpensesForBudgetValue : allGroupsFavoritesValue;
  const favorites = React.useMemo(() => {
    const favs = (favoritesValue?.docs || [])
      .map((d) => ({ id: d.id, ...d.data() } as any))
      .filter((exp) => (exp.favoritedBy || []).length > 0)
      // Once a group is picked, narrow to just that group's favorites — browsing across every
      // group is only useful before you've committed to one.
      .filter((exp) => !groupId || exp.groupId === groupId);
    return favs.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()).slice(0, 20);
  }, [favoritesValue, groupId]);
  const [showFavorites, setShowFavorites] = useState(false);

  const handlePickFavorite = (fav: any) => {
    if (guideActive('favorite')) goToNextGuideStep();
    setDescription(fav.description || '');
    setAmount(fav.amount != null ? String(fav.amount) : '');
    // A favorited income entry needs the type switched too, or its category id (drawn from
    // INCOME_CATEGORIES) won't match anything in the expense category grid this leaves active.
    setEntryType(fav.type === 'income' ? 'income' : 'expense');
    if (fav.category) setCategory(fav.category);
    // Respects the same lock a deep-linked groupId already imposes elsewhere in this form — a
    // favorite from a different group shouldn't silently reassign where a poke/reminder link was
    // explicitly pointed.
    if (!groupLocked && fav.groupId) setGroupId(fav.groupId);
    setShowFavorites(false);
  };

  // "Delete" here means removing MY OWN vote from this shared favorite (same as the star toggle
  // everywhere else in the app) — if other members still have it starred, it correctly stays
  // visible to them; it only fully disappears once nobody has it favorited any more.
  const handleRemoveFavorite = async (fav: any, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!user) return;
    try {
      await updateDoc(doc(db, 'expenses', fav.id), { favoritedBy: arrayRemove(user.uid) });
    } catch (err) {
      console.error('Failed to remove favorite:', err);
    }
  };

  const guide = searchParams.get('guide') === '1' && !searchParams.get('groupId') && !searchParams.get('settleWith') && !searchParams.get('reminderId');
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
  const splitApplies = entryType === 'expense' && !!selectedGroup?.splitEnabled && groupMembers.length > 0;
  // Nothing to act on for these two steps in every case — skip straight past rather than showing
  // an empty/inapplicable step: 'favorite' still has value with zero favorites (it explains the
  // star toggle), so that one is NOT auto-skipped; 'split' truly has nothing to show when the
  // group doesn't split expenses (or this is income), so that one is.
  React.useEffect(() => {
    if (guide && currentGuideStep === 'split' && !splitApplies) goToNextGuideStep();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guide, currentGuideStep, splitApplies]);

  // Description autocomplete — reuses the SAME query already loaded for the budget-remaining
  // calculation above (all of this group's expenses), so this costs nothing extra to add.
  const historicDescriptions = React.useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    (groupExpensesForBudgetValue?.docs || []).forEach((d) => {
      const desc = (d.data() as any).description;
      if (!desc || seen.has(desc.toLowerCase())) return;
      seen.add(desc.toLowerCase());
      list.push(desc);
    });
    return list;
  }, [groupExpensesForBudgetValue]);
  const [descriptionFocused, setDescriptionFocused] = useState(false);
  const descriptionSuggestions = React.useMemo(() => {
    const typed = description.trim().toLowerCase();
    if (!typed) return [];
    return historicDescriptions
      .filter((d) => d.toLowerCase().includes(typed) && d.toLowerCase() !== typed)
      .slice(0, 5);
  }, [description, historicDescriptions]);

  // `keepOpen` (Save & Add More) resets the form and stays on this screen for another entry;
  // otherwise (plain Save) it closes back to wherever this screen was opened from right after —
  // either way, markExpenseAdded() below hands the just-saved id off to Dashboard.tsx so the
  // group tile can highlight it (and auto-expand to show it) the moment the user actually gets
  // back there, whether that's this same save or after several more "Save & Add More" rounds.
  const handleSave = async (keepOpen: boolean) => {
    if (loading || !user) return;
    const nextErrors: Record<string, string> = {};
    if (!amount || !evaluatedAmount || evaluatedAmount <= 0) nextErrors.amount = t('addExpense.errorAmount');
    if (!groupId) nextErrors.group = t('addExpense.errorGroup');
    if (!description.trim()) nextErrors.description = t('addExpense.errorDescription');
    setFormErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    const isIncome = entryType === 'income';
    const isFirstExpenseEver = !isIncome && !profile?.lastExpenseAddedAt && !profile?.hasSeenFirstExpenseInvitePrompt;

    if (!isIncome && selectedGroup?.splitEnabled) {
      if (splitMembers.length === 0) {
        alert('Please select at least one member to split with');
        return;
      }
      if (splitType === 'percentage') {
        if (splitMembers.some((uid) => (memberSplits[uid] || 0) < 0)) {
          alert('Split percentages cannot be negative.');
          return;
        }
        const totalPct = splitMembers.reduce((sum, uid) => sum + (memberSplits[uid] || 0), 0);
        if (Math.abs(totalPct - 100) > 0.001) {
          alert(`Total percentage must be exactly 100%. Current: ${totalPct}%`);
          return;
        }
      } else if (splitType === 'amount') {
        if (splitMembers.some((uid) => (memberSplits[uid] || 0) < 0)) {
          alert('Split amounts cannot be negative.');
          return;
        }
        const totalAmt = splitMembers.reduce((sum, uid) => sum + (memberSplits[uid] || 0), 0);
        const parsedAmount = evaluatedAmount;
        if (Math.abs(totalAmt - parsedAmount) > 0.01) {
          alert(`Total split amount must equal the expense amount (${currencySymbol}${parsedAmount.toFixed(2)}). Current split total: ${currencySymbol}${totalAmt.toFixed(2)}`);
          return;
        }
      }
    }

    // Same "amounts must add up to the total" validation the split-by-amount block above already
    // does, just for the payer side instead of the beneficiary side.
    if (payerMode === 'multiple') {
      if (payerIds.length === 0) {
        alert('Please select at least one payer.');
        return;
      }
      if (payerIds.some((uid) => (payerAmounts[uid] || 0) < 0)) {
        alert('Payer amounts cannot be negative.');
        return;
      }
      const totalPaid = payerIds.reduce((sum, uid) => sum + (payerAmounts[uid] || 0), 0);
      if (Math.abs(totalPaid - evaluatedAmount) > 0.01) {
        alert(`Total paid must equal the expense amount (${currencySymbol}${evaluatedAmount.toFixed(2)}). Current total: ${currencySymbol}${totalPaid.toFixed(2)}`);
        return;
      }
    }

    setLoading(true);
    try {
      // Paying someone back (opened from Settle or a payment reminder) is a payment between two people, not an expense: it is saved on its own and never
      // touches the group total, points or any report. It only moves the balance.
      if (settleWith && !isIncome) {
        const fromId = paidBy || user.uid;
        const nameOf = (id: string) => (groupMembers.find((m: any) => m.userId === id) as any)?.displayName || (id === user.uid ? profile?.displayName || user.displayName : '') || 'Someone';
        recordSettlement({
          groupId,
          groupName: selectedGroup?.name,
          currencyCode: selectedGroup?.currency,
          fromUid: fromId,
          fromName: nameOf(fromId),
          toUid: settleWith,
          toName: nameOf(settleWith),
          amount: evaluatedAmount,
          date,
          note: description,
          addedBy: user.uid,
          actorName: profile?.displayName || user.displayName || 'Someone',
          actorPhoto: profile?.photoURL || user.photoURL || '',
        });
        setShowSuccess(true);
        setAmount('');
        setDescription('');
        setFormErrors({});
        setTimeout(() => setShowSuccess(false), 3000);
        if (!keepOpen) handleClose();
        return;
      }

      // No transaction: transaction.get() requires a live server round trip and simply cannot
      // run at all while offline. Firestore write promises (setDoc/updateDoc) also don't resolve
      // until the server acks them — even though the write is already durably queued locally —
      // so they're fired via fireWrite() instead of awaited, letting this screen reset its
      // loading state and show success immediately rather than hanging until back online. The
      // group total uses increment() instead of a computed absolute value specifically so it
      // doesn't need to read the current total first — increments apply correctly server-side
      // regardless of what order multiple offline-queued expenses from different devices
      // eventually arrive in, which a read-then-write transaction can't offer offline anyway.
      const groupRef = doc(db, 'groups', groupId);
      const expenseRef = doc(collection(db, 'expenses'));
      const activityRef = doc(collection(db, 'activities'));

      // Multiple payers writes `payers` (each person's own real contribution) ALONGSIDE `paidBy`
      // (set to the first payer) — never `payers` alone. `paidBy` staying populated is what keeps
      // every older/not-yet-multi-payer-aware read path (CSV export, the AI prompt summary, etc.)
      // safe from a null reference, even though the balance engine (settleMath.ts's netBalances)
      // prefers `payers` when it's present.
      const expenseDoc: any = {
        groupId,
        amount: evaluatedAmount,
        description,
        category,
        date,
        ...(/^\d{2}:\d{2}$/.test(time) ? { time } : {}),
        paidBy: payerMode === 'multiple' ? (payerIds[0] || user.uid) : (paidBy || user.uid),
        ...(payerMode === 'multiple' && payerIds.length > 0
          ? { payers: payerIds.map((uid) => ({ userId: uid, amount: payerAmounts[uid] || 0 })) }
          : {}),
        paymentMethod,
        ...(activeBucket ? { bucketId: activeBucket.id } : {}),
        addedBy: user.uid,
        type: entryType,
        createdAt: new Date().toISOString(),
        favoritedBy: isFavorite ? [user.uid] : [],
        ...(images.length > 0 ? { images } : {}),      };

      if (!isIncome && selectedGroup?.splitEnabled) {
        let splits: any[] = [];
        const totalAmount = evaluatedAmount;

        if (splitType === 'equally') {
          const share = totalAmount / splitMembers.length;
          splits = splitMembers.map(uid => ({ userId: uid, amount: share }));
        } else if (splitType === 'amount') {
          splits = splitMembers.map(uid => ({ userId: uid, amount: memberSplits[uid] || 0 }));
        } else if (splitType === 'percentage') {
          splits = splitMembers.map(uid => ({
            userId: uid,
            percentage: memberSplits[uid] || 0,
            amount: (totalAmount * (memberSplits[uid] || 0)) / 100
          }));
        }

        expenseDoc.splitInfo = {
          splitType,
          splits
        };
      }

      fireWrite(
        setDoc(expenseRef, expenseDoc).then(() => {
          if (entryType === 'expense') claimPoints('expense_logged', { expenseId: expenseRef.id });
        }),
        'add expense',
      );
      if (activeBucket) {
        // moves the bucket's balance and writes its log row (private to this person)
        recordBucketEntry({
          bucket: activeBucket, expenseId: expenseRef.id, groupId, groupName: selectedGroup?.name,
          type: entryType, amount: evaluatedAmount, description, category, date, time,
        }).catch((err) => console.error('bucket entry failed', err));
      }
      if (user && bucketChoice) setLastBucket(user.uid, bucketChoice);
      trackEvent(isIncome ? 'income_added' : 'expense_added', { category, value: evaluatedAmount });
      // expenseRef.id is already known client-side (doc() generates it locally before the write
      // even lands) — no need to wait on fireWrite's promise for this hand-off.
      markExpenseAdded(groupId, expenseRef.id);

      // Income is tracked on a separate `totalIncome` field rather than folded (signed) into
      // `totalSpending` — that field is read/written in many places across this app (Dashboard,
      // ManageGroup, GroupExpenses' edit/delete/move flows, GroupAnalysisSummary), and giving it a
      // new "can go negative, means net inflow" meaning everywhere would be a much larger and
      // riskier change than keeping it as a plain expense total and having the few screens that
      // need "spend net of income" (per the chosen income scope) subtract totalIncome at display/
      // calc time instead.
      fireWrite(updateDoc(groupRef, {
        totalSpending: increment(isIncome ? 0 : evaluatedAmount),
        totalIncome: increment(isIncome ? evaluatedAmount : 0),
      }), 'update group total');

      fireWrite(setDoc(activityRef, {
        groupId,
        userId: user.uid,
        userName: profile?.displayName || user.displayName || 'Someone',
        userPhoto: profile?.photoURL || user.photoURL || '',
        type: isIncome ? 'add_income' : 'add_expense',
        description: `${profile?.displayName || user.displayName || 'Someone'} ${isIncome ? 'added income' : 'added an expense'}: ${description}`,
        data: {
          amount: evaluatedAmount,
          description,
          groupName: selectedGroup?.name,
          currencySymbol,
          currencyCode: selectedGroup?.currency
        },
        createdAt: new Date().toISOString()
      }), 'log expense activity');

      // Update global stats — income isn't spend, so it doesn't count toward the platform-wide
      // "expenses logged" / "value tracked" figures (see About.tsx's Platform Scale stats).
      if (!isIncome) {
        updateGlobalStats({ expenses: 1, amount: evaluatedAmount }).catch((err) => console.error('updateGlobalStats failed:', err));
      }

      // Used by the "haven't logged a spend in 2 days" reminder job.
      setDoc(doc(db, 'users', user.uid), { lastExpenseAddedAt: new Date().toISOString() }, { merge: true }).catch(
        (err) => console.error('lastExpenseAddedAt update failed:', err),
      );
      notifyGroupActivity({
        groupId,
        action: isIncome ? 'income_added' : 'added',
        description,
        amount: evaluatedAmount,
        actorName: profile?.displayName || user.displayName || 'Someone',
      });

      // "Also make this recurring" — the rule's first run is the next occurrence STRICTLY AFTER
      // today (nextOccurrenceAfter, not firstOccurrenceOnOrAfter), since today's instance is the
      // one-time entry already written above; using firstOccurrenceOnOrAfter here could land back
      // on today and double-charge this same expense on the very next cron run.
      if (makeRecurring) {
        const recurringRef = doc(collection(db, 'recurringExpenses'));
        const nextRunDate = nextOccurrenceAfter(recurFreqConfig, new Date()).toISOString();
        const recurringDoc: any = {
          userId: user.uid,
          groupId,
          type: entryType,
          category,
          description,
          amount: evaluatedAmount,
          ...sanitizeFrequencyConfig(recurFreqConfig),
          nextRunDate,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          active: true,
          createdAt: new Date().toISOString(),
          ...(images.length > 0 ? { images } : {}),
        };
        if (!isIncome && selectedGroup?.splitEnabled) {
          recurringDoc.splitType = splitType;
          recurringDoc.splitMembers = splitMembers;
          recurringDoc.memberSplits = memberSplits;
        }
        fireWrite(setDoc(recurringRef, recurringDoc), 'add recurring expense rule');
        notifyGroupActivity({
          groupId,
          action: 'recurring_created',
          description: description || getCategoryNameOverride(selectedGroup, category) || CATEGORIES.find((c) => c.id === category)?.name,
          amount: evaluatedAmount,
          actorName: profile?.displayName || user.displayName || 'Someone',
        });
      }

      // Remember the choices for next time: the group, and — for a shared receipt — what this payee means
      // to the user (description + category), keyed by the payee's UPI id.
      try { localStorage.setItem(LAST_EXPENSE_GROUP_KEY, groupId); } catch { /* ignore */ }
      const sharedTxnId = (location.state as { txnId?: string } | null)?.txnId;
      if (sharedTxnId) {
        // So sharing the same receipt again can warn that it was already added.
        setDoc(doc(db, 'receiptTxns', `${user.uid}_${sharedTxnId}`), { uid: user.uid, at: new Date().toISOString(), groupId }, { merge: true }).catch(() => {});
      }
      const sharedPayeeKey = (location.state as { payeeKey?: string } | null)?.payeeKey;
      if (sharedPayeeKey && description.trim()) {
        setDoc(
          doc(db, 'receiptPayees', user.uid),
          { map: { [sharedPayeeKey]: { d: description.trim(), c: category, at: new Date().toISOString() } } },
          { merge: true },
        ).catch((err) => console.error('Could not remember payee choice:', err));
      }

      setShowSuccess(true);
      setAmount('');
      setDescription('');
      setImages([]);
      setMakeRecurring(false);
      setIsFavorite(false);
      setFormErrors({});

      setTimeout(() => setShowSuccess(false), 3000);

      // A split that includes someone who only has a name in the group (no account yet): offer to send them the link right now.
      const nudge = (() => {
        if (isIncome || !selectedGroup?.splitEnabled) return null;
        const pending = placeholderRows(selectedGroup).filter((p) => splitMembers.includes(p.userId) && nudgeIsDue(groupId, p.displayName));
        if (pending.length === 0) return null;
        const share = (uid: string) => splitType === 'equally' ? evaluatedAmount / splitMembers.length : splitType === 'percentage' ? (evaluatedAmount * (memberSplits[uid] || 0)) / 100 : (memberSplits[uid] || 0);
        return {
          groupId, groupName: selectedGroup.name, names: pending.map((p) => p.displayName), description: description.trim(),
          shareText: pending.length === 1 ? `${pending[0].displayName}'s share is ${currencySymbol}${share(pending[0].userId).toFixed(2)}` : '',
        };
      })();

      if (isFirstExpenseEver) {
        setInvitePromptGroupId(groupId);
        setCloseAfterInvitePrompt(!keepOpen);
      } else if (nudge) {
        setSplitNudge(nudge);
        setCloseAfterInvitePrompt(!keepOpen);
      } else if (!keepOpen) {
        handleClose();
      }
    } catch (error) {
      console.error('Error saving expense:', error);
      alert('Failed to save expense');
    } finally {
      setLoading(false);
    }
  };

  // the phone's number keyboard has no plus or minus key, so sums like 500-50 or 20+30 need their own buttons (tapping the other one swaps the sign)
  const signButtons = (size: string) => (
    <>
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setAmount((v) => (v ? v.replace(/[+-]$/, '') + '+' : v))}
        aria-label="Add another amount"
        className={clsx('shrink-0 rounded-xl bg-success/10 text-success font-black leading-none flex items-center justify-center active:scale-90', size)}
      >
        +
      </button>
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setAmount((v) => (v ? v.replace(/[+-]$/, '') + '-' : v))}
        aria-label="Subtract an amount"
        className={clsx('shrink-0 rounded-xl bg-error/10 text-error font-black leading-none flex items-center justify-center active:scale-90', size)}
      >
        −
      </button>
    </>
  );

  // The split / who-paid section. Aurora shows it above the category choice as one collapsed line (default: equally, everyone, paid by you) that opens to the full options.
  const splitOnTop = look === 'aurora' && guideDone;
  const splitBlock = (
        guideReached('split') && splitApplies && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            className={clsx(splitOnTop ? "space-y-4 pt-3 overflow-hidden" : "space-y-4 border-t border-border-subtle pt-4 mt-2 overflow-hidden", guideWrapClass('split'))}
          >
            {stepBadge('split')}
            <PayerPicker
              members={groupMembers}
              amount={evaluatedAmount || 0}
              currencySymbol={currencySymbol}
              payerMode={payerMode}
              setPayerMode={setPayerMode}
              paidBy={paidBy}
              setPaidBy={setPaidBy}
              payerIds={payerIds}
              setPayerIds={setPayerIds}
              payerAmounts={payerAmounts}
              setPayerAmounts={setPayerAmounts}
            />
            {!!groupId && selectedGroup && (
              <button
                type="button"
                onClick={() => setShowInviteSheet(true)}
                className="w-full flex items-center gap-3 rounded-2xl border-[1.5px] border-dashed border-[#12b89a]/60 bg-[#effcf8]/60 px-3 py-2.5 text-left active:scale-[0.99] transition-transform"
              >
                <span className="w-9 h-9 rounded-full flex items-center justify-center text-[#0b6b5a] border-2 border-dashed border-[#12b89a] shrink-0"><span className="material-symbols-outlined text-[20px]">add</span></span>
                <span className="min-w-0">
                  <span className="block text-sm font-extrabold text-[#0b6b5a]">Add a friend or family member</span>
                  <span className="block text-[11px] text-text-muted">They get the invite on WhatsApp</span>
                </span>
              </button>
            )}

            <section className="space-y-2">
              <div className="flex items-center justify-between px-1">
                <h2 className="text-[11px] font-bold text-primary uppercase tracking-widest">{t('addExpense.sharedWith')}</h2>
                <button
                  onClick={() => {
                    if (splitMembers.length === groupMembers.length) {
                      setSplitMembers([]);
                    } else {
                      setSplitMembers(groupMembers.map(m => m.userId));
                    }
                  }}
                  className="text-[10px] font-bold text-primary hover:underline"
                >
                  {splitMembers.length === groupMembers.length ? t('addExpense.deselectAll') : t('addExpense.selectAll')}
                </button>
              </div>
              {look === 'aurora' && (
                <div className="flex flex-wrap gap-x-3 gap-y-3 px-1">
                  {groupMembers.map((member) => {
                    const on = splitMembers.includes(member.userId);
                    const total = evaluatedAmount || 0;
                    const share = !on ? null : splitType === 'equally' ? (splitMembers.length ? total / splitMembers.length : 0) : splitType === 'percentage' ? (total * (memberSplits[member.userId] || 0)) / 100 : (memberSplits[member.userId] || 0);
                    return (
                      <button
                        key={member.userId}
                        type="button"
                        onClick={() => setSplitMembers(on ? splitMembers.filter((id) => id !== member.userId) : [...splitMembers, member.userId])}
                        aria-pressed={on}
                        className="flex flex-col items-center w-[62px] active:scale-95 transition-transform"
                      >
                        <span className={clsx('relative w-11 h-11 flex items-center justify-center transition-opacity', on ? 'opacity-100' : 'opacity-35')}>
                          <span className="w-11 h-11 rounded-full overflow-hidden bg-primary/15 flex items-center justify-center">
                          {member.photoURL ? <img src={member.photoURL} alt="" className="w-full h-full object-cover" /> : <span className="text-sm font-black text-primary">{(member.displayName || '?').slice(0, 1).toUpperCase()}</span>}
                          </span>
                          {on && <span className="absolute -right-0.5 -bottom-0.5 w-[18px] h-[18px] rounded-full bg-primary text-white flex items-center justify-center text-[11px] font-black leading-none" aria-hidden>✓</span>}
                        </span>
                        <span className={clsx('mt-1 text-[11px] font-bold truncate w-full text-center', on ? 'text-on-surface' : 'text-text-muted')}>{member.userId === user?.uid ? t('common.me') : member.displayName}</span>
                        <span className="text-[11px] font-black text-primary h-4">{share !== null && total > 0 ? `${currencySymbol}${Math.round(share).toLocaleString()}` : on ? '' : '–'}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              <div className={clsx('flex flex-wrap gap-2 px-1', look === 'aurora' && 'hidden')}>
                {groupMembers.map(member => (
                  <button
                    key={member.userId}
                    type="button"
                    onClick={() => {
                      if (splitMembers.includes(member.userId)) {
                        setSplitMembers(splitMembers.filter(id => id !== member.userId));
                      } else {
                        setSplitMembers([...splitMembers, member.userId]);
                      }
                    }}
                    className={clsx(
                      "flex items-center gap-2 px-3 py-1.5 rounded-full border text-[11px] font-bold transition-all shadow-sm",
                      splitMembers.includes(member.userId) 
                        ? "bg-secondary text-on-secondary border-secondary" 
                        : "bg-white text-on-surface border-border-subtle hover:bg-surface-container"
                    )}
                  >
                    <div className="w-5 h-5 rounded-full overflow-hidden bg-primary/10">
                      {member.photoURL ? (
                        <img src={member.photoURL} alt="" className="w-full h-full object-cover" />
                      ) : (
                        <span className="material-symbols-outlined text-[12px] flex items-center justify-center h-full">person</span>
                      )}
                    </div>
                    {member.userId === user?.uid ? t('common.me') : member.displayName}
                    {splitMembers.includes(member.userId) && (
                      <span className="material-symbols-outlined text-[14px]">check</span>
                    )}
                  </button>
                ))}
                {!addingSplitMember && (
                  <button
                    type="button"
                    onClick={() => { setAddingSplitMember(true); setAddSplitMemberError(null); }}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-dashed border-primary/40 text-[11px] font-bold text-primary hover:bg-primary/5 transition-all shadow-sm"
                  >
                    <span className="material-symbols-outlined text-[14px]">person_add</span>
                    {t('addExpense.addMember')}
                  </button>
                )}
              </div>
              {addingSplitMember && (
                <div className="px-1 space-y-1.5">
                  <p className="text-[10px] text-text-muted">{t('addExpense.addMemberHint')}</p>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={newSplitMemberName}
                      onChange={(e) => setNewSplitMemberName(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !addingSplitMemberBusy) handleAddSplitMember(); }}
                      placeholder={t('addExpense.addMemberPlaceholder')}
                      autoFocus
                      maxLength={60}
                      className="flex-1 min-w-0 px-3 py-2 text-xs rounded-xl border border-border-subtle focus:ring-1 focus:ring-primary/20 focus:border-primary outline-none transition-all bg-white"
                    />
                    <button
                      type="button"
                      onClick={handleAddSplitMember}
                      disabled={addingSplitMemberBusy || !newSplitMemberName.trim()}
                      className="px-3.5 bg-primary text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1 active:scale-[0.98] transition-all disabled:opacity-50 shrink-0"
                    >
                      <span className={clsx('material-symbols-outlined text-[16px]', addingSplitMemberBusy && 'animate-spin')}>{addingSplitMemberBusy ? 'sync' : 'check'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => { setAddingSplitMember(false); setNewSplitMemberName(''); setAddSplitMemberError(null); }}
                      className="px-3.5 bg-white border border-border-subtle text-text-muted rounded-xl text-xs font-bold flex items-center justify-center shrink-0"
                    >
                      <span className="material-symbols-outlined text-[16px]">close</span>
                    </button>
                  </div>
                  {addSplitMemberError && <p className="text-[10px] font-medium text-error">{addSplitMemberError}</p>}
                </div>
              )}
            </section>

            <section className="space-y-2">
              <h2 className="px-1 text-[11px] font-bold text-primary uppercase tracking-widest">{t('addExpense.splitMethod')}</h2>
              <div className={clsx('grid grid-cols-3 px-1', look === 'aurora' ? 'gap-1 mx-1 p-1 rounded-2xl bg-white/10' : 'gap-2')}>
                {[
                  { id: 'equally', label: t('addExpense.equally'), icon: 'balance' },
                  { id: 'percentage', label: t('addExpense.percent'), icon: 'percent' },
                  { id: 'amount', label: t('common.amount'), icon: 'payments' },
                ].map(method => (
                  <button
                    key={method.id}
                    type="button"
                    onClick={() => setSplitType(method.id as any)}
                    className={clsx(
                      look === 'aurora'
                        ? clsx('flex items-center justify-center gap-1 py-2 rounded-xl text-[12px] font-extrabold transition-all active:scale-95', splitType === method.id ? 'bg-primary text-white shadow-md' : 'text-text-muted')
                        : "flex flex-col items-center justify-center p-2 rounded-xl border transition-all active:scale-95 gap-1",
                      look !== 'aurora' && (splitType === method.id 
                        ? "bg-primary text-white border-primary shadow-inner" 
                        : "bg-white border-border-subtle hover:bg-surface-container")
                    )}
                  >
                    {look !== 'aurora' && <span className="material-symbols-outlined text-[18px]">{method.icon}</span>}
                    <span className={look === 'aurora' ? '' : 'text-[10px] font-bold'}>{method.label}</span>
                  </button>
                ))}
              </div>
            </section>

            {look === 'aurora' && splitType !== 'equally' && splitMembers.length > 0 && (
              <section className="space-y-2">
                {splitMembers.map((uid) => {
                  const member = groupMembers.find((m) => m.userId === uid);
                  const val = memberSplits[uid] || 0;
                  const isPct = splitType === 'percentage';
                  const total = evaluatedAmount || 0;
                  const cap = isPct ? 100 : Math.max(total, 1);
                  const setVal = (raw: number) => {
                    let v = Math.max(0, raw);
                    if (isPct) {
                      const others = splitMembers.reduce((s, id) => s + (id === uid ? 0 : memberSplits[id] || 0), 0);
                      v = Math.min(v, Math.max(0, 100 - others));
                    }
                    setMemberSplits({ ...memberSplits, [uid]: v });
                  };
                  const step = isPct ? 5 : Math.max(1, Math.round(total / 20));
                  const shown = isPct ? (total * val) / 100 : val;
                  return (
                    <div key={uid} className="rounded-2xl border border-border-subtle bg-white p-3">
                      <div className="flex items-center gap-3">
                        <span className="w-9 h-9 rounded-full overflow-hidden bg-primary/15 flex items-center justify-center shrink-0">
                          {member?.photoURL ? <img src={member.photoURL} alt="" className="w-full h-full object-cover" /> : <span className="text-sm font-black text-primary">{(member?.displayName || '?').slice(0, 1).toUpperCase()}</span>}
                        </span>
                        <span className="flex-1 min-w-0">
                          <span className="block text-sm font-extrabold text-on-surface truncate">{uid === user?.uid ? t('common.me') : member?.displayName}</span>
                          <span className="block text-[11px] font-bold text-text-muted">{currencySymbol}{Math.round(shown).toLocaleString()}</span>
                        </span>
                        <span className="flex items-center rounded-xl bg-white/10 px-1">
                          <button type="button" onClick={() => setVal(val - step)} aria-label="Less" className="w-8 h-9 text-lg font-black text-text-muted active:scale-90">−</button>
                          <input
                            type="number"
                            inputMode="decimal"
                            value={val ? String(val) : ''}
                            onChange={(e) => setVal(parseFloat(e.target.value) || 0)}
                            placeholder="0"
                            className="w-14 h-9 bg-transparent text-center text-base font-black text-on-surface outline-none border-none p-0"
                          />
                          <span className="text-xs font-black text-text-muted pr-1">{isPct ? '%' : currencySymbol}</span>
                          <button type="button" onClick={() => setVal(val + step)} aria-label="More" className="w-8 h-9 text-lg font-black text-primary active:scale-90">+</button>
                        </span>
                      </div>
                      <div className="mt-2.5 h-1.5 rounded-full bg-white/10 overflow-hidden">
                        <div className="h-full rounded-full" style={{ width: `${Math.min(100, (val / cap) * 100)}%`, background: 'linear-gradient(90deg,#5EEAD4,#FFB38A)' }} />
                      </div>
                    </div>
                  );
                })}
                {(() => {
                  const sum = splitMembers.reduce((s, id) => s + (memberSplits[id] || 0), 0);
                  const isPct = splitType === 'percentage';
                  const ok = isPct ? sum === 100 : Math.abs(sum - parseFloat(amount || '0')) < 0.01;
                  return (
                    <div className={clsx('text-[11px] font-black text-center', ok ? 'text-success' : 'text-error')}>
                      {isPct
                        ? t('addExpense.totalPercent', { pct: sum })
                        : t('addExpense.totalAmount', { spent: `${currencySymbol}${sum.toFixed(2)}`, total: `${currencySymbol}${parseFloat(amount || '0').toFixed(2)}` })}
                      {ok ? ' ✓' : ''}
                    </div>
                  );
                })()}
              </section>
            )}
            {look !== 'aurora' && splitType !== 'equally' && splitMembers.length > 0 && (
              <section className="space-y-2 bg-surface p-3 rounded-2xl border border-border-subtle">
                <h3 className="text-[10px] font-bold text-primary uppercase tracking-widest pl-1">
                  {splitType === 'amount' ? t('addExpense.enterAmounts') : t('addExpense.enterPercentages')}
                </h3>
                <div className="space-y-2">
                  {splitMembers.map(uid => {
                    const member = groupMembers.find(m => m.userId === uid);
                    return (
                      <div key={uid} className="flex items-center gap-3 bg-white p-2 rounded-xl border border-border-subtle">
                        <div className="w-8 h-8 rounded-full overflow-hidden bg-primary/10">
                          {member?.photoURL ? (
                            <img src={member.photoURL} alt="" className="w-full h-full object-cover" />
                          ) : (
                            <span className="material-symbols-outlined text-sm flex items-center justify-center h-full">person</span>
                          )}
                        </div>
                        <span className="text-xs font-bold text-on-surface flex-1 truncate">
                          {uid === user?.uid ? t('common.me') : member?.displayName}
                        </span>
                        <div className="flex items-center gap-1">
                          {splitType === 'amount' && <span className="text-[10px] font-bold text-primary">{currencySymbol}</span>}
                          <input 
                            type="number"
                            value={memberSplits[uid] || ''}
                            onChange={(e) => {
                              const val = parseFloat(e.target.value) || 0;
                              if (splitType === 'percentage') {
                                const testSplits = { ...memberSplits, [uid]: val };
                                const testTotal = splitMembers.reduce((sum, memberId) => sum + (testSplits[memberId] || 0), 0);
                                if (testTotal > 100) {
                                  const otherTotal = splitMembers.reduce((sum, memberId) => sum + (memberId === uid ? 0 : memberSplits[memberId] || 0), 0);
                                  const maxAllowed = Math.max(0, 100 - otherTotal);
                                  setMemberSplits({ ...memberSplits, [uid]: maxAllowed });
                                  return;
                                }
                              }
                              setMemberSplits({ ...memberSplits, [uid]: val });
                            }}
                            placeholder="0"
                            className="w-16 h-8 bg-surface rounded-lg border border-border-subtle text-right px-2 text-xs font-bold focus:ring-2 focus:ring-primary/20 outline-none"
                          />
                          {splitType === 'percentage' && <span className="text-[10px] font-bold text-primary">%</span>}
                        </div>
                      </div>
                    );
                  })}
                </div>
                {splitType === 'percentage' && (
                  <div className={clsx(
                    "text-[10px] font-bold text-center mt-2",
                    splitMembers.reduce((sum, uid) => sum + (memberSplits[uid] || 0), 0) === 100 ? "text-success" : "text-error"
                  )}>
                    {t('addExpense.totalPercent', { pct: splitMembers.reduce((sum, uid) => sum + (memberSplits[uid] || 0), 0) })}
                  </div>
                )}
                {splitType === 'amount' && (
                  <div className={clsx(
                    "text-[10px] font-bold text-center mt-2",
                    Math.abs(splitMembers.reduce((sum, uid) => sum + (memberSplits[uid] || 0), 0) - parseFloat(amount || '0')) < 0.01 ? "text-success" : "text-error"
                  )}>
                    {t('addExpense.totalAmount', {
                      spent: `${currencySymbol}${splitMembers.reduce((sum, uid) => sum + (memberSplits[uid] || 0), 0).toFixed(2)}`,
                      total: `${currencySymbol}${parseFloat(amount || '0').toFixed(2)}`,
                    })}
                  </div>
                )}
              </section>
            )}
            {guideActive('split') && (
              <button
                type="button"
                onClick={() => { if (paidBy && splitMembers.length > 0) goToNextGuideStep(); }}
                disabled={!(paidBy && splitMembers.length > 0)}
                className="text-[11px] font-bold text-primary hover:underline disabled:opacity-40 disabled:no-underline px-1"
              >
                Next →
              </button>
            )}
          </motion.div>
        )
  );

  // The group picker. Aurora puts it at the very top of the form (once the first-time guide is finished); the guide and the Classic look keep it in the details card.
  const groupOnTop = look === 'aurora' && guideDone;
  const groupBlock = (
    <>
        {guideReached('group') && (
        <div className={clsx("space-y-1.5", guideWrapClass('group'))}>
        {stepBadge('group')}
        <div className="flex items-start gap-2">
          <div className="flex-1 min-w-0">
            {groupLocked && selectedGroup ? (
              <div className="flex items-center justify-between h-9">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="material-symbols-outlined text-primary text-[18px] shrink-0">{selectedGroup.icon || 'home'}</span>
                  <span className="text-sm font-bold text-primary truncate">{selectedGroup.name}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setGroupLocked(false)}
                  className="text-[11px] font-bold text-primary underline shrink-0"
                >
                  {t('addExpense.change')}
                </button>
              </div>
            ) : (
              <div className="space-y-1">
                <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('addExpense.group')} <span className="text-error">*</span></label>
                <select
                  value={groupId}
                  onChange={(e) => {
                    setGroupId(e.target.value);
                    if (formErrors.group) setFormErrors((prev) => ({ ...prev, group: '' }));
                    if (guideActive('group') && e.target.value) goToNextGuideStep();
                  }}
                  className={clsx('w-full h-11 bg-white px-3 rounded-xl border outline-none focus:ring-2 focus:ring-primary/20 text-sm font-bold text-primary', formErrors.group ? 'border-error' : 'border-border-subtle')}
                >
                  <option value="">{t('addExpense.selectGroup')}</option>
                  {selectableGroups.map((group: any) => (
                    <option key={group.id} value={group.id}>{group.name}</option>
                  ))}
                </select>
                {formErrors.group && <p className="text-xs text-error font-bold px-1 mt-1">{formErrors.group}</p>}
              </div>
            )}
          </div>

        </div>
        {guideActive('group') && groupId && (
          <button type="button" onClick={goToNextGuideStep} className="text-[11px] font-bold text-primary hover:underline px-1">Next →</button>
        )}
        </div>
        )}
    </>
  );

  return (
    <div className="fixed inset-0 z-[85] flex items-end sm:items-center justify-center">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={handleClose} />
      <div data-entry={entryType} className={clsx('relative w-full sm:max-w-lg sm:max-h-[85vh] h-[92vh] sm:h-auto bg-surface text-on-surface rounded-t-3xl sm:rounded-3xl shadow-2xl flex flex-col overflow-hidden', look === 'aurora' && 'fl-aurora-add')}>
      <AnimatePresence>
        {showSuccess && (
          <motion.div
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="fixed top-20 left-1/2 -translate-x-1/2 z-[100] bg-success text-white px-6 py-3 rounded-2xl font-bold shadow-2xl flex items-center gap-2 whitespace-nowrap"
          >
            <span className="material-symbols-outlined">check_circle</span>
            {entryType === 'income' ? t('addExpense.incomeAddedSuccess') : t('addExpense.expenseAddedSuccess')}
          </motion.div>
        )}
      </AnimatePresence>

      <header className="px-4 py-2 border-b border-border-subtle bg-white flex justify-between items-center shrink-0">
        {look === 'aurora' ? <span className="w-9 h-9" aria-hidden /> : <button
          type="button"
          onClick={() => setIsFavorite((v) => !v)}
          className={clsx('w-9 h-9 flex items-center justify-center rounded-full transition-colors', isFavorite ? 'text-warning' : 'text-text-muted/40 hover:text-text-muted')}
          aria-label={isFavorite ? t('addExpense.removeFavorite') : t('addExpense.markFavorite')}
          title={isFavorite ? t('addExpense.removeFavorite') : t('addExpense.markFavorite')}
        >
          <span className="material-symbols-outlined text-[20px] block" style={{ fontVariationSettings: `'FILL' ${isFavorite ? 1 : 0}` }}>
            star
          </span>
        </button>}
        <div className="flex items-center gap-2">
          <h1 className="text-lg font-bold text-primary">{t('addExpense.addExpenseIncome')}</h1>
          {voiceAvailable && (
            <button
              type="button"
              onClick={() => setShowVoice(true)}
              className="w-9 h-9 flex items-center justify-center rounded-full bg-primary text-white shadow-sm active:scale-95"
              aria-label={t('voiceExpense.talk')}
              title={t('voiceExpense.talk')}
            >
              <span className="material-symbols-outlined text-[20px]">mic</span>
            </button>
          )}
        </div>
        <button onClick={handleClose} className="p-1.5 hover:bg-surface rounded-full text-text-muted" aria-label={t('common.close')}>
          <span className="material-symbols-outlined text-[22px]">close</span>
        </button>
      </header>

      <div className="flex-1 overflow-y-auto px-4 py-4">
        {receiptInfo && <ReceiptBanner info={receiptInfo} amount={amount} onPickAmount={setAmount} />}
        <main className="max-w-md mx-auto w-full space-y-4 pb-4">
          {groupOnTop && <div className="bg-white rounded-2xl border border-border-subtle px-3 py-2.5">{groupBlock}</div>}
          {selectedGroup?.incomeEnabled && (
            <div className="flex gap-1.5" data-tour="expense-type-toggle">
              <button
                type="button"
                onClick={() => setEntryType('expense')}
                className={clsx(
                  'flex-1 h-12 rounded-xl border transition-all flex items-center justify-center gap-2',
                  entryType === 'expense' ? 'bg-primary text-white border-primary' : 'bg-white text-text-muted border-border-subtle'
                )}
              >
                <span className="material-symbols-outlined text-[18px]">remove_circle</span>
                <span className="text-xs font-bold uppercase tracking-wide">{t('addExpense.expense')}</span>
              </button>
              <button
                type="button"
                onClick={() => setEntryType('income')}
                className={clsx(
                  'flex-1 h-12 rounded-xl border transition-all flex items-center justify-center gap-2',
                  entryType === 'income' ? 'bg-success text-white border-success' : 'bg-white text-text-muted border-border-subtle'
                )}
              >
                <span className="material-symbols-outlined text-[18px]">add_circle</span>
                <span className="text-xs font-bold uppercase tracking-wide">{t('addExpense.income')}</span>
              </button>
            </div>
          )}

          <div className="bg-white rounded-2xl border border-border-subtle shadow-sm">
          {guideReached('amount') && (
          <section className={clsx("p-3", guideWrapClass('amount'))} data-tour="expense-amount">
          {stepBadge('amount')}
          <div className="flex items-start justify-between gap-2 mb-1">
            <label className="text-[10px] font-bold text-text-muted uppercase tracking-wider">{t('addExpense.amount')} <span className="text-error">*</span></label>
            {groupId && budget && (() => {
              const signedEntryAmount = entryType === 'income' ? 0 : (evaluatedAmount || 0);
              const projectedRemaining = budget.amount - monthSpendSoFar - signedEntryAmount;
              const isOver = projectedRemaining < 0;
              // Category line only shows once that category actually has a % of the budget set
              // aside for it — otherwise there's nothing to project against.
              // Rounded to the nearest rupee before comparing — categoryBudgetPct is stored to 4
              // decimal places (see ManageGroup.tsx's handleSaveCategoryBudget) precisely so an
              // exact amount entry like ₹68,000 round-trips back to ₹68,000, but the raw
              // reconstruction (budget × pct ÷ 100) can still land a fraction of a rupee off
              // (e.g. ₹67,999.95) — comparing that unrounded showed "₹0.05 over" against a
              // category that was actually exactly on budget.
              const categoryBudgetAmount = Math.round((budget.amount * categoryBudgetPct) / 100);
              const categoryProjectedRemaining = categoryBudgetAmount - categorySpendSoFar - signedEntryAmount;
              const isCategoryOver = categoryProjectedRemaining < 0;
              return (
                <span className="text-right shrink-0 fl-au-hide">
                  <span className={clsx('block text-[10px] font-bold', isOver ? 'text-error' : 'text-success')}>
                    {isOver ? t('addExpense.overBudgetBy') : t('addExpense.remainingBudget')} {currencySymbol}{Math.abs(projectedRemaining).toLocaleString(undefined, { minimumFractionDigits: 2 })}
                  </span>
                  {entryType === 'expense' && categoryBudgetPct > 0 && (
                    <span className={clsx('block text-[10px] font-bold', isCategoryOver ? 'text-error' : 'text-primary')}>
                      {t('addExpense.categoryBudgetLine', {
                        category: t(`category.${category}`),
                        label: isCategoryOver ? t('addExpense.overBudgetBy') : t('addExpense.remainingBudget'),
                        amount: `${currencySymbol}${Math.abs(categoryProjectedRemaining).toLocaleString(undefined, { minimumFractionDigits: 2 })}`,
                      })}
                    </span>
                  )}
                </span>
              );
            })()}
          </div>
          <div className="flex items-center justify-center gap-2">
            <div className="flex items-center justify-center gap-1" data-amount-field="true">
              {groupId && <span className="text-xl font-bold text-primary">{currencySymbol}</span>}
              <input
                ref={amountInputRef}
                type="text"
                inputMode="decimal"
                value={amount}
                onChange={(e) => {
                  // only digits, a decimal point and the +/- used for sums like "20+30-5"
                  setAmount(e.target.value.replace(/[^0-9.+-]/g, ''));
                  if (formErrors.amount) setFormErrors((prev) => ({ ...prev, amount: '' }));
                }}
                placeholder={t('addExpense.amountPlaceholder')}
                className="text-xl font-bold text-primary bg-transparent border-none focus:ring-0 p-0 w-32 text-center placeholder:opacity-20 placeholder:text-sm"
              />
              {look !== 'aurora' && signButtons('w-9 h-9 text-2xl')}
            </div>
            {hasAmountSumOperator(amount) && evaluatedAmount !== null && (
              <span className="text-xs font-bold text-success bg-success/10 px-2 py-1 rounded-lg whitespace-nowrap">
                = {currencySymbol}{evaluatedAmount.toFixed(2)}
              </span>
            )}
            {/* Aurora: the + and − sit to the right of the result, stacked */}
            {look === 'aurora' && <div className="flex flex-col gap-1 shrink-0">{signButtons('w-9 h-[20px] text-lg')}</div>}
          </div>
          {formErrors.amount && <p className="text-xs text-error font-bold text-center mt-1">{formErrors.amount}</p>}
          {look === 'aurora' && groupId && budget && entryType === 'expense' && (() => {
            // Aurora: the same budget numbers as the small text above, shown as a ring that moves as you type
            const catAmt = Math.round((budget.amount * categoryBudgetPct) / 100);
            const useCat = categoryBudgetPct > 0 && catAmt > 0;
            const total = useCat ? catAmt : budget.amount;
            if (!(total > 0)) return null;
            const used = (useCat ? categorySpendSoFar : monthSpendSoFar) + (evaluatedAmount || 0);
            const pct = (used / total) * 100;
            const left = total - used;
            const col = pct > 100 ? '#ff8fa3' : pct >= 80 ? '#FFD27A' : '#5EEAD4';
            const C = 2 * Math.PI * 22;
            return (
              <div className="fl-add-pulse" aria-live="polite">
                <span className="r">
                  <svg width="52" height="52" viewBox="0 0 52 52" aria-hidden="true">
                    <circle cx="26" cy="26" r="22" stroke="rgba(255,255,255,.1)" strokeWidth="6" fill="none" />
                    <circle cx="26" cy="26" r="22" stroke={col} strokeWidth="6" fill="none" strokeLinecap="round" strokeDasharray={C} strokeDashoffset={C * (1 - Math.min(100, Math.max(0, pct)) / 100)} />
                  </svg>
                  <b style={{ color: col }}>{Math.round(pct)}%</b>
                </span>
                <span className="t">
                  <strong>{left >= 0 ? `${currencySymbol}${Math.round(left).toLocaleString()} left` : `Over by ${currencySymbol}${Math.round(-left).toLocaleString()}`}</strong>
                  {useCat ? `of ${t(`category.${category}`)} this month` : 'of this month\'s budget'}
                </span>
              </div>
            );
          })()}
          {guideActive('amount') && (
            <button
              type="button"
              onClick={() => { if (evaluatedAmount && evaluatedAmount > 0) goToNextGuideStep(); }}
              disabled={!(evaluatedAmount && evaluatedAmount > 0)}
              className="text-[11px] font-bold text-primary hover:underline disabled:opacity-40 disabled:no-underline mt-1"
            >
              Next →
            </button>
          )}
        </section>
        )}

        {guideReached('description') && (
        <div className={clsx("space-y-1.5 px-3 pb-3", guideWrapClass('description'))}>
        {stepBadge('description')}
        <div>
          <div className="space-y-1 relative">
            <label className="text-[10px] font-bold text-text-muted px-1 uppercase tracking-wider">{t('addExpense.description')} <span className="text-error">*</span></label>
            <input
              value={description}
              onChange={(e) => { setDescription(e.target.value); if (formErrors.description) setFormErrors((prev) => ({ ...prev, description: '' })); }}
              onFocus={() => setDescriptionFocused(true)}
              onBlur={() => setDescriptionFocused(false)}
              type="text"
              placeholder={t('addExpense.descriptionPlaceholder')}
              className={clsx('w-full h-10 bg-white px-3 rounded-lg border focus:ring-2 focus:ring-primary/20 outline-none transition-all placeholder:text-text-muted/40 text-sm font-medium', formErrors.description ? 'border-error' : 'border-border-subtle')}
            />
            {formErrors.description && <p className="text-xs text-error font-bold px-1 mt-1">{formErrors.description}</p>}
            {descriptionFocused && descriptionSuggestions.length > 0 && (
              <div className="absolute top-full left-0 right-0 mt-1 bg-white rounded-xl border border-border-subtle shadow-lg z-20 overflow-hidden">
                {descriptionSuggestions.map((d) => (
                  <button
                    key={d}
                    type="button"
                    // Fires before the input's onBlur (mousedown precedes blur), so the click
                    // still lands here instead of the dropdown vanishing out from under it.
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setDescription(d)}
                    className="w-full text-left px-3 py-2 text-xs font-medium text-on-surface hover:bg-surface truncate"
                  >
                    {d}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        {guideActive('description') && (
          <button type="button" onClick={goToNextGuideStep} disabled={!description.trim()} className="text-[11px] font-bold text-primary hover:underline disabled:opacity-40 disabled:no-underline px-1">Next →</button>
        )}
        </div>
        )}

          </div>

        {bucketChoices.length > 0 && (
          <BucketPickerRow
            buckets={bucketChoices}
            selectedId={activeBucket?.id || ''}
            onSelect={setBucketChoice}
            amount={evaluatedAmount || 0}
            type={entryType === 'income' ? 'income' : 'expense'}
            symbol={currencySymbol}
            numberSystem={profile?.numberSystem}
          />
        )}

        {splitOnTop && splitApplies && (() => {
          const n = groupMembers.length;
          const all = splitMembers.length === n;
          const kind = splitType === 'percentage' ? 'Split by %' : splitType === 'amount' ? 'Split by amount' : 'Split equally';
          const who = splitMembers.length === 0 ? 'nobody selected' : all ? `with all ${n}` : `with ${splitMembers.length} of ${n}`;
          const payer = payerMode === 'multiple' ? 'several people' : (!paidBy || paidBy === user?.uid) ? 'You' : ((groupMembers.find((m: any) => m.userId === paidBy) as any)?.displayName || 'someone');
          const each = splitType === 'equally' && splitMembers.length > 0 && (evaluatedAmount || 0) > 0 ? ` · ${currencySymbol}${Math.round((evaluatedAmount || 0) / splitMembers.length).toLocaleString()} each` : '';
          return (
            <section className="bg-white rounded-2xl border border-border-subtle overflow-hidden" data-tour="expense-split">
              <button type="button" onClick={() => setSplitOpen((o) => !o)} aria-expanded={splitOpen} className="w-full flex items-center gap-3 px-3 py-2.5 text-left">
                <span className="material-symbols-outlined text-[20px] text-primary shrink-0">call_split</span>
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-extrabold text-primary truncate">{kind} {who}{each}</span>
                  <span className="block text-[11px] font-bold text-text-muted truncate">Paid by {payer}</span>
                </span>
                <span className="text-[11px] font-bold text-primary shrink-0">{splitOpen ? 'Done' : 'Change'}</span>
                <span className="material-symbols-outlined text-[20px] text-text-muted shrink-0">{splitOpen ? 'expand_less' : 'expand_more'}</span>
              </button>
              {splitOpen && <div className="px-3 pb-3 border-t border-border-subtle">{splitBlock}</div>}
            </section>
          );
        })()}

        {guideReached('category') && (
        <section className={clsx("space-y-1.5", guideWrapClass('category'))} data-tour="expense-category">
          {stepBadge('category')}
          <div className="flex items-center justify-between px-1">
            <h2 className="text-[10px] font-bold text-primary uppercase tracking-widest opacity-60">{t('addExpense.category')}</h2>
            {/* Informational only — set by the group's owner/admin in Manage Group, every member
                just sees the current classification here so they know how their spend will be
                counted in the group's Essential/Optional filter and chart. */}
            {entryType !== 'income' && category && (
              <span className={clsx(
                'text-[9px] font-bold px-2 py-0.5 rounded-full',
                getCategoryClassification(selectedGroup, category) === 'essential'
                  ? 'bg-success/10 text-success'
                  : 'bg-warning/10 text-warning',
              )}>
                {getCategoryClassification(selectedGroup, category) === 'essential' ? t('common.essential') : t('common.optional')}
              </span>
            )}
          </div>
          <div className="grid grid-cols-5 gap-x-1.5 gap-y-2.5">
            {activeCategories.map(cat => {
              const catLabel = getCategoryNameOverride(selectedGroup, cat.id) || t(`${entryType === 'income' ? 'income' : 'category'}.${cat.id}`);
              const picked = category === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => { setCategory(cat.id); if (guideActive('category')) goToNextGuideStep(); }}
                  className="flex flex-col items-center gap-1 active:scale-95 transition-all"
                >
                  <span className={clsx('rounded-full p-[3px] transition-all', picked ? 'ring-[3px] ring-primary' : 'ring-0')}>
                    <CategoryBadge id={cat.id} icon={cat.icon} size={44} />
                  </span>
                  <span className={clsx('text-[10px] leading-tight text-center truncate w-full px-0.5', picked ? 'font-extrabold text-primary' : 'font-bold text-text-muted')}>
                    {catLabel}
                  </span>
                </button>
              );
            })}
          </div>
          {guideActive('category') && (
            <button type="button" onClick={goToNextGuideStep} className="text-[11px] font-bold text-primary hover:underline px-1">Looks good, Next →</button>
          )}
        </section>
        )}


        {guideReached('favorite') && (
          <div className="space-y-1.5">
            {stepBadge('favorite')}
            <p className="text-[10px] text-text-muted px-1">
              {favorites.length > 0
                ? '👉 Tap a favorite below to instantly reuse it, or tap the ⭐ at the top of this form to save what you\'re entering now as a new favorite.'
                : '👉 Tap the ⭐ at the top of this form to save this expense as a favorite — it\'ll show up here next time for one-tap reuse.'}
            </p>
            {guideActive('favorite') && (
              <button type="button" onClick={goToNextGuideStep} className="text-[11px] font-bold text-primary hover:underline px-1">Next →</button>
            )}
          </div>
        )}
        {favorites.length > 0 && (
          <section className={clsx("bg-white rounded-2xl border border-border-subtle overflow-hidden", guideWrapClass('favorite'))}>
            <button
              type="button"
              onClick={() => setShowFavorites((v) => !v)}
              className="w-full flex items-center justify-between px-3 h-11"
            >
              <span className="flex items-center gap-1.5 text-sm font-bold text-on-surface">
                <span className="material-symbols-outlined text-[18px] text-warning" style={{ fontVariationSettings: "'FILL' 1" }}>star</span>
                {t('addExpense.useAFavorite', { count: favorites.length })}
              </span>
              <span className="material-symbols-outlined text-text-muted text-[18px]">{showFavorites ? 'expand_less' : 'expand_more'}</span>
            </button>
            {showFavorites && (
              <div className="flex gap-2 overflow-x-auto p-3 pt-0 no-scrollbar">
                {favorites.map((fav) => {
                  const favCat = (fav.type === 'income' ? INCOME_CATEGORIES : CATEGORIES).find((c) => c.id === fav.category);
                  const favGroup = groups.find((g) => g.id === fav.groupId);
                  // The "x" only ever removes MY OWN vote (see handleRemoveFavorite's own doc
                  // comment) — showing it unconditionally on a favorite someone ELSE in the group
                  // starred meant tapping it silently did nothing (their uid was never in
                  // favoritedBy to remove), which read as "I can't remove this favorite" with no
                  // visible reason why, especially confusing when it was the only one left.
                  const isMyFavorite = !!user && (fav.favoritedBy || []).includes(user.uid);
                  return (
                    <div
                      key={fav.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => handlePickFavorite(fav)}
                      onKeyDown={(e) => { if (e.key === 'Enter') handlePickFavorite(fav); }}
                      className="relative shrink-0 w-32 text-left bg-surface p-2.5 rounded-xl border border-border-subtle hover:border-primary/40 active:scale-[0.97] transition-all cursor-pointer"
                    >
                      {isMyFavorite ? (
                        <button
                          type="button"
                          onClick={(e) => handleRemoveFavorite(fav, e)}
                          className="absolute top-1 right-1 p-0.5 rounded-full text-text-muted/50 hover:text-error hover:bg-error/10"
                          aria-label={t('addExpense.removeFavorite')}
                          title={t('addExpense.removeFavorite')}
                        >
                          <span className="material-symbols-outlined text-[14px] block">close</span>
                        </button>
                      ) : (
                        <span
                          className="absolute top-1 right-1 material-symbols-outlined text-[14px] text-warning/60"
                          style={{ fontVariationSettings: "'FILL' 1" }}
                          title={t('addExpense.favoritedByOther')}
                        >
                          star
                        </span>
                      )}
                      <CategoryBadge id={fav.category} icon={favCat?.icon || '🧾'} size={30} />
                      <span className="block text-xs font-bold text-on-surface truncate mt-1 pr-3">{fav.description || t('addExpense.untitled')}</span>
                      <span className={clsx('block text-[11px] font-bold', fav.type === 'income' ? 'text-success' : 'text-primary')}>
                        {fav.type === 'income' ? '+' : ''}{getCurrencySymbol(favGroup?.currency)}{Number(fav.amount || 0).toLocaleString(undefined, { minimumFractionDigits: 2 })}
                      </span>
                      {favGroup && (
                        <span className="block text-[9px] text-text-muted font-bold uppercase tracking-wider truncate mt-0.5">{favGroup.name}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}


          <div className="bg-white rounded-2xl border border-border-subtle shadow-sm divide-y divide-border-subtle">
          {!groupOnTop && (
          <div className="px-3 py-2.5">
{groupBlock}
          </div>
          )}
          <div className="px-3 py-2.5 flex items-center justify-between gap-3">
            <label className="text-sm font-bold text-text-muted shrink-0">{t('addExpense.date')}</label>
            <div className="flex items-center gap-1.5 min-w-0">
              <input
                value={date}
                onChange={(e) => setDate(e.target.value)}
                type="date"
                className="h-9 min-w-0 w-[138px] bg-surface px-2 rounded-lg border border-border-subtle focus:ring-2 focus:ring-primary/20 outline-none text-[13px] font-bold text-on-surface"
              />
              <input
                value={time}
                onChange={(e) => setTime(e.target.value)}
                type="time"
                aria-label="Time"
                className="h-9 min-w-0 w-[92px] bg-surface px-2 rounded-lg border border-border-subtle focus:ring-2 focus:ring-primary/20 outline-none text-[13px] font-bold text-on-surface"
              />
            </div>
          </div>
          <div className="px-3 py-2.5">
            <ImageAttachments images={images} onChange={setImages} label={t('addExpense.addReceiptPhoto')} />
          </div>
        {guideReached('recurring') && (
        <section className={clsx("px-3 py-2.5 space-y-3", guideWrapClass('recurring'))}>
            {stepBadge('recurring')}
            <button
              type="button"
              onClick={() => setMakeRecurring((v) => !v)}
              className="w-full flex items-center gap-2.5"
            >
              <span className={clsx(
                'w-9 h-9 rounded-full flex items-center justify-center shrink-0 transition-all',
                makeRecurring ? 'bg-primary text-white' : 'bg-surface text-text-muted',
              )}>
                <span className="material-symbols-outlined text-[18px]">event_repeat</span>
              </span>
              <span className="flex-1 text-left">
                <span className="block text-sm font-bold text-on-surface">{t('addExpense.makeRecurring')}</span>
                <span className="block text-[11px] text-text-muted">{t('addExpense.makeRecurringDesc')}</span>
              </span>
              <span className={clsx(
                'w-10 h-6 rounded-full p-0.5 transition-all shrink-0',
                makeRecurring ? 'bg-primary' : 'bg-surface-container',
              )}>
                <span className={clsx(
                  'block w-5 h-5 rounded-full bg-white shadow-sm transition-transform',
                  makeRecurring && 'translate-x-4',
                )} />
              </span>
            </button>
            {makeRecurring && (
              <div className="border-t border-border-subtle pt-3">
                <FrequencyPicker config={recurFreqConfig} onChange={setRecurFreqConfig} />
              </div>
            )}
            {guideActive('recurring') && (
              <button type="button" onClick={goToNextGuideStep} className="text-[11px] font-bold text-primary hover:underline">{makeRecurring ? 'Next →' : 'Skip, Next →'}</button>
            )}
          </section>
        )}

          </div>

        {!splitOnTop && splitBlock}

      </main>
      </div>

      {/* Floats within this modal card (not the viewport) — absolute, not fixed, since the card
          itself is the "add expense section" the buttons should stay pinned to, and on wider
          screens the card is centered and narrower than the viewport. Shifts up above the
          AmountKeypad when it's open so the two never overlap, mirroring the scroll container's
          own pb-64 reserved for the same reason. Two buttons: "Save & Add More" resets the form
          and stays here for another entry; plain "Save" closes back to wherever this screen was
          opened from. Either way, markExpenseAdded() inside handleSave hands the id(s) off to
          Dashboard.tsx so the group tile highlights (and auto-expands to show) whatever was just
          added, the moment the user actually gets back there. */}
      {/* Pinned footer — in the card's own flow (not floating over the form), so nothing is ever hidden behind the Save buttons.
          Slides up above the amount keypad while that is open. "Save & Add More" resets the form and stays for another entry;
          "Save" closes back to wherever this screen was opened from. Either way, markExpenseAdded() inside handleSave hands the
          id(s) off to Dashboard.tsx so the group tile highlights whatever was just added. */}
      {guideDone && (
      <div
        className="fl-add-foot shrink-0 bg-white border-t border-border-subtle px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] flex items-center gap-2.5"
      >
        <button
          onClick={() => handleSave(true)}
          disabled={loading}
          className="flex-1 flex items-center justify-center gap-1.5 h-12 bg-white border-2 border-primary text-primary rounded-2xl font-bold text-sm active:scale-[0.98] transition-all disabled:opacity-50"
        >
          <span className="material-symbols-outlined text-[18px]">add</span>
          {t('addExpense.saveAddMore')}
        </button>
        <button
          onClick={() => handleSave(false)}
          disabled={loading}
          data-tour="expense-save"
          className="flex-[1.2] flex items-center justify-center gap-1.5 h-12 bg-primary text-white rounded-2xl font-bold text-sm active:scale-[0.98] transition-all disabled:opacity-50"
        >
          <span className="material-symbols-outlined text-[20px]">{loading ? 'progress_activity' : 'check'}</span>
          {loading ? t('addExpense.saving') : t('common.save')}
        </button>
      </div>
      )}

      {showVoice && (
        <VoiceExpenseSheet
          onClose={() => setShowVoice(false)}
          onHeard={applySpoken}
          getContext={() => ({ categories: activeCategories as any, incomeCategories: INCOME_CATEGORIES, currency: selectedGroup?.currency })}
        />
      )}
      {voiceHeard && (
        <div className="fixed left-4 right-4 bottom-24 z-[120] rounded-xl bg-primary text-white text-xs font-bold px-4 py-3 shadow-lg flex items-center gap-2">
          <span className="material-symbols-outlined text-[18px]">check_circle</span>
          <span className="flex-1">
            <span className="block opacity-80">{t('voiceExpense.heard')}</span>
            <span className="block text-sm">&ldquo;{voiceHeard}&rdquo;</span>
            <span className="block opacity-80 mt-0.5">{t('voiceExpense.filled')}</span>
          </span>
          <button type="button" onClick={() => setVoiceHeard(null)} className="font-black">OK</button>
        </div>
      )}

      </div>

      {splitNudge && (
        <InviteSplitNudge
          nudge={splitNudge}
          onDismiss={() => {
            setSplitNudge(null);
            if (closeAfterInvitePrompt) handleClose();
          }}
        />
      )}

      {showInviteSheet && !!groupId && selectedGroup && (
        <GroupQuickActionsMenu groupId={groupId} group={selectedGroup} members={groupMembersReal} budget={undefined} initialPanel="addMembers" onClose={() => setShowInviteSheet(false)} />
      )}

      {invitePromptGroupId && (
        <AddFamilyMemberPrompt
          trigger="first_expense"
          groupId={invitePromptGroupId}
          groupName={selectedGroup?.name}
          onDismiss={() => {
            setInvitePromptGroupId(null);
            if (closeAfterInvitePrompt) handleClose();
          }}
        />
      )}
    </div>
  );
}
