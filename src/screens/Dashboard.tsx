import React, { useEffect, useMemo, useRef, useState } from 'react';
import CategoryBadge from '../components/CategoryBadge';
import { useAuth } from '../context/AuthContext';
import { db } from '../lib/firebase';
import PeopleStrip from '../components/PeopleStrip';
import TodayTile from '../components/TodayTile';
import AuroraGreeting from '../components/AuroraGreeting';
import AuroraBento from '../components/AuroraBento';
import { reportRingGroup } from '../lib/homeStats';
import WelcomeChecklist, { useIsNewUser, isWelcomeHidden } from '../components/WelcomeChecklist';
import { startTour } from '../lib/tourRef';
import { collection, query, where, doc, updateDoc } from 'firebase/firestore';
import { useLiveCollection, useLiveDocument } from '../lib/liveCache';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { motion, AnimatePresence, Reorder, useDragControls } from 'motion/react';
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES, formatAmountCompact, getCategoryClassification } from '../lib/constants';
import ExpenseQuickView from '../components/ExpenseQuickView';
import SwipeRow from '../components/SwipeRow';
import { buildRoster } from '../lib/groupParticipants';
import { ChatButton, ChatPanel, useGameChat } from '../components/GameChat';
import { FAVORITABLE_BY_KEY } from '../lib/favorites';
import { getBudgetStatus } from '../lib/budget';
import { groupIconEmoji } from '../lib/groupIcons';
import { clsx } from 'clsx';
import { currentLocalMonthKey } from '../lib/dateUtils';
import { useLanguage } from '../context/LanguageContext';
import GroupQuickActionsMenu from '../components/GroupQuickActionsMenu';
import ImageLightbox from '../components/ImageLightbox';
import { peekRecentlyAdded, clearRecentlyAdded } from '../lib/recentlyAddedExpenses';
import { setExpandGroupTileFn } from '../lib/dashboardTileRef';
import AccountsExplainerModal from '../components/AccountsExplainerModal';
import StreaksPanel from '../components/StreaksPanel';
import VoiceQuickAdd from '../components/VoiceQuickAdd';
import { QUICK_ADDED_EVENT } from '../lib/voiceQuickAdd';
import { speechAvailableHere } from '../lib/speech';
import { netBalances, simplifyDebts } from '../lib/settleMath';
import { useGroupSets, GroupSet } from '../lib/groupSets';
import { GroupSetEditor } from '../components/GroupSets';
import SetSummaryCard, { SummaryGroup } from '../components/SetSummaryCard';
import PaymentsGroupCard from '../components/PaymentsGroupCard';
import { KIND_STYLE, kindOf } from '../lib/groupKindStyle';

const CATEGORIES = EXPENSE_CATEGORIES;

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  EUR: '€',
  GBP: '£',
  INR: '₹',
  CAD: 'C$',
  AUD: 'A$',
  AED: 'AED',
  EGP: 'E£'
};

// Which groups are expanded is purely a per-device display preference — localStorage, not
// Firestore, so it doesn't need a rules change and stays snappy (no round-trip to toggle). Tracked
// as "expanded" (opt-in) rather than "collapsed" (opt-out) so groups default to COLLAPSED — a
// brand new group, or one from before this feature existed, is collapsed until the user
// explicitly expands it.
//
// A group tile actually has THREE display states, not two — added a level below what used to be
// the only two (this ambiguity is why the two-set design below exists rather than one three-valued
// map): a group's tile state is derived, never stored directly —
//   1. header-only  — icon/name/member-count/menu row, nothing else. The new default.
//   2. revealed     — adds the action icons, budget bar, and Income/Expense/Net + Last Month
//                      footer. This is what "expanded" (below) already meant before this change.
//   3. fully expanded — adds the Latest Spend list on top of everything in state 2.
// `expandedGroupIds` (state 3) is untouched, same key/shape as before — a group already in it from
// before this feature existed stays fully expanded, not reset to header-only, since silently
// discarding a preference someone already set is worse than the slightly inconsistent-looking
// "some tiles default further open than others" right after this ships. `revealedGroupIds` (state
// >= 2) is new and starts empty for everyone — state 3 implies state 2 by simple OR, so a group
// doesn't need to be in both sets to render at state 3; see tileStateFor() below.
const EXPANDED_STORAGE_KEY = 'familyledger_expanded_groups';
const REVEALED_STORAGE_KEY = 'familyledger_revealed_groups';

function loadIdSet(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key);
    return new Set(raw ? JSON.parse(raw) : []);
  } catch {
    return new Set();
  }
}

function loadExpandedGroups(): Set<string> {
  return loadIdSet(EXPANDED_STORAGE_KEY);
}

type GroupTileState = 1 | 2 | 3;

function tileStateFor(groupId: string, expandedGroupIds: Set<string>, revealedGroupIds: Set<string>): GroupTileState {
  if (expandedGroupIds.has(groupId)) return 3;
  if (revealedGroupIds.has(groupId)) return 2;
  return 1;
}

// Deterministic per-pair id for a 1:1 chat — sorted so it's the same regardless of who opens it
// first, matching the `${uid}_${groupId}` style ids already used elsewhere (members docs, etc.).
function dmChatId(uidA: string, uidB: string): string {
  return [uidA, uidB].sort().join('_');
}

export default function Dashboard() {
  const { user, profile, admin } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { t } = useLanguage();

  // A tapped "new direct message" push (see /api/chat/send's dm_chat type + pushNotifications.ts)
  // deep-links here as `/?dm=<otherUid>` — then scrubbed from the URL so it doesn't reopen on
  // every subsequent render/back-navigation. Reacts to searchParams itself, not a mount-only
  // effect — Dashboard is the default landing screen, so it's very often ALREADY mounted when a
  // DM notification is tapped; React Router reuses that instance instead of remounting it, and a
  // mount-only effect would never see the new `dm=` param.
  const [activeDmUid, setActiveDmUid] = useState<string | null>(null);
  useEffect(() => {
    const dm = searchParams.get('dm');
    if (dm) {
      setActiveDmUid(dm);
      const next = new URLSearchParams(searchParams);
      next.delete('dm');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  // Fetch memberships for current user
  const [membershipsValue, membershipsLoading] = useLiveCollection(
    user ? `members:user:${user.uid}` : null,
    () => query(collection(db, 'members'), where('userId', '==', user!.uid)),
  );

  // Motivation banner — shown only for a user with genuinely nothing set up yet (no financial
  // account, no goal beyond the automatic Cash Savings catch-all), same "zero accounts AND zero
  // goals" check server.ts's computeGoalsAndAccountsSnapshot uses for the weekly nudge cron, just
  // done client-side here since Dashboard already has a live profile/auth context to key off of.
  // Dismissal is per-session only (plain state, not persisted) — the whole point is this keeps
  // coming back until the user actually sets something up, rather than being silenceable forever.
  const [financialAccountsValue] = useLiveCollection(
    user ? `financialAccounts:user:${user.uid}` : null,
    () => query(collection(db, 'financialAccounts'), where('userId', '==', user!.uid)),
  );
  const [goalsForBannerValue] = useLiveCollection(
    user ? `goals:user:${user.uid}` : null,
    () => query(collection(db, 'goals'), where('userId', '==', user!.uid)),
  );
  const hasAnyAccount = (financialAccountsValue?.docs || []).some((d) => !d.data().archived);
  const hasAnyRealGoal = (goalsForBannerValue?.docs || []).some((d) => {
    const data = d.data();
    return data.status !== 'archived' && !data.isCashHolding;
  });
  // "Not now" hides the tile for 7 days. It is remembered on this phone and on the account (so another phone agrees), not only
  // for this visit: the old in-memory flag brought the tile back on every relaunch.
  const SAVINGS_TILE_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;
  // A new account does not see it until it is 7 days old: the first week is about groups and expenses, not savings.
  const accountCreatedAt = user?.metadata?.creationTime ? Date.parse(user.metadata.creationTime) : NaN;
  const savingsTileTooEarly = Number.isFinite(accountCreatedAt) && Date.now() - accountCreatedAt < 7 * 24 * 60 * 60 * 1000;
  const savingsSnoozeKey = `fl_savings_tile_snoozed_${user?.uid || ''}`;
  const [accountsGoalsBannerDismissed, setAccountsGoalsBannerDismissed] = useState(false);
  const savingsTileSnoozed = (() => {
    let at = profile?.accountsGoalsBannerSnoozedAt ? Date.parse(profile.accountsGoalsBannerSnoozedAt) || 0 : 0;
    try { at = Math.max(at, Number(localStorage.getItem(savingsSnoozeKey)) || 0); } catch { /* storage unavailable */ }
    return Date.now() - at < SAVINGS_TILE_SNOOZE_MS;
  })();
  const snoozeSavingsTile = () => {
    setAccountsGoalsBannerDismissed(true);
    try { localStorage.setItem(savingsSnoozeKey, String(Date.now())); } catch { /* storage unavailable */ }
    if (user) updateDoc(doc(db, 'users', user.uid), { accountsGoalsBannerSnoozedAt: new Date().toISOString() }).catch((err) => console.error('Could not save the snooze:', err));
  };
  // Waits for both queries to actually resolve (not `undefined`, i.e. still loading) before
  // deciding to show — otherwise every user would flash the banner for a moment on every load.
  const showAccountsGoalsBanner =
    !!user && financialAccountsValue !== undefined && goalsForBannerValue !== undefined
    && !!profile && !savingsTileTooEarly && !hasAnyAccount && !hasAnyRealGoal && !accountsGoalsBannerDismissed && !savingsTileSnoozed;
  const [showBannerAccountsExplainer, setShowBannerAccountsExplainer] = useState(false);

  const memberships = membershipsValue?.docs.map(doc => ({ id: doc.id, ...doc.data() })) || [];

  // Just enough group data (archived status only) to split memberships into active vs archived
  // BEFORE rendering — each GroupCard still fetches its own full group doc independently, this is
  // only for deciding which of the two sections below a given group belongs in. Same `in`-query
  // cap (30) already accepted elsewhere in this codebase for the same "one query per dashboard
  // load" shape.
  const membershipGroupIds = useMemo(() => (memberships as any[]).map((m) => m.groupId), [memberships]);
  const [groupsMetaValue] = useLiveCollection(
    membershipGroupIds.length > 0 ? `groups:in:${membershipGroupIds.slice(0, 30).join(',')}` : null,
    () => query(collection(db, 'groups'), where('__name__', 'in', membershipGroupIds.slice(0, 30))),
  );
  // This is a SEPARATE, chained listener (only starts once membershipGroupIds is known), so it
  // resolves a moment AFTER membershipsLoading already flips false — during that gap,
  // groupsMetaValue is still undefined, archivedGroupIds below would read as empty, and every
  // archived group would briefly render in the ACTIVE grid before "jumping" into the archived
  // section once this catches up. `groupsMetaReady` gates the split below so that never renders.
  const groupsMetaReady = membershipGroupIds.length === 0 || groupsMetaValue !== undefined;
  const archivedGroupIds = useMemo(() => {
    const set = new Set<string>();
    groupsMetaValue?.docs.forEach((d) => { if (d.data().archived) set.add(d.id); });
    return set;
  }, [groupsMetaValue]);

  // Direct 1:1 chat with a group co-member — opened from anywhere via `setActiveDmUid` (a member
  // row's chat button, or the `?dm=` deep link above). Reuses the exact same ChatPanel/comments
  // shape as group/game chat (see /api/chat/send's 'dm' surface), just scoped to a
  // `directChats/{sortedUidPair}` doc instead of a group or game. Only one DM can be open at a
  // time, same single-panel pattern as group chat.
  const activeDmChatId = user && activeDmUid ? dmChatId(user.uid, activeDmUid) : undefined;
  const { messages: dmMessages, loading: dmLoading } = useGameChat('directChats', activeDmChatId);
  const [activeDmUserValue] = useLiveDocument(activeDmUid ? `users/${activeDmUid}` : null);
  const activeDmUserName = activeDmUserValue?.data()?.displayName;

  // Favorites are stored as bare keys (see lib/favorites.ts) — resolved against the shared
  // registry here so this row stays in sync with GamesHub/Tools without duplicating any labels.
  // Unknown keys (e.g. an item that's since been removed from the registry) are silently dropped
  // rather than rendering a broken tile.
  const favoriteItems = (profile?.favorites || [])
    .filter((key: string) => key !== 'admin-panel' || admin?.isAdmin)
    .map((key: string) => FAVORITABLE_BY_KEY[key])
    .filter(Boolean);

  // Groups display in the user's own chosen order (`users/{uid}.groupOrder`, a plain array of
  // groupIds) — any group not yet in that list (brand new, or from before this feature existed)
  // just keeps its natural membership order, appended after the ones the user HAS arranged.
  const groupOrder: string[] = profile?.groupOrder || [];
  const orderedMemberships = useMemo(() => {
    const byGroupId = new Map((memberships as any[]).map((m) => [m.groupId, m]));
    const ordered: any[] = [];
    for (const gid of groupOrder) {
      const m = byGroupId.get(gid);
      if (m) {
        ordered.push(m);
        byGroupId.delete(gid);
      }
    }
    for (const m of memberships as any[]) if (byGroupId.has(m.groupId)) ordered.push(m);
    return ordered;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [membershipsValue, groupOrder.join(',')]);

  // Archived groups drop out of the main grid entirely and into their own collapsed section
  // below it — separate reorder scope too (archived groups aren't part of the drag-to-reorder
  // list, there's nothing to arrange in a section that's collapsed by default).
  const activeMemberships = useMemo(
    () => orderedMemberships.filter((m: any) => !archivedGroupIds.has(m.groupId)),
    [orderedMemberships, archivedGroupIds],
  );
  const archivedMemberships = useMemo(
    () => orderedMemberships.filter((m: any) => archivedGroupIds.has(m.groupId)),
    [orderedMemberships, archivedGroupIds],
  );

  // Sets: a saved list of groups. Choosing one narrows this page to those groups, with a summary on top. The choice is remembered on this device.
  const { sets, loaded: setsLoaded, confirmed: setsConfirmed, saveSets } = useGroupSets();
  const homeScopeKey = user ? `familyledger_home_set_${user.uid}` : '';
  const [homeScope, setHomeScope] = useState<string>('all');
  useEffect(() => {
    if (!homeScopeKey) return;
    try { const saved = localStorage.getItem(homeScopeKey); if (saved) setHomeScope(saved); } catch { /* not remembered this time */ }
  }, [homeScopeKey]);
  const chooseHomeScope = (id: string) => {
    setHomeScope(id);
    try { if (homeScopeKey) localStorage.setItem(homeScopeKey, id); } catch { /* not remembered this time */ }
  };
  const activeHomeSet = homeScope !== 'all' ? sets.find((x) => x.id === homeScope) || null : null;
  // a remembered set that has since been deleted goes back to All
  useEffect(() => {
    if (setsLoaded && homeScope !== 'all' && !activeHomeSet) chooseHomeScope('all');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setsLoaded, homeScope, activeHomeSet]);
  const [editingSet, setEditingSet] = useState<GroupSet | 'new' | null>(null);
  const inHomeSet = (m: any) => !activeHomeSet || activeHomeSet.groupIds.includes(m.groupId);
  const shownActiveMemberships = activeMemberships.filter(inHomeSet);
  const shownArchivedMemberships = archivedMemberships.filter(inHomeSet);
  const metaGroups: SummaryGroup[] = (groupsMetaValue?.docs || []).map((d) => {
    const g: any = d.data();
    return { id: d.id, name: g.name || '', icon: g.icon, photoURL: g.photoURL || null, archived: !!g.archived, currency: g.currency };
  });
  // "Getting started" card for people who joined recently (WelcomeChecklist.tsx). While it is showing it takes the place of the lone empty-state card.
  const isNewUser = useIsNewUser();
  const [welcomeHidden, setWelcomeHidden] = useState(isWelcomeHidden);
  const welcomeShowing = isNewUser && !welcomeHidden;
  const hasOtherMembers = (groupsMetaValue?.docs || []).some((d) => Number((d.data() as any).memberCount || 0) > 1);
  const [archivedCollapsed, setArchivedCollapsed] = useState(true);
  const [showReorderModal, setShowReorderModal] = useState(false);
  const [dragOrder, setDragOrder] = useState<string[]>([]);
  const [savingOrder, setSavingOrder] = useState(false);

  // There used to be an effect here that tried to detect "a group was JUST archived" (by diffing
  // archivedGroupIds against its own previous value) and would auto-expand + auto-scroll to the
  // Archived section, plus play an entrance animation on the newly-added row. Removed — it kept
  // misfiring on a completely ordinary page load: this screen's Firestore listeners often deliver
  // a fast cache snapshot before the real one, so the very first render could see an empty
  // archivedGroupIds, then a moment later the real one with the group already in it — read by the
  // old effect as "newly archived," even though nothing had actually changed. That's what looked
  // like "the group keeps going to archive" every time the page was opened. An archived group now
  // stays exactly where it is — plain, static, in the collapsed section — until the user
  // explicitly taps Resume. No auto-expand, no auto-scroll, no animation tied to the transition.

  const openReorderModal = () => {
    // a membership whose group was deleted has nothing to show or to order, so it is left out of the list
    const existing = new Set(metaGroups.map((g) => g.id));
    setDragOrder(activeMemberships.map((m: any) => m.groupId).filter((id: string) => !groupsMetaReady || existing.has(id)));
    setShowReorderModal(true);
  };

  const handleSaveOrder = async () => {
    if (!user) return;
    setSavingOrder(true);
    try {
      await updateDoc(doc(db, 'users', user.uid), { groupOrder: dragOrder });
      setShowReorderModal(false);
    } catch (err) {
      console.error('Failed to save group order:', err);
    } finally {
      setSavingOrder(false);
    }
  };

  // A group with expense(s) just added via AddExpense.tsx's "Save"/"Save & Add More" should be
  // visibly expanded when we land back here, or the highlighted rows below would have nowhere to
  // show. Read once, synchronously, before first paint (lazy useState initializer — same pattern
  // loadExpandedGroups already uses) rather than in an effect, so the very first render already
  // has the right groups expanded instead of a collapsed-then-expanded flash. Cleared right after
  // so a later reload doesn't keep re-highlighting the same entries.
  const [pendingHighlights, setPendingHighlights] = useState<Record<string, string[]>>(() => peekRecentlyAdded());
  useEffect(() => {
    if (Object.keys(pendingHighlights).length > 0) clearRecentlyAdded();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [expandedGroupIds, setExpandedGroupIds] = useState<Set<string>>(() => {
    const base = loadExpandedGroups();
    Object.keys(pendingHighlights).forEach((gid) => base.add(gid));
    return base;
  });
  const [revealedGroupIds, setRevealedGroupIds] = useState<Set<string>>(() => loadIdSet(REVEALED_STORAGE_KEY));

  // An expense just added by voice (see lib/voiceQuickAdd.ts) while this screen is already showing: open that group's tile fully and
  // highlight the new line right away, the same highlight a saved-from-the-form expense gets when you come back here.
  useEffect(() => {
    const onQuickAdded = (e: Event) => {
      const { groupId, expenseId } = (e as CustomEvent<{ groupId: string; expenseId: string }>).detail || ({} as any);
      if (!groupId || !expenseId) return;
      setPendingHighlights((prev) => ({ ...prev, [groupId]: [...(prev[groupId] || []), expenseId] }));
      setRevealedGroupIds((prev) => (prev.has(groupId) ? prev : new Set(prev).add(groupId)));
      setExpandedGroupIds((prev) => (prev.has(groupId) ? prev : new Set(prev).add(groupId)));
    };
    window.addEventListener(QUICK_ADDED_EVENT, onQuickAdded);
    return () => window.removeEventListener(QUICK_ADDED_EVENT, onQuickAdded);
  }, []);

  // Cycles a tile 1 -> 2 -> 3 -> 1 (see tileStateFor's header comment for what each state shows).
  // Each set is independently persisted to its own localStorage key; state 3 -> 1 clears BOTH so a
  // fully-collapsed tile doesn't secretly still count as "revealed" underneath.
  const cycleGroupState = (groupId: string) => {
    const current = tileStateFor(groupId, expandedGroupIds, revealedGroupIds);
    if (current === 1) {
      setRevealedGroupIds((prev) => {
        const next = new Set(prev).add(groupId);
        try { localStorage.setItem(REVEALED_STORAGE_KEY, JSON.stringify(Array.from(next))); } catch {}
        return next;
      });
    } else if (current === 2) {
      setExpandedGroupIds((prev) => {
        const next = new Set(prev).add(groupId);
        try { localStorage.setItem(EXPANDED_STORAGE_KEY, JSON.stringify(Array.from(next))); } catch {}
        return next;
      });
    } else {
      setExpandedGroupIds((prev) => {
        if (!prev.has(groupId)) return prev;
        const next = new Set(prev);
        next.delete(groupId);
        try { localStorage.setItem(EXPANDED_STORAGE_KEY, JSON.stringify(Array.from(next))); } catch {}
        return next;
      });
      setRevealedGroupIds((prev) => {
        if (!prev.has(groupId)) return prev;
        const next = new Set(prev);
        next.delete(groupId);
        try { localStorage.setItem(REVEALED_STORAGE_KEY, JSON.stringify(Array.from(next))); } catch {}
        return next;
      });
    }
  };

  // Registers the 'group-explore' tour's "expand this specific tile" hook (dashboardTileRef.ts) —
  // jumps a tile straight to state 3 (same as three taps of cycleGroupState above) so its action
  // icons/budget/recent-spend exist in the DOM for the tour to spotlight, without depending on
  // whichever state a real user last left the tile in.
  useEffect(() => {
    setExpandGroupTileFn((groupId: string) => {
      setRevealedGroupIds((prev) => (prev.has(groupId) ? prev : new Set(prev).add(groupId)));
      setExpandedGroupIds((prev) => (prev.has(groupId) ? prev : new Set(prev).add(groupId)));
    });
    return () => setExpandGroupTileFn(null);
  }, []);

  return (
    <div className="fl-aurora-home p-4 md:p-8 max-w-4xl mx-auto space-y-6 pb-44 md:pb-44">
      <AuroraGreeting />
      <AuroraBento />
      <StreaksPanel />
      {welcomeShowing && !membershipsLoading && groupsMetaReady && (
        <WelcomeChecklist
          groupIds={activeMemberships.map((m: any) => m.groupId)}
          hasOtherMembers={hasOtherMembers}
          onHide={() => setWelcomeHidden(true)}
          onTour={activeMemberships.length > 0 ? () => startTour('group-explore', { groupId: activeMemberships[0].groupId }) : undefined}
        />
      )}
      <PeopleStrip quiet={welcomeShowing} />
      <TodayTile groupIds={activeMemberships.map((m: any) => m.groupId).slice(0, 30)} />
      {showAccountsGoalsBanner && (
        <div className="bg-primary/5 border border-primary/20 rounded-2xl p-4 flex items-start gap-3">
          <span className="text-2xl shrink-0">💰</span>
          <div className="flex-1 min-w-0 space-y-1">
            <p className="text-sm font-bold text-primary">Track your real savings, too</p>
            <p className="text-xs text-text-muted leading-relaxed">
              You haven't set up any accounts or goals yet — separate from your group expenses, this is where FamilyLedger tracks what you're actually saving toward.
            </p>
            <div className="flex items-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => setShowBannerAccountsExplainer(true)}
                className="text-xs font-bold text-primary hover:underline"
              >
                Set it up →
              </button>
              <button
                type="button"
                onClick={snoozeSavingsTile}
                className="text-xs font-bold text-text-muted hover:text-primary"
              >
                Not now
              </button>
            </div>
          </div>
        </div>
      )}
      {showBannerAccountsExplainer && (
        <AccountsExplainerModal
          onClose={() => { setShowBannerAccountsExplainer(false); navigate('/goals/accounts?openAdd=1&guide=1&onboarding=1'); }}
        />
      )}
      {favoriteItems.length > 0 && (
        <section>
          {/* always visible: one scrolling line of shortcuts, no open/close */}
          <h3 className="text-[11px] font-black text-primary uppercase tracking-wider mb-1.5">{t('dashboard.favorites')}</h3>
          <div className="flex gap-2 overflow-x-auto pb-1 no-scrollbar">
            {favoriteItems.map((item) => (
              <button
                type="button"
                key={item.key}
                onClick={() => navigate(item.to)}
                className="shrink-0 flex items-center gap-2 bg-white rounded-xl border border-border-subtle pl-1.5 pr-3 py-1.5 hover:shadow-sm active:scale-95 transition-all"
              >
                <span className="w-8 h-8 rounded-lg bg-primary/5 flex items-center justify-center text-lg">{item.icon}</span>
                <span className="text-xs font-bold text-on-surface whitespace-nowrap">{item.label}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      <section>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-2xl font-bold text-primary">{t('nav.groups')}</h3>
          <div className="flex items-center gap-2">
            {activeMemberships.length > 1 && (
              <button
                onClick={openReorderModal}
                title={t('dashboard.reorderGroups')}
                className="w-10 h-10 rounded-xl border border-border-subtle text-primary flex items-center justify-center hover:bg-surface-container active:scale-95 transition-all"
              >
                <span className="material-symbols-outlined text-[20px]">swap_vert</span>
              </button>
            )}
            <button
              data-tour="dashboard-new-group"
              onClick={() => navigate('/create-group')}
              className="bg-primary text-white px-4 py-2 rounded-xl font-bold flex items-center gap-2 hover:opacity-90 active:scale-95 shadow-md text-sm"
            >
              <span className="material-symbols-outlined text-[18px]">add</span>
              <span>{t('dashboard.newGroup')}</span>
            </button>
          </div>
        </div>

        {(activeMemberships.length > 1 || sets.length > 0) && (
          <div className="mb-4">
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar -mx-1 px-1">
            <span className="shrink-0 pr-0.5 text-[10px] font-black uppercase tracking-[0.12em] text-slate-500" title="A set is a saved list of your groups">Sets</span>
            {[{ id: 'all', label: t('groupExpenses.all'), icon: '' }, ...sets.map((x) => ({ id: x.id, label: x.name, icon: x.icon }))].map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => chooseHomeScope(c.id)}
                className={clsx('shrink-0 rounded-full px-3.5 py-1.5 text-xs font-black border transition-all active:scale-95', (c.id === 'all' ? !activeHomeSet : activeHomeSet?.id === c.id) ? 'text-white border-transparent shadow-md bg-gradient-to-r from-[#0f7a8f] to-[#22c1a5]' : 'bg-white text-slate-600 border-slate-200')}
              >
                {c.icon ? `${c.icon} ` : ''}{c.label}
              </button>
            ))}
            <button type="button" onClick={() => setEditingSet('new')} title="Make a new set of groups" className="shrink-0 rounded-full px-3 py-1.5 text-xs font-black border border-dashed border-slate-300 text-[#0f7a8f] active:scale-95">{sets.length < 2 ? '＋ New set' : '＋'}</button>
          </div>
          {/* until there is a set, say what it is for */}
          {setsConfirmed && sets.length === 0 && <p className="mt-1.5 px-0.5 text-[11px] leading-snug text-text-muted">A set groups some of your groups, like Everyday or Festivals, so you can see their spending together here and in Analysis.</p>}
          </div>
        )}
        {activeHomeSet && (
          <div className="mb-4">
            <SetSummaryCard
              set={activeHomeSet}
              groups={metaGroups.filter((g) => !g.archived && activeHomeSet.groupIds.includes(g.id))}
              onEdit={() => setEditingSet(activeHomeSet)}
              onAnalyse={() => navigate(`/analysis?set=${activeHomeSet.id}`)}
              onAdd={() => navigate('/add-expense')}
            />
          </div>
        )}
        {editingSet && (
          <GroupSetEditor
            groups={metaGroups}
            sets={sets}
            initial={editingSet === 'new' ? null : editingSet}
            onSave={async (next) => {
              await saveSets(next);
              // a set just made is opened right away
              if (editingSet === 'new') {
                const made = next.find((x) => !sets.some((o) => o.id === x.id));
                if (made) chooseHomeScope(made.id);
              }
            }}
            onClose={() => setEditingSet(null)}
          />
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {membershipsLoading || !groupsMetaReady ? (
          // placeholder cards instead of a "Loading…" line, so nothing appears and disappears and the real cards replace them in the same space
          <>
            <div aria-hidden className="h-[150px] rounded-2xl bg-border-subtle/50 animate-pulse" />
            <div aria-hidden className="h-[150px] rounded-2xl bg-border-subtle/50 animate-pulse" />
          </>
        ) : activeMemberships.length === 0 && archivedMemberships.length === 0 && welcomeShowing ? null : activeMemberships.length === 0 && archivedMemberships.length === 0 ? (
          // Invite-flow spec's first step: a user with literally no group yet can't do anything
          // else in the app (no expenses to log, nobody to invite), so this replaces the empty
          // grid with an assertive, always-visible prompt rather than just leaving the "+ New
          // Group" button in the header to be the only affordance — easy to miss on a first
          // launch. Deliberately not a dismissible/one-time modal like AddFamilyMemberPrompt: it
          // should keep showing for as long as the condition (zero groups) is actually true.
          <div className="col-span-full bg-white rounded-2xl border border-dashed border-primary/30 p-8 text-center space-y-4">
            <div className="w-16 h-16 bg-primary/10 rounded-full flex items-center justify-center mx-auto text-3xl">👋</div>
            <div className="space-y-1">
              <h4 className="text-lg font-bold text-primary">Create your first group</h4>
              <p className="text-sm text-text-muted max-w-xs mx-auto">Start tracking and splitting expenses with your family, roommates, or friends.</p>
            </div>
            <button
              onClick={() => navigate('/create-group')}
              className="bg-primary text-white px-6 py-3 rounded-xl font-bold inline-flex items-center gap-2 hover:opacity-90 active:scale-95 shadow-md text-sm"
            >
              <span className="material-symbols-outlined text-[18px]">add</span>
              Create Group
            </button>
          </div>
        ) : (
          <AnimatePresence mode="popLayout">
            {shownActiveMemberships.map((membership, index) => (
              <GroupCard
                key={membership.id}
                groupId={membership.groupId}
                index={index}
                isFirst={index === 0}
                tileState={tileStateFor(membership.groupId, expandedGroupIds, revealedGroupIds)}
                onToggleCollapse={() => cycleGroupState(membership.groupId)}
                highlightExpenseIds={pendingHighlights[membership.groupId]}
              />
            ))}
          </AnimatePresence>
        )}
      </div>
      </section>

      {shownArchivedMemberships.length > 0 && (
        <section>
          <button
            type="button"
            onClick={() => setArchivedCollapsed((c) => !c)}
            className="w-full flex items-center justify-between mb-3"
          >
            <h3 className="text-sm font-black text-text-muted uppercase tracking-wider flex items-center gap-1.5">
              <span className="material-symbols-outlined text-[16px]">archive</span>
              {t('dashboard.archivedGroups')} ({shownArchivedMemberships.length})
            </h3>
            <span className={clsx('material-symbols-outlined text-text-muted transition-transform', archivedCollapsed && '-rotate-90')}>expand_more</span>
          </button>
          <motion.div
            initial={false}
            animate={{ height: archivedCollapsed ? 0 : 'auto', opacity: archivedCollapsed ? 0 : 1 }}
            transition={{ duration: 0.2, ease: 'easeInOut' }}
            className="overflow-hidden"
          >
            <div className="space-y-2">
              {shownArchivedMemberships.map((membership: any) => (
                <ArchivedGroupRow key={membership.id} groupId={membership.groupId} />
              ))}
            </div>
          </motion.div>
        </section>
      )}

      {showReorderModal && (
        <div className="fixed inset-0 z-[280] flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={() => setShowReorderModal(false)} />
          <div
            className="relative w-full sm:max-w-sm bg-white rounded-t-3xl sm:rounded-3xl shadow-2xl p-5 space-y-4 max-h-[85vh] flex flex-col"
            style={{ paddingBottom: 'calc(1.25rem + env(safe-area-inset-bottom))' }}
          >
            <div className="flex items-center justify-between shrink-0">
              <h2 className="text-base font-black text-primary">{t('dashboard.reorderGroups')}</h2>
              <button onClick={() => setShowReorderModal(false)} className="p-1.5 text-text-muted hover:bg-surface rounded-full">
                <span className="material-symbols-outlined text-[20px] block">close</span>
              </button>
            </div>
            <p className="text-xs text-text-muted shrink-0">Drag to set the order your groups show on the dashboard.</p>
            <Reorder.Group axis="y" values={dragOrder} onReorder={setDragOrder} className="space-y-2 overflow-y-auto flex-1 min-h-0 overscroll-contain">
              {dragOrder.map((groupId) => (
                <ReorderRow key={groupId} groupId={groupId} />
              ))}
            </Reorder.Group>
            <button
              onClick={handleSaveOrder}
              disabled={savingOrder}
              className="w-full py-3 bg-primary text-white font-bold rounded-2xl disabled:opacity-50 shrink-0"
            >
              {savingOrder ? t('common.saving') : t('common.done')}
            </button>
          </div>
        </div>
      )}

      {activeDmUid && user && (
        <ChatPanel
          collectionName="directChats"
          gameId={activeDmChatId!}
          messages={dmMessages}
          loading={dmLoading}
          myUid={user.uid}
          myDisplayName={profile?.displayName || user.displayName || 'Someone'}
          myPhotoURL={profile?.photoURL || user.photoURL || ''}
          otherUids={activeDmUid ? [activeDmUid] : []}
          onClose={() => setActiveDmUid(null)}
          title={activeDmUserName ? `Chat with ${activeDmUserName}` : 'Direct Message'}
        />
      )}
    </div>
  );
}

// A single draggable row inside the reorder modal — deliberately much simpler than the full
// GroupCard (just enough to identify the group while dragging), so there's no ambiguity between
// "start a drag" and "tap a button" the way there would be if the full card were made draggable.
const ReorderRow: React.FC<{ groupId: string }> = ({ groupId }) => {
  const [groupValue] = useLiveDocument(`groups/${groupId}`);
  const group = groupValue?.data();
  // Only the grip starts a drag. If the whole row did, a finger swipe on the list would drag a row instead of scrolling, and the last groups could not be reached.
  const controls = useDragControls();
  return (
    <Reorder.Item
      value={groupId}
      dragListener={false}
      dragControls={controls}
      className="bg-white rounded-xl border border-border-subtle p-3 flex items-center gap-3 shadow-sm"
    >
      <span onPointerDown={(e) => controls.start(e)} className="material-symbols-outlined text-text-muted shrink-0 cursor-grab active:cursor-grabbing p-1 -m-1" style={{ touchAction: 'none' }} aria-label="Drag to reorder">drag_indicator</span>
      <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center shrink-0 overflow-hidden">
        {group?.photoURL ? (
          <img src={group.photoURL} alt="" className="w-full h-full object-cover" referrerPolicy="no-referrer" />
        ) : (
          <span className="text-lg">{groupIconEmoji(group?.icon)}</span>
        )}
      </div>
      <span className="font-bold text-sm text-on-surface truncate flex-1">{group?.name || '…'}</span>
    </Reorder.Item>
  );
};

// Deliberately lighter than GroupCard — an archived group is tucked away in a collapsed section
// most people rarely open, so it gets a plain row (icon, name, member count, Resume) rather than
// the full spending-chart/budget/expense-list treatment, which would mean fetching and rendering
// all of that for groups the user has specifically said they're done actively using.
function ArchivedGroupRow({ groupId }: any) {
  const [groupDoc] = useLiveDocument(`groups/${groupId}`);
  const group = groupDoc?.data() as any;
  const [membersValue] = useLiveCollection(`members:group:${groupId}`, () => query(collection(db, 'members'), where('groupId', '==', groupId)));
  const memberCount = membersValue?.docs.length || 0;
  const [resuming, setResuming] = useState(false);

  const handleResume = async () => {
    setResuming(true);
    try {
      await updateDoc(doc(db, 'groups', groupId), { archived: false, archivedAt: null });
    } catch (err) {
      console.error('Failed to resume group:', err);
      setResuming(false);
    }
  };

  if (!group) return null;

  return (
    // Plain, static row — no entrance/exit animation. An archived group stays exactly as it
    // rendered on the previous visit; there's no "just landed here" moment to sell, and no
    // "squeeze" out on resume either (see the note above ArchivedGroupRow's declaration).
    <div className="flex items-center gap-3 bg-white rounded-xl border border-border-subtle p-3 opacity-80">
      <div className="w-9 h-9 rounded-lg bg-surface-container-high flex items-center justify-center shrink-0 overflow-hidden">
        {group.photoURL ? (
          <img src={group.photoURL} alt="" className="w-full h-full object-cover" referrerPolicy="no-referrer" />
        ) : (
          <span className="text-lg">{groupIconEmoji(group.icon)}</span>
        )}
      </div>
      <div className="flex-1 min-w-0">
        <p className="font-bold text-sm text-text-muted truncate">{group.name}</p>
        <p className="text-[10px] text-text-muted">{memberCount} {memberCount === 1 ? 'member' : 'members'}</p>
      </div>
      <button
        onClick={handleResume}
        disabled={resuming}
        className="text-xs font-bold text-primary px-3 py-1.5 rounded-lg bg-primary/10 disabled:opacity-50 shrink-0 active:scale-95 transition-all"
      >
        {resuming ? '…' : 'Resume'}
      </button>
    </div>
  );
}

function GroupCard({ groupId, index, isFirst, tileState, onToggleCollapse, highlightExpenseIds }: any) {
  // Fades the highlight after a few seconds rather than leaving it on indefinitely — it's meant
  // to draw the eye to what was just added, not become a permanent marker. `highlightExpenseIds`
  // itself never changes after Dashboard's initial mount (see peekRecentlyAdded there), so this
  // only needs to run once.
  const [showHighlight, setShowHighlight] = useState(!!highlightExpenseIds?.length);
  const [showVoice, setShowVoice] = useState(false);
  // Re-runs whenever a NEW id joins the list (an expense added by voice while this tile is on screen), not only at first paint.
  const highlightKey = (highlightExpenseIds || []).join(',');
  useEffect(() => {
    if (!highlightKey) return;
    setShowHighlight(true);
    const timer = setTimeout(() => setShowHighlight(false), 6000);
    return () => clearTimeout(timer);
  }, [highlightKey]);
  const highlightedIds = useMemo(() => new Set<string>(highlightExpenseIds || []), [highlightExpenseIds]);
  const navigate = useNavigate();
  const { user, profile } = useAuth();
  const { t } = useLanguage();
  const [quickViewExpense, setQuickViewExpense] = useState<any>(null);
  const [quickViewIntent, setQuickViewIntent] = useState<'edit' | 'move' | 'delete' | undefined>(undefined);
  const [showQuickActions, setShowQuickActions] = useState(false);
  // Filters the "Latest Spend" list below to just this member's own entries — tapping the same
  // avatar again clears it. Local to this card (not persisted), same lifecycle as `tileState`.
  const [spendMemberFilter, setSpendMemberFilter] = useState<string | null>(null);
  // Same idea, for Essential/Optional (see lib/constants.ts's getCategoryClassification) — both
  // filters combine (AND), so a member + classification can be selected together.
  const [spendClassificationFilter, setSpendClassificationFilter] = useState<'essential' | 'optional' | null>(null);
  const [poking, setPoking] = useState(false);
  const [poked, setPoked] = useState(false);
  const [showChat, setShowChat] = useState(false);
  const [showExpandedIcon, setShowExpandedIcon] = useState(false);
  const { messages: chatMessages, loading: chatLoading, hasUnseen: chatUnseen, markSeen: markChatSeen } = useGameChat('groups', groupId);

  const handlePokeAll = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!user || poking) return;
    setPoking(true);
    try {
      const idToken = await user.getIdToken();
      const res = await fetch('/api/poke-member', {
        method: 'POST',
        headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ groupId, pokeAll: true }),
      });
      if (!res.ok) throw new Error('Failed to poke.');
      setPoked(true);
      setTimeout(() => setPoked(false), 2000);
    } catch (err) {
      console.error('Poke all error:', err);
    } finally {
      setPoking(false);
    }
  };

  const [groupValue, groupLoading] = useLiveDocument(`groups/${groupId}`);
  const group = groupValue?.data();

  const [membersValue] = useLiveCollection(
    `members:group:${groupId}`,
    () => query(collection(db, 'members'), where('groupId', '==', groupId)),
  );
  // `id: d.id` matters here, not just the field data — GroupQuickActionsMenu's Leave/Delete Group
  // flows both do `deleteDoc(doc(db, 'members', currentMember.id))`, and without the doc id spread
  // in, that was always `undefined` (silently producing an invalid Firestore path), which is what
  // actually surfaced as "Failed to leave group."
  const members = membersValue?.docs.map(d => ({ id: d.id, ...(d.data() as any) })) || [];
  // Self first, then everyone else in their existing order — for the member-filter avatar row.
  const spendFilterMembers = useMemo(() => {
    const self = members.find((m: any) => m.userId === user?.uid);
    const others = members.filter((m: any) => m.userId !== user?.uid);
    return self ? [self, ...others] : members;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [members, user?.uid]);

  const [expensesValue] = useLiveCollection(
    groupId ? `expenses:group:${groupId}` : null,
    () => query(collection(db, 'expenses'), where('groupId', '==', groupId)),
  );

  const expenses = useMemo(() => {
    const exps = expensesValue?.docs.map(d => ({ id: d.id, ...d.data() })) || [] as any[];
    return exps.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
  }, [expensesValue]);

  // Payments between members: not spending, they only move this group's balances (see settleMath.ts).
  const [paymentsValue] = useLiveCollection(
    groupId ? `settlements:group:${groupId}` : null,
    () => query(collection(db, 'settlements'), where('groupId', '==', groupId)),
  );
  const payments = useMemo(() => (paymentsValue?.docs.map(d => d.data()) || []) as any[], [paymentsValue]);

  // The current user's own net balance within THIS group only — same per-split summation
  // Settlements.tsx's own balance calc uses (never netted against any other group's expenses),
  // just narrowed down to one person's running total instead of building the full owers/receivers
  // settlement list. Positive = owed to them, negative = they owe. Runs over every expense this
  // group has ever had (not scoped to a month), matching what a real outstanding balance is.
  const myGroupBalance = useMemo(() => {
    if (!user) return 0;
    // Shared with Settlements.tsx and the GroupExpenses retroactive-edit warning — one netting
    // implementation (including multi-payer expenses), not a second copy that could silently
    // drift out of sync with theirs. See settleMath.ts's own header comment.
    return netBalances(expenses, payments)[user.uid] || 0;
  }, [expenses, payments, user]);

  // The per-person breakdown behind myGroupBalance above — same minimal-transaction settle-up
  // plan Settlements.tsx computes (via the shared simplifyDebts, extracted from there so this
  // doesn't risk a second, subtly-different algorithm), scoped to just this group's expenses and
  // filtered to the entries that actually involve the current user. Reported directly: the single
  // net total ("You owe ₹500") didn't say TO WHOM, which matters as soon as a group has 3+ members.
  // Only meaningful at the fully-expanded tile state (alongside Latest Spend below) — the
  // one-line summary at tileState 2 stays a single line on purpose.
  const myGroupSettlements = useMemo(() => {
    if (!user) return [];
    const allSettlements = simplifyDebts(netBalances(expenses, payments));
    return allSettlements.filter((s) => s.owerId === user.uid || s.receiverId === user.uid);
  }, [expenses, payments, user]);
  // Which month this card's stats are scoped to — defaults to (and, on every fresh mount, always
  // starts back at) the real current month; see the month-picker button group's own comment for
  // why this is deliberately local, unpersisted state rather than something remembered across
  // visits.
  const todayMonthKey = currentLocalMonthKey();
  const [selectedMonthKey, setSelectedMonthKey] = useState(todayMonthKey);
  // the extra numbers (averages, bars, last month) sit behind "See details", so the tile opens with just the three that matter
  const [showDetails, setShowDetails] = useState(false);
  const monthKey = selectedMonthKey;
  const isCurrentMonth = monthKey === todayMonthKey;
  const stepMonth = (delta: number) => {
    setSelectedMonthKey((prev) => {
      const [y, m] = prev.split('-').map(Number);
      const d = new Date(y, m - 1 + delta, 1);
      const next = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      return next > todayMonthKey ? todayMonthKey : next; // never navigate into the future
    });
  };
  // "Aug'26" style badge shown right next to the section label, so the month-scoping is explicit
  // rather than something a user has to infer.
  const monthLabel = useMemo(() => {
    const [y, m] = monthKey.split('-').map(Number);
    return `${new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'short' })}'${String(y).slice(-2)}`;
  }, [monthKey]);
  // Scoped to the current calendar month — this section used to show up to the last 20 entries
  // regardless of date, which could reach weeks or months back once a group had enough history.
  // "Latest Spend" is renamed below to make that month-scoping explicit rather than implicit.
  // An Event's list covers the whole event, not one month: it opens on one month and loads the next
  // earlier month each time the person scrolls to the bottom (eventMonthsLoaded). The sentinel at the
  // bottom of the list also keeps loading while the list is too short to scroll, so a quiet current
  // month never hides the earlier ones.
  const isEventList = group?.groupType === 'event';
  const [eventMonthsLoaded, setEventMonthsLoaded] = useState(1);
  const oldestExpenseMonthKey = useMemo(() => {
    let oldest = '';
    for (const e of expenses as any[]) {
      if (typeof e.date !== 'string' || e.date.length < 7) continue;
      const k = e.date.slice(0, 7);
      if (!oldest || k < oldest) oldest = k;
    }
    return oldest;
  }, [expenses]);
  const eventOldestLoadedKey = useMemo(() => {
    const [y, m] = monthKey.split('-').map(Number);
    const d = new Date(y, m - eventMonthsLoaded, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }, [monthKey, eventMonthsLoaded]);
  const eventHasMoreMonths = isEventList && !!oldestExpenseMonthKey && oldestExpenseMonthKey < eventOldestLoadedKey;
  const spendListRef = useRef<HTMLDivElement | null>(null);
  const spendSentinelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const root = spendListRef.current;
    const target = spendSentinelRef.current;
    if (!eventHasMoreMonths || !root || !target || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((en) => en.isIntersecting)) setEventMonthsLoaded((n) => n + 1);
    }, { root, rootMargin: '0px 0px 60px 0px' });
    io.observe(target);
    return () => io.disconnect();
  }, [eventHasMoreMonths, eventMonthsLoaded]);
  const latestSpendExpenses = useMemo(() => {
    let filtered = expenses.filter((e: any) => typeof e.date === 'string' && (isEventList
      ? e.date.slice(0, 7) >= eventOldestLoadedKey && e.date.slice(0, 7) <= monthKey
      : e.date.startsWith(monthKey)));
    if (spendMemberFilter) filtered = filtered.filter((e: any) => e.paidBy === spendMemberFilter);
    if (spendClassificationFilter) {
      filtered = filtered.filter((e: any) => e.type !== 'income' && getCategoryClassification(group, e.category) === spendClassificationFilter);
    }
    // Newest first by the entry's own date (the base list is by when it was added), so month headings stay in order.
    if (isEventList) filtered = [...filtered].sort((a: any, b: any) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    return filtered;
  }, [expenses, monthKey, spendMemberFilter, spendClassificationFilter, group, isEventList, eventOldestLoadedKey]);
  const previousMonthKey = useMemo(() => {
    const [y, m] = monthKey.split('-').map(Number);
    const d = new Date(y, m - 2, 1); // m is 1-indexed; m-2 goes back one month from month index m-1
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }, [monthKey]);
  const [budgetValue] = useLiveDocument(`groupBudgets/${groupId}_${monthKey}`);
  const budget = budgetValue?.data();
  // Income entries offset spend (informational only otherwise — never split/settled, see
  // AddExpense.tsx), so both of these net them out rather than summing every entry's amount.
  const monthSpend = useMemo(() => {
    return expenses
      .filter((e: any) => typeof e.date === 'string' && e.date.startsWith(monthKey))
      .reduce((sum: number, e: any) => sum + (e.type === 'income' ? -(e.amount || 0) : (e.amount || 0)), 0);
  }, [expenses, monthKey]);
  const previousMonthSpend = useMemo(() => {
    return expenses
      .filter((e: any) => typeof e.date === 'string' && e.date.startsWith(previousMonthKey))
      .reduce((sum: number, e: any) => sum + (e.type === 'income' ? -(e.amount || 0) : (e.amount || 0)), 0);
  }, [expenses, previousMonthKey]);

  // Broken out separately (rather than just the net above) for income-enabled groups, whose
  // tile shows Income/Expense/Net individually for both the current and previous month.
  const monthIncome = useMemo(() => {
    return expenses
      .filter((e: any) => typeof e.date === 'string' && e.date.startsWith(monthKey) && e.type === 'income')
      .reduce((sum: number, e: any) => sum + (e.amount || 0), 0);
  }, [expenses, monthKey]);
  const monthExpense = useMemo(() => {
    return expenses
      .filter((e: any) => typeof e.date === 'string' && e.date.startsWith(monthKey) && e.type !== 'income')
      .reduce((sum: number, e: any) => sum + (e.amount || 0), 0);
  }, [expenses, monthKey]);
  // Spend by category for the month (everything so far for an event) — feeds the category ring on the Aurora Home tile
  const ringCats = useMemo(() => {
    const isEvent = group?.groupType === 'event';
    const out: Record<string, number> = {};
    for (const e of expenses as any[]) {
      if (typeof e.date !== 'string' || e.type === 'income') continue;
      if (!isEvent && !e.date.startsWith(monthKey)) continue;
      const c = e.category || 'other';
      out[c] = (out[c] || 0) + (e.amount || 0);
    }
    return out;
  }, [expenses, monthKey, group?.groupType]);
  // What share of this month's real spend (expenses only, never income) is classified essential
  // — shown next to the Essential/Optional filter buttons so the split is visible even before
  // tapping either one.
  const monthEssentialSpend = useMemo(() => {
    return expenses
      .filter((e: any) => typeof e.date === 'string' && e.date.startsWith(monthKey) && e.type !== 'income' && getCategoryClassification(group, e.category) === 'essential')
      .reduce((sum: number, e: any) => sum + (e.amount || 0), 0);
  }, [expenses, monthKey, group]);
  const essentialSpendPct = monthExpense > 0 ? Math.round((monthEssentialSpend / monthExpense) * 100) : 0;
  // Net total (income offsets, same convention as monthSpend) of whatever's currently visible
  // below once a member and/or essential/optional filter is applied — shown only then, since it'd
  // just duplicate monthSpend otherwise.
  const filteredSpendTotal = useMemo(
    () => latestSpendExpenses.reduce((sum: number, e: any) => sum + (e.type === 'income' ? -(e.amount || 0) : (e.amount || 0)), 0),
    [latestSpendExpenses],
  );
  const previousMonthIncome = useMemo(() => {
    return expenses
      .filter((e: any) => typeof e.date === 'string' && e.date.startsWith(previousMonthKey) && e.type === 'income')
      .reduce((sum: number, e: any) => sum + (e.amount || 0), 0);
  }, [expenses, previousMonthKey]);
  const previousMonthExpense = useMemo(() => {
    return expenses
      .filter((e: any) => typeof e.date === 'string' && e.date.startsWith(previousMonthKey) && e.type !== 'income')
      .reduce((sum: number, e: any) => sum + (e.amount || 0), 0);
  }, [expenses, previousMonthKey]);

  // Month | All time: the same tiles, either for the selected month or for everything since the group began. The choice is remembered per group.
  const viewKey = `fl_group_alltime_${groupId}`;
  const [viewAll, setViewAllState] = useState<boolean>(() => {
    try { return localStorage.getItem(viewKey) === '1'; } catch { return false; }
  });
  const setViewAll = (on: boolean) => {
    setViewAllState(on);
    try { localStorage.setItem(viewKey, on ? '1' : '0'); } catch { /* the choice just is not remembered */ }
  };
  // Lifetime figures from the group's own entries. Older "settlement" expenses (paying someone back, saved before payments had their own place) are left
  // out: they are not spending. Real payments are no longer expenses at all, so they never appear here.
  const allTime = useMemo(() => {
    const isOldSettlement = (e: any) => e.isSettlement === true || /^settlement( to .*)?$/i.test(String(e.description || '').trim());
    const byMonth: Record<string, number> = {};
    let income = 0;
    let expense = 0;
    let earliest = typeof group?.createdAt === 'string' ? group.createdAt.slice(0, 7) : '';
    for (const e of expenses as any[]) {
      if (isOldSettlement(e) || typeof e.date !== 'string') continue;
      const mk = e.date.slice(0, 7);
      if (!earliest || mk < earliest) earliest = mk;
      if (e.type === 'income') income += e.amount || 0;
      else {
        expense += e.amount || 0;
        byMonth[mk] = (byMonth[mk] || 0) + (e.amount || 0);
      }
    }
    const first = earliest || todayMonthKey;
    const [fy, fm] = first.split('-').map(Number);
    const [ty, tm] = todayMonthKey.split('-').map(Number);
    const months = Math.max(1, (ty - fy) * 12 + (tm - fm) + 1);
    // the last 12 months, oldest first, for the small bar chart
    const bars: { key: string; value: number }[] = [];
    for (let i = Math.min(months, 12) - 1; i >= 0; i--) {
      const d = new Date(ty, tm - 1 - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      bars.push({ key, value: byMonth[key] || 0 });
    }
    const best = Object.entries(byMonth).sort((a, b) => b[1] - a[1])[0];
    const sinceDate = new Date(fy, fm - 1, 1);
    return {
      income,
      expense,
      months,
      avgExpense: expense / months,
      avgIncome: income / months,
      bars,
      barMax: Math.max(1, ...bars.map((b) => b.value)),
      bestMonthKey: best?.[0] || '',
      bestMonthValue: best?.[1] || 0,
      sinceLabel: sinceDate.toLocaleDateString(undefined, { month: 'short', year: 'numeric' }),
    };
  }, [expenses, group?.createdAt, todayMonthKey]);

  // If loading is done and group doesn't exist, it means it was deleted
  if (!groupLoading && groupValue && !groupValue.exists()) {
    return null;
  }

  const isEventGroup = group?.groupType === 'event';
  const kindStyle = KIND_STYLE[kindOf(group)];
  // An event is one occasion: its card always shows everything so far, never a single month
  const showAll = viewAll || isEventGroup;
  // A Payments group has no expenses or budget, so it gets its own card
  if (group?.groupType === 'payments') {
    return <PaymentsGroupCard groupId={groupId} group={group} members={members} index={index} tileState={tileState} onToggleCollapse={onToggleCollapse} />;
  }
  const currencySymbol = CURRENCY_SYMBOLS[group?.currency] || group?.currency || '$';
  // Budget tracks spending only — income entries (see monthIncome/monthSpend above) never offset
  // it, so a group budget can't look "under" just because someone logged income that month.
  // An event has one budget for the whole event (set when it was created) measured against everything spent so far;
  // a regular group has a monthly budget measured against the month on show.
  const eventBudgetAmount = isEventGroup && Number(group?.eventBudget) > 0 ? Number(group.eventBudget) : 0;
  const budgetView = isEventGroup ? (eventBudgetAmount ? { amount: eventBudgetAmount } : undefined) : budget;
  const budgetSpent = isEventGroup ? allTime.expense : monthExpense;
  const budgetStatus = budgetView ? getBudgetStatus(budgetSpent, budgetView.amount) : null;
  // the Aurora budget ring shows the first group's month
  reportRingGroup({
    id: groupId,
    name: group?.name || '',
    order: index,
    currency: group?.currency || '',
    isEvent: isEventGroup,
    monthKey,
    spent: budgetSpent,
    budget: budgetView ? budgetView.amount : 0,
    income: isEventGroup ? allTime.income : monthIncome,
    incomeEnabled: !!group?.incomeEnabled,
    cats: ringCats,
    catBudget: (() => {
      const out: Record<string, number> = {};
      const alloc = (!isEventGroup && budget?.categoryAllocations) as Record<string, number> | false | undefined;
      if (alloc && budget?.amount > 0) for (const [id, p] of Object.entries(alloc)) if (Number(p) > 0) out[id] = Math.round((budget.amount * Number(p)) / 100);
      return out;
    })(),
  });

  const stopAnd = (fn: () => void) => (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    fn();
  };

  // Month picker — every stat below this row (Latest Spend, budget bar, Income/Expense/Net) is
  // scoped to whichever month is selected here, not always "the real current month". Local to
  // this card, never persisted — a fresh page load (or just navigating away and back) always
  // starts back on the actual current month, exactly like every stat here worked before this
  // existed. Capped from stepping past the real current month — there's nothing to show for a
  // month that hasn't happened yet. Shared between the with-budget and no-budget layouts below
  // (the 30% slot next to the budget card, or its own row when there's no budget to sit beside).
  const monthPickerEl = (
    <div className="flex items-center justify-center gap-0.5 bg-surface-container/50 rounded-full pl-1 pr-1.5 py-1 w-full">
      <button onClick={stopAnd(() => stepMonth(-1))} title={t('dashboard.previousMonth')} className="p-1 hover:bg-white rounded-full transition-colors text-text-muted shrink-0">
        <span className="material-symbols-outlined text-[16px] block">chevron_left</span>
      </button>
      <button
        onClick={stopAnd(() => setSelectedMonthKey(todayMonthKey))}
        disabled={isCurrentMonth}
        title={isCurrentMonth ? undefined : t('dashboard.backToCurrentMonth')}
        className={clsx('text-[11px] font-bold px-0.5 shrink-0 whitespace-nowrap', isCurrentMonth ? 'text-on-surface' : 'text-primary underline decoration-dotted')}
      >
        {monthLabel}
      </button>
      <button
        onClick={stopAnd(() => stepMonth(1))}
        disabled={isCurrentMonth}
        title={t('dashboard.nextMonth')}
        className="p-1 hover:bg-white rounded-full transition-colors text-text-muted shrink-0 disabled:opacity-30 disabled:pointer-events-none"
      >
        <span className="material-symbols-outlined text-[16px] block">chevron_right</span>
      </button>
    </div>
  );

  return (
    <>
    {showVoice && <VoiceQuickAdd groupId={groupId} onDone={() => setShowVoice(false)} />}
    <motion.div
      data-tour={isFirst ? 'dashboard-group-card' : undefined}
      initial={{ opacity: 0, scale: 0.95 }}
      animate={{ opacity: 1, scale: 1 }}
      // Archiving removes this card from `activeMemberships` — it now just disappears on the next
      // render along with the rest of the list re-flowing, no "squeeze" exit tied to the transition
      // (see the note on ArchivedGroupRow for why: it read as the group repeatedly "going to
      // archive" on ordinary page loads, which is exactly what this was meant to avoid).
      transition={{ delay: index * 0.05, duration: 0.3 }}
      className="bg-white rounded-2xl border border-border-subtle p-6 shadow-sm hover:shadow-md transition-all group relative overflow-hidden"
    >
      <div className="relative z-10 space-y-2">
        {/* Header — icon, name, member count, feed/expand controls. Identical markup and sizing
            regardless of `tileState`, so nothing here ever shifts position on toggle — everything
            else in this card (action icons, budget, footer, "Latest Spend") appears/grows in step
            with tileState instead (see tileStateFor's header comment for what each state shows). */}
        {/* Tapping anywhere in this header bar now also cycles the tile, same as the arrow button
            below — the icon, "more" menu, and arrow buttons all call stopAnd(...) already (see its
            own definition above), so their own taps stop propagation here and never double-fire
            this handler on top of their own action. */}
        <div
          onClick={onToggleCollapse}
          style={{ background: kindStyle.headerWash }}
          className="flex items-center justify-between gap-2 -mx-6 -mt-6 mb-1 px-6 pt-4 pb-3 rounded-t-2xl bg-gradient-to-r from-[#4ADE80]/15 to-[#3B82F6]/15 border-b border-border-subtle cursor-pointer"
        >
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={stopAnd(() => setShowExpandedIcon(true))}
              title={t('dashboard.expandGroupIcon')}
              className="w-12 h-12 rounded-xl bg-primary/10 flex items-center justify-center shrink-0 border border-primary/20 overflow-hidden shadow-inner active:scale-95 transition-transform"
            >
              {group?.photoURL ? (
                <img src={group.photoURL} alt="" className="w-full h-full object-cover" referrerPolicy="no-referrer" />
              ) : (
                <span className="text-3xl">{groupIconEmoji(group?.icon)}</span>
              )}
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <h3 className="font-bold text-on-surface line-clamp-1">{group?.name || 'Loading...'}</h3>
                {group?.splitEnabled && (
                  <span className="material-symbols-outlined text-[14px] text-primary shrink-0" title="Split Enabled">call_split</span>
                )}
              </div>
              <p className="text-sm text-text-muted flex items-center gap-2">
                <span>{t('dashboard.membersCount', { count: members.length })}</span>
                <span className="text-[10px] font-black uppercase tracking-wider rounded-full px-2 py-0.5" style={{ background: kindStyle.tint, color: kindStyle.dark }}>{kindStyle.label}</span>
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button onClick={stopAnd(() => setShowQuickActions(true))} title="Group actions" data-tour={`dashboard-group-actions-${groupId}`} className="p-2 text-text-muted hover:text-primary hover:bg-primary/10 rounded-full transition-colors">
              <span className="material-symbols-outlined text-[20px] block">more_vert</span>
            </button>
            <button onClick={stopAnd(onToggleCollapse)} title={tileState === 1 ? t('dashboard.revealTooltip') : tileState === 2 ? t('dashboard.expandTooltip') : t('dashboard.collapseTooltip')} data-tour={`dashboard-tile-expand-${groupId}`} className="p-2 text-text-muted hover:text-primary hover:bg-primary/10 rounded-full transition-colors">
              <span className="material-symbols-outlined text-[20px] block">
                {tileState === 1 ? 'keyboard_double_arrow_down' : tileState === 2 ? 'expand_more' : 'expand_less'}
              </span>
            </button>
          </div>
        </div>

        {/* Action row, budget card, and the footer below all only appear once the tile is at
            least "revealed" (tileState >= 2) — the new default is header-only (tileState 1). See
            tileStateFor's header comment for the full state breakdown. */}
        {tileState >= 2 && (
        <>
        {/* Action row — labeled icon "bubbles" (colored background per action, short caption
            below), spanning the card's full width now that the month picker moved next to the
            budget card below — 5 evenly-spaced, slightly larger icons instead of packing tighter
            to make room for a 6th thing on this row. Same 5 actions, same handlers/tooltips as
            before — purely a visual redesign, not a functional change. */}
        <div className="space-y-2" data-tour={`dashboard-action-row-${groupId}`}>
          {/* The main job first: adding an expense is the one big button, with talking it as its sidekick. */}
          <div className="flex items-stretch gap-2.5">
            <button
              onClick={stopAnd(() => navigate(`/add-expense?groupId=${groupId}`))}
              title={t('dashboard.addExpenseTooltip')}
              data-tour={`dashboard-action-add-${groupId}`}
              className="flex-[1.7] h-12 rounded-2xl bg-primary text-white text-[15px] font-extrabold flex items-center justify-center gap-2 shadow-sm active:scale-[0.98] transition-transform"
            >
              <span className="material-symbols-outlined text-[22px]">add</span>
              Add expense
            </button>
            {speechAvailableHere() && (
              <button
                onClick={stopAnd(() => setShowVoice(true))}
                title="Talk to add an expense to this group"
                data-tour={`dashboard-action-talk-${groupId}`}
                className="flex-1 h-12 rounded-2xl text-[14px] font-extrabold flex items-center justify-center gap-1.5 active:scale-[0.98] transition-transform"
                style={{ background: kindStyle.tint, color: kindStyle.dark }}
              >
                <span className="material-symbols-outlined text-[20px]">mic</span>
                Speak
              </button>
            )}
          </div>
          {/* Everything else is a plain, labelled link. "Poke" is now "Remind", which says what it does. */}
          <div className="flex items-center justify-between gap-1 px-1 text-[12px] font-bold text-text-muted whitespace-nowrap">
            <button onClick={stopAnd(() => { setShowChat(true); markChatSeen(); })} data-tour={`dashboard-action-chat-${groupId}`} className="relative inline-flex items-center gap-1 py-1.5 hover:text-primary transition-colors">
              <span className="material-symbols-outlined text-[18px]">chat_bubble</span>Chat
              {chatUnseen && <span className="absolute top-1.5 -right-0.5 w-2 h-2 rounded-full bg-error" aria-label="New messages" />}
            </button>
            <button onClick={stopAnd(() => navigate(`/groups/${groupId}`))} title={t('dashboard.groupAnalysisTooltip')} data-tour={`dashboard-action-trends-${groupId}`} className="inline-flex items-center gap-1 py-1.5 hover:text-primary transition-colors">
              <span className="material-symbols-outlined text-[18px]">bar_chart</span>Trends
            </button>
            <button onClick={stopAnd(() => navigate(`/groups/${groupId}/expenses?from=dashboard`))} title={t('dashboard.expenseReportTooltip')} data-tour={`dashboard-action-report-${groupId}`} className="inline-flex items-center gap-1 py-1.5 hover:text-primary transition-colors">
              <span className="material-symbols-outlined text-[18px]">receipt_long</span>Report
            </button>
            <button onClick={handlePokeAll} disabled={poking} title={t('dashboard.pokeTooltip')} data-tour={`dashboard-action-poke-${groupId}`} className="inline-flex items-center gap-1 py-1.5 hover:text-primary transition-colors disabled:opacity-60">
              <span className="material-symbols-outlined text-[18px]">{poked ? 'check_circle' : 'notifications_active'}</span>{poked ? 'Reminded' : 'Remind'}
            </button>
          </div>
        </div>

        {/* Budget card — label+amount and the percent now share one row (was a label above a bar
            with the percent floating over whatever point the fill happened to reach) — simpler,
            and matches a reference layout: BUDGET amount top-left, percent top-right, spent/
            remaining below the bar. Same budgetStatus math/thresholds as before throughout. Sits
            at 70% width with the month picker taking the remaining 30% alongside it; with no
            budget set, the month picker just gets its own row instead of an empty 70% slot next
            to it. */}
        {viewAll && !isEventGroup ? null : budgetStatus ? (
          <div className="flex items-stretch gap-2" data-tour={`dashboard-budget-${groupId}`}>
            <div className="w-[70%] bg-surface-container/40 rounded-2xl p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-bold text-text-muted uppercase tracking-wider truncate">
                  {isEventGroup ? 'Event budget' : t('common.budget')} {currencySymbol}{formatAmountCompact(budgetView!.amount, group?.currency, profile?.numberSystem)}
                </span>
                <span className={clsx('text-xs font-black shrink-0', budgetStatus.textClass)}>
                  {Math.round(budgetStatus.percent)}%
                </span>
              </div>
              <div className="h-1.5 bg-surface rounded-full overflow-hidden">
                <div className={clsx('h-full rounded-full transition-all', budgetStatus.barClass)} style={{ width: `${Math.min(100, budgetStatus.percent)}%` }} />
              </div>
              <div className="flex items-center justify-between gap-2 text-[9px] text-text-muted font-bold">
                <span className="truncate">{t('common.spent')} {currencySymbol}{formatAmountCompact(budgetSpent, group?.currency, profile?.numberSystem)}</span>
                <span className={clsx(budgetStatus.percent > 100 ? 'text-error' : '', 'truncate text-right')}>
                  {budgetStatus.percent > 100 ? t('common.overBy') : t('common.remaining')} {currencySymbol}{formatAmountCompact(Math.abs(budgetView!.amount - budgetSpent), group?.currency, profile?.numberSystem)}
                </span>
              </div>
            </div>
            <div className="w-[30%] flex items-center">{showAll ? null : monthPickerEl}</div>
          </div>
        ) : (
          <div className="flex justify-end">
            <div className="w-[30%]">{showAll ? null : monthPickerEl}</div>
          </div>
        )}

        {/* This user's own outstanding balance within THIS group only — same red/error (owe) /
            green/success (owed) convention Settlements.tsx's own "You owe"/"You are owed" cards
            use. Deliberately NOT gated on group?.splitEnabled — myGroupBalance is computed from
            this group's full expense history regardless of that flag, so a nonzero balance here
            can only come from real split expenses, current OR past (splitting was later turned
            off but an old debt was never settled). Same "ever had a real split expense, not just
            currently split-enabled" reasoning Settlements.tsx's own splitEnabledGroups already
            documents. Hidden only when actually settled (same >0.01 float-safety threshold used
            everywhere else in this app's balance math), not when splitting happens to be off. */}
        {Math.abs(myGroupBalance) > 0.01 && (
          <div className="flex items-center justify-between px-1">
            <span className="text-[10px] font-bold text-text-muted uppercase tracking-wider">
              {myGroupBalance > 0 ? t('settlements.youAreOwed') : t('settlements.youOwe')}
            </span>
            <span className={clsx('text-sm font-black', myGroupBalance > 0 ? 'text-success' : 'text-error')}>
              {currencySymbol}{formatAmountCompact(Math.abs(myGroupBalance), group?.currency, profile?.numberSystem)}
            </span>
          </div>
        )}

        {/* Per-person breakdown behind the net total above — who specifically, not just how much
            overall. Only at the fully-expanded tile state; the single-line summary above already
            covers the quick-glance case. */}
        {tileState === 3 && myGroupSettlements.length > 0 && (() => {
          // `members` alone is only REAL members (the `members` collection query) — a debt can
          // just as easily involve a placeholder trip participant (name-only, added straight from
          // Add Expense, stored on the group doc's own `participants` map instead, see
          // groupParticipants.ts). Without buildRoster() merging both in, a placeholder's name
          // never resolves and this always fell back to "Someone" — reported directly. Same
          // pattern the quickViewExpense payer lookup below already uses.
          const roster = buildRoster(members as any[], group);
          return (
          <div className="space-y-1 px-1">
            {myGroupSettlements.map((s) => {
              const iOwe = s.owerId === user?.uid;
              const otherId = iOwe ? s.receiverId : s.owerId;
              const other = roster.find((m: any) => m.userId === otherId);
              const otherName = other?.displayName || t('common.someone');
              return (
                <div key={`${s.owerId}-${s.receiverId}`} className="flex items-center justify-between gap-2 text-[10px]">
                  <span className="text-text-muted truncate">
                    {iOwe ? t('settlements.youOweTo', { name: otherName }) : t('settlements.owesYouFrom', { name: otherName })}
                  </span>
                  <span className={clsx('font-bold shrink-0', iOwe ? 'text-error' : 'text-success')}>
                    {currencySymbol}{formatAmountCompact(s.amount, group?.currency, profile?.numberSystem)}
                  </span>
                </div>
              );
            })}
          </div>
          );
        })()}
        </>
        )}

        {/* Latest Spend — the ONLY part of this card that actually grows/shrinks. Height-animated
            (not a plain conditional render) so toggling reads as a smooth expansion rather than a
            layout jump; `initial={false}` skips animating on first mount/re-render so a page
            refresh lands directly in the right state instead of visibly "opening". */}
        <motion.div
          initial={false}
          animate={{ height: tileState === 3 ? 'auto' : 0, opacity: tileState === 3 ? 1 : 0 }}
          transition={{ duration: 0.25, ease: 'easeInOut' }}
          className="overflow-hidden"
        >
          <div className="pt-2">
            {/* Member filter — self first, then everyone else — tap to show only that person's
                entries below, tap again to clear. Full-width, left-aligned and horizontally
                scrollable: the old layout squeezed this into 30% of the row next to a "This
                Month's Spend" label and right-aligned it, which clipped every member past the
                first few with no way to scroll to them (flex `justify-end` + overflow can't
                scroll back to the start). The month is already shown by the picker above. */}
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar mb-3 -mx-1 px-1">
              {spendFilterMembers.map((m: any) => (
                <button
                  key={m.userId}
                  onClick={stopAnd(() => setSpendMemberFilter((prev) => (prev === m.userId ? null : m.userId)))}
                  title={m.userId === user?.uid ? 'Me' : m.displayName}
                  className={clsx(
                    'w-7 h-7 rounded-full overflow-hidden shrink-0 border-2 transition-all',
                    spendMemberFilter === m.userId ? 'border-primary' : 'border-transparent opacity-70',
                  )}
                >
                  {m.photoURL ? (
                    <img src={m.photoURL} alt="" className="w-full h-full object-cover" referrerPolicy="no-referrer" />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center bg-primary/10 text-primary text-[10px] font-bold">
                      {m.displayName?.slice(0, 1) || '?'}
                    </div>
                  )}
                </button>
              ))}
            </div>
            {/* Essential/Optional — same tap-to-toggle-off pattern as the member avatars above,
                combines with it (AND) rather than replacing it. The essential-spend % sits next
                to the buttons always (a running stat, not filter-dependent); the filtered total
                only appears once a member and/or essential/optional filter narrows what's below. */}
            <div className="flex items-center justify-between gap-2 mb-3">
              <div className="flex items-center gap-1.5 shrink-0">
                {(['essential', 'optional'] as const).map((opt) => (
                  <button
                    key={opt}
                    onClick={stopAnd(() => setSpendClassificationFilter((prev) => (prev === opt ? null : opt)))}
                    className={clsx(
                      'px-2.5 py-1 rounded-lg text-[10px] font-bold border transition-all',
                      spendClassificationFilter === opt
                        ? 'bg-primary text-white border-primary'
                        : 'bg-surface-container/30 text-text-muted border-border-subtle hover:bg-surface-container',
                    )}
                  >
                    {opt === 'essential' ? t('common.essential') : t('common.optional')}
                  </button>
                ))}
              </div>
              <div className="text-right min-w-0">
                <p className="text-[10px] font-bold text-text-muted truncate">{t('dashboard.essentialPct', { pct: essentialSpendPct })}</p>
                {(spendMemberFilter || spendClassificationFilter) && (
                  <p className="text-[10px] font-black text-primary truncate">
                    {t('dashboard.filteredTotal', { amount: `${currencySymbol}${formatAmountCompact(filteredSpendTotal, group?.currency, profile?.numberSystem)}` })}
                  </p>
                )}
              </div>
            </div>
            {/* Scrolls internally (rather than letting the tile itself grow further) once there
                are enough entries to need it — every expense for the month, not capped, without
                pushing every other group tile below it down the page. */}
            <div ref={spendListRef} className="space-y-2 max-h-[300px] overflow-y-auto pr-1">
              {latestSpendExpenses.length > 0 ? (
                latestSpendExpenses.map((expense: any, idx: number) => {
                  // Events list several months, so a small month heading marks where each one starts.
                  const rowMonth = typeof expense.date === 'string' ? expense.date.slice(0, 7) : '';
                  const prevMonth = idx > 0 && typeof latestSpendExpenses[idx - 1].date === 'string' ? latestSpendExpenses[idx - 1].date.slice(0, 7) : '';
                  const showMonthHeading = isEventList && rowMonth.length === 7 && rowMonth !== prevMonth;
                  const payer = members.find((m: any) => m.userId === expense.paidBy);
                  const isIncomeRow = expense.type === 'income';
                  const icon = (isIncomeRow ? INCOME_CATEGORIES : CATEGORIES).find(c => c.id === expense.category)?.icon || '🧾';
                  // Shared across the group — shows whenever ANY member has favorited this
                  // expense, not just the person currently looking at it (favoriting is a
                  // group-wide bookmark here, not a personal-only one; see AddExpense.tsx's
                  // favorites picker).
                  const isGroupFavorite = (expense.favoritedBy || []).length > 0;
                  const isHighlighted = showHighlight && highlightedIds.has(expense.id);

                  return (
                    <React.Fragment key={idx}>
                    {showMonthHeading && (
                      <p className="text-[10px] font-black uppercase tracking-wider text-text-muted pt-1 px-1">
                        {new Date(Number(rowMonth.slice(0, 4)), Number(rowMonth.slice(5, 7)) - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}
                      </p>
                    )}
                    <SwipeRow
                      id={expense.id || String(idx)}
                      onTap={() => { setQuickViewIntent(undefined); setQuickViewExpense(expense); }}
                      onEdit={() => { setQuickViewIntent('edit'); setQuickViewExpense(expense); }}
                      onMove={() => { setQuickViewIntent('move'); setQuickViewExpense(expense); }}
                      onDelete={() => { setQuickViewIntent('delete'); setQuickViewExpense(expense); }}
                      className={clsx(
                        'flex items-center justify-between p-2 rounded-xl cursor-pointer',
                        isHighlighted ? 'bg-[#e4f5ec] ring-1 ring-success/50' : 'bg-[#f3f5f7]',
                      )}
                    >
                      <div className="flex items-center gap-2 truncate">
                        <div className="w-6 h-6 rounded-full overflow-hidden bg-surface-container-high shrink-0 border border-border-subtle">
                          {payer?.photoURL ? (
                            <img src={payer.photoURL} alt="" className="w-full h-full object-cover" referrerPolicy="no-referrer" />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center bg-primary/10 text-primary text-[10px] font-bold">
                              {payer?.displayName?.slice(0, 1) || '?'}
                            </div>
                          )}
                        </div>
                        {typeof expense.date === 'string' && expense.date.length >= 10 && (
                          <span className="shrink-0 text-[9px] font-bold text-text-muted bg-surface-container-high rounded px-1 py-0.5 leading-none" title={expense.date}>
                            {Number(expense.date.slice(8, 10))}
                          </span>
                        )}
                        <CategoryBadge id={expense.category} icon={icon} size={26} />
                        {isGroupFavorite && (
                          <span className="material-symbols-outlined text-[13px] text-warning shrink-0" style={{ fontVariationSettings: "'FILL' 1" }} title="Favorite">star</span>
                        )}
                        {expense.images?.length > 0 && (
                          <span className="material-symbols-outlined text-[13px] text-text-muted/70 shrink-0" title="Has a photo">photo_camera</span>
                        )}
                        <span className="text-sm truncate">{expense.description}</span>
                      </div>
                      <span className={clsx("text-sm font-bold flex-none ml-2", isIncomeRow ? "text-[#0F7A38]" : "text-primary")}>
                        {isIncomeRow && '+'}{currencySymbol}{formatAmountCompact(expense.amount, group?.currency, profile?.numberSystem)}
                      </span>
                    </SwipeRow>
                    </React.Fragment>
                  );
                })
              ) : (
                <p className="text-sm text-text-muted italic">{t('dashboard.noExpensesYet')}</p>
              )}
              {eventHasMoreMonths && (
                <div ref={spendSentinelRef} className="py-2 text-center text-[10px] font-bold text-text-muted">Loading earlier month…</div>
              )}
            </div>
          </div>
        </motion.div>

        {/* Footer — Income/Expense/Net (or the non-income "This Month" card) uses the card's full
            width. pt-2 (not pt-4) — when Latest Spend is collapsed, its own space-y-2 sibling
            margins already add gap around its now-invisible 0-height div, so a full pt-4 here on
            top of that stacked into a visibly oversized gap between the budget card and this row.
            Only shown at tileState >= 2, same as the action row/budget card above. */}
        {tileState >= 2 && (
        <div className="pt-3 border-t border-gray-50 space-y-3">
          <div className={clsx('flex bg-surface-container/60 rounded-xl p-0.5', isEventGroup && 'hidden')} onClick={(e) => e.stopPropagation()}>
            {([['month', 'Month'], ['all', 'All time']] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={stopAnd(() => setViewAll(id === 'all'))}
                className={clsx('flex-1 py-1.5 rounded-[10px] text-xs font-black transition-all', (id === 'all') === viewAll ? 'bg-white text-primary shadow-sm' : 'text-text-muted')}
              >
                {label}
              </button>
            ))}
          </div>
          {(() => {
            const money = (n: number) => `${currencySymbol}${formatAmountCompact(n, group?.currency, profile?.numberSystem)}`;
            const inc = showAll ? allTime.income : monthIncome;
            const exp = showAll ? allTime.expense : (group?.incomeEnabled ? monthExpense : monthSpend);
            const leftIsPositive = inc >= exp;
            const tile = (label: string, value: string, cls: string, valueCls: string) => (
              <div className={clsx('rounded-2xl py-3 px-1.5 text-center min-w-0', cls)}>
                <p className="text-[11px] text-text-muted uppercase font-bold tracking-wider">{label}</p>
                <p className={clsx('text-[19px] leading-tight font-extrabold truncate mt-0.5', valueCls)}>{value}</p>
              </div>
            );
            return (
              <>
                {group?.incomeEnabled ? (
                  <div className="grid grid-cols-3 gap-2">
                    {tile('In', money(inc), 'bg-[#0F7A38]/10', 'text-[#0F7A38]')}
                    {tile('Spent', money(exp), 'bg-surface-container/60', 'text-primary')}
                    {tile(leftIsPositive ? 'Left' : 'Over', money(Math.abs(inc - exp)), leftIsPositive ? 'bg-success/10' : 'bg-error/10', leftIsPositive ? 'text-success' : 'text-error')}
                  </div>
                ) : (
                  <div className="grid grid-cols-1">
                    {tile('Spent', `${currencySymbol}${exp.toLocaleString(undefined, { minimumFractionDigits: 2 })}`, 'bg-primary/5', 'text-primary')}
                  </div>
                )}
                <p className="text-xs text-text-muted text-center">
                  {isEventGroup ? 'Whole event so far' : showAll ? `Since ${allTime.sinceLabel} · ${allTime.months} month${allTime.months === 1 ? '' : 's'}` : monthLabel}
                  {' · '}
                  <button type="button" onClick={stopAnd(() => setShowDetails((v) => !v))} className="font-extrabold text-primary" aria-expanded={showDetails}>
                    {showDetails ? 'Hide details' : 'See details'} ›
                  </button>
                </p>

                {showDetails && (showAll ? (
                  <div className="space-y-2">
                    <div className="grid grid-cols-3 gap-1.5">
                      <div className="border border-border-subtle rounded-xl px-2 py-1.5">
                        <p className="text-[10px] text-text-muted font-bold uppercase tracking-wider leading-tight">Avg / month spend</p>
                        <p className="text-sm font-black text-primary truncate">{money(allTime.avgExpense)}</p>
                      </div>
                      {group?.incomeEnabled ? (
                        <div className="border border-border-subtle rounded-xl px-2 py-1.5">
                          <p className="text-[10px] text-text-muted font-bold uppercase tracking-wider leading-tight">Avg / month income</p>
                          <p className="text-sm font-black text-primary truncate">{money(allTime.avgIncome)}</p>
                        </div>
                      ) : <div />}
                      <div className="border border-border-subtle rounded-xl px-2 py-1.5">
                        <p className="text-[10px] text-text-muted font-bold uppercase tracking-wider leading-tight">Biggest month</p>
                        <p className="text-sm font-black text-primary truncate">
                          {allTime.bestMonthKey ? `${new Date(Number(allTime.bestMonthKey.slice(0, 4)), Number(allTime.bestMonthKey.slice(5, 7)) - 1, 1).toLocaleDateString(undefined, { month: 'short' })} · ${money(allTime.bestMonthValue)}` : '-'}
                        </p>
                      </div>
                    </div>
                    {allTime.bars.length > 1 && (
                      <div>
                        <div className="flex items-end gap-[3px] h-10">
                          {allTime.bars.map((b) => (
                            <button
                              key={b.key}
                              type="button"
                              title={`${b.key}: ${money(b.value)}`}
                              onClick={stopAnd(() => { setSelectedMonthKey(b.key); setViewAll(false); })}
                              className={clsx('flex-1 rounded-t-[3px] min-h-[2px] transition-opacity hover:opacity-80', b.value === allTime.barMax ? 'bg-primary' : 'bg-primary/30')}
                              style={{ height: `${Math.max(4, (b.value / allTime.barMax) * 100)}%` }}
                            />
                          ))}
                        </div>
                        <div className="flex justify-between text-[10px] text-text-muted font-bold mt-0.5">
                          <span>{allTime.bars[0].key.slice(2).replace('-', '/')}</span>
                          <span>Spend per month · tap a bar</span>
                          <span>{allTime.bars[allTime.bars.length - 1].key.slice(2).replace('-', '/')}</span>
                        </div>
                      </div>
                    )}
                    <p className="text-[11px] text-text-muted text-center">Not counting payments between members</p>
                  </div>
                ) : (
                  <div className="space-y-1 text-center">
                    {group?.incomeEnabled ? (
                      !isEventGroup && (
                        <p className="text-[11px] text-text-muted font-bold leading-snug">
                          Last month · {t('common.income')}: {money(previousMonthIncome)} · {t('common.expense')}: {money(previousMonthExpense)} · {previousMonthIncome >= previousMonthExpense ? t('common.netIncomeLabel') : t('common.netExpenseLabel')}: {money(Math.abs(previousMonthIncome - previousMonthExpense))}
                        </p>
                      )
                    ) : (
                      !isEventGroup && (
                        <p className="text-[11px] text-text-muted font-bold">
                          {t('dashboard.lastMonth', { amount: money(previousMonthSpend) })}
                        </p>
                      )
                    )}
                    <p className="text-[11px] text-text-muted">Tap "All time" above for averages and the monthly chart.</p>
                  </div>
                ))}
              </>
            );
          })()}
        </div>
        )}
      </div>
    </motion.div>

    {/* Expanded group icon/photo — a real photo reuses the shared ImageLightbox (same
        tap-to-dismiss viewer as every other "attached photo" in the app); an icon-only group has
        no image src to hand it, so it gets a plain enlarged-emoji overlay instead. */}
    {showExpandedIcon && (
      group?.photoURL ? (
        <ImageLightbox src={group.photoURL} onClose={() => setShowExpandedIcon(false)} />
      ) : (
        <div
          className="fixed inset-0 z-[200] flex items-center justify-center p-4 bg-black/80"
          onClick={() => setShowExpandedIcon(false)}
        >
          <button
            type="button"
            onClick={() => setShowExpandedIcon(false)}
            className="absolute top-4 right-4 w-9 h-9 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-white"
            aria-label="Close"
          >
            <span className="material-symbols-outlined">close</span>
          </button>
          <span className="text-[140px] leading-none">{groupIconEmoji(group?.icon)}</span>
        </div>
      )
    )}

    {quickViewExpense && (() => {
      const roster = buildRoster(members as any[], group);
      const qvPayer = roster.find((m: any) => m.userId === quickViewExpense.paidBy);
      return (
      <ExpenseQuickView
        expense={quickViewExpense}
        groupId={groupId}
        currencySymbol={currencySymbol}
        payerName={qvPayer?.userId === user?.uid ? 'Me' : (qvPayer?.displayName || 'Unknown')}
        payerPhoto={qvPayer?.photoURL}
        members={roster}
        onClose={() => { setQuickViewExpense(null); setQuickViewIntent(undefined); }}
        returnTo="/"
        intent={quickViewIntent}
      />
      );
    })()}

    {showQuickActions && (
      <GroupQuickActionsMenu
        groupId={groupId}
        group={group}
        members={members}
        budget={budget}
        onClose={() => setShowQuickActions(false)}
      />
    )}

    {showChat && user && (
      <ChatPanel
        collectionName="groups"
        gameId={groupId}
        messages={chatMessages}
        loading={chatLoading}
        myUid={user.uid}
        myDisplayName={profile?.displayName || user.displayName || 'Someone'}
        myPhotoURL={profile?.photoURL || user.photoURL || ''}
        otherUids={members.filter((m: any) => m.userId !== user.uid).map((m: any) => m.userId)}
        onClose={() => setShowChat(false)}
        title="Group Chat"
      />
    )}
    </>
  );
}
