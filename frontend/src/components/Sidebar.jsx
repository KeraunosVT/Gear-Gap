import { useState, useRef, useEffect } from 'react';
import { NavLink, Link, useLocation } from 'react-router-dom';
import {
  LayoutDashboard, Swords, Users, Gem, Package, CalendarRange, Layers, Gauge,
  Upload, LayoutGrid, Tag, Gavel, ScrollText, ShieldCheck, LogOut, Settings, ChevronDown,
  BarChart3, ArrowRightLeft, Vote, UserCheck, Map as MapIcon,
} from 'lucide-react';
import Sigil from './Sigil';
import { useGuild } from '../guild';
import { useAuth } from '../auth';
import { getDisplayTimezone, setDisplayTimezone, TIMEZONE_OPTIONS } from '../timeUtils';
import { useT, LANGUAGES } from '../i18n';

export const guildLinks = [
  { to: '/', label: 'Dashboard', end: true, icon: LayoutDashboard },
  // `end` because /war-record/feuds sits beneath it — without it this NavLink
  // prefix-matches the child and two sibling items light at once.
  { to: '/war-record', label: 'War Record', icon: Swords, end: true, children: [
    { to: '/war-record/feuds', label: 'Feuds' },
  ] },
  { to: '/roster', label: 'Roster', icon: Users },
];

export const memberLinks = [
  // `tabs`: one sidebar entry for everything about guild nights, with the
  // pages as a tab bar (EventsNav) across them. `match` keeps the link lit on
  // any of them, since they don't share a path.
  //
  // The Event Calendar lands first: the week ahead including nights nobody
  // has opened yet (the answer to "what's on Thursday", which Signups can't
  // give), with I'm in and a one-night LOA on each, and your own attendance on
  // the nights already run. /attendance redirects here.
  { to: '/attendance/calendar', label: 'Events', tabLabel: 'Event Calendar', icon: CalendarRange, tabs: true,
    match: ['/attendance', '/signups', '/raids', '/loa', '/vods', '/admin/attendance', '/admin/vods'], children: [
      // Member-facing, so no `perm`: officer controls on these pages gate
      // themselves inline on 'attendance'.
      { to: '/signups', label: 'Signups' },
      // Any member can post a raid run, so this is member-facing too.
      { to: '/raids', label: 'Raids' },
      { to: '/loa', label: 'LOA' },
      // Your own VODs for the nights that need them.
      { to: '/vods', label: 'My VODs' },
      // The officer log. Only officers with 'attendance' get this tab.
      { to: '/admin/attendance', label: 'Attendance', perm: 'attendance' },
      // Which nights need VODs, and reviewing them. Same officers.
      { to: '/admin/vods', label: 'VOD Review', perm: 'attendance' },
    ] },
  { to: '/shards', label: 'Shards', icon: Gem },
  { to: '/loot', label: 'Loot', icon: Package },
  { to: '/classes', label: 'Classes', icon: Layers },
  { to: '/gear', label: 'Gear Level', icon: Gauge },
  // Every member sets their own; everyone sees the list.
  { to: '/transfer-cooldown', label: 'Server Transfer', icon: ArrowRightLeft },
  // No `perm`: every member uploads their own. The officer controls on the
  // page (key stats, fixing values) gate themselves inline on 'builds'.
  { to: '/builds', label: 'Builds', icon: BarChart3 },
];

// `perm` is the capability each destination needs — the same one its page gate
// and its API routes check. Links are filtered rather than merely disabled: a
// visible link to a page that only ever shows "restricted" is worse than no
// link. A parent with children keeps its own `perm` for the landing page and
// disappears entirely once every child is filtered out too.
export const adminLinks = [
  { to: '/admin', label: 'Upload Match', end: true, icon: Upload, perm: 'match' },
  { to: '/admin/parties', label: 'Parties', icon: LayoutGrid, perm: 'parties' },
  // Officers' planning board: draw the night's plan on an uploaded map.
  // Deciding where the parties go is the Parties officer's job, so it takes
  // that key rather than a new one that would start granted to nobody.
  { to: '/admin/war-map', label: 'War Map', icon: MapIcon, perm: 'parties' },
  // Who holds the member role now, who has left, and who held it on a night.
  { to: '/admin/members', label: 'Members', icon: UserCheck, perm: 'parties' },
  { to: '/admin/names', label: 'Names', icon: Tag, perm: 'names' },
  // `tabs`: one sidebar link, with the pages as a tab bar (LootNav) on each of
  // them. The children stay listed here because the Topbar's breadcrumbs and
  // visibleLootTabs() both read them; their order is the tab order.
  { to: '/admin/loot', label: 'Loot Council', icon: Gavel, perm: 'loot.awards', tabs: true, children: [
    // Reads awards, currency and attendance together. Gated on awards; the
    // currency columns hide themselves for an officer without loot.currency.
    { to: '/admin/loot/fairness', label: "Who's Owed", perm: 'loot.awards' },
    { to: '/admin/loot/history', label: 'Loot History', perm: 'loot.history' },
    // Requests and the ledger on one page; either capability opens it and
    // the page shows the half each one covers.
    { to: '/admin/loot/currency', label: 'Lucent & Shards', perm: 'loot.lucent' },
    { to: '/admin/loot/items', label: 'Manage Items', perm: 'loot.catalog' },
  ] },
  { to: '/admin/gear-levels', label: 'Gear Levels', icon: Gauge, perm: 'gear' },
  // Private polls. Who voted is seen on Discord, not here.
  { to: '/admin/polls', label: 'Polls', icon: Vote, perm: 'polls' },
  { to: '/admin/permissions', label: 'Permissions', icon: ShieldCheck, perm: 'permissions' },
  { to: '/admin/audit-log', label: 'Audit Log', icon: ScrollText, perm: 'audit' },
  // Last, and deliberately: it is the only page here whose settings gate every
  // other one, so it reads as the floor of the section rather than one item
  // among the rest.
  { to: '/admin/settings', label: 'Guild Settings', icon: Settings, perm: 'settings' },
];

// Loot History reads gear awards and currency side by side, so any loot
// capability opens it — a pseudo-permission rather than a real one, resolved
// here so the link table stays a flat list of strings.
const LOOT_ANY = ['loot.awards', 'loot.catalog', 'loot.currency', 'loot.requests'];

const LUCENT_ANY = ['loot.currency', 'loot.requests'];
const allowedFor = (can) => (perm) => (
  !perm ? true
    : perm === 'loot.history' ? LOOT_ANY.some(can)
    : perm === 'loot.lucent' ? LUCENT_ANY.some(can)
      : can(perm));

// A tabbed group's pages — its own landing page first — that this member can
// open. Shared by the sidebar link and the tab bar so the two can't disagree.
function visibleTabs(link, can) {
  const allowed = allowedFor(can);
  return [link, ...(link.children || [])].filter((p) => allowed(p.perm));
}
const asTabs = (link, can) => visibleTabs(link, can).map(({ to, label, tabLabel }) => ({ to, label: tabLabel || label }));

export const visibleLootTabs = (can) => asTabs(adminLinks.find((l) => l.to === '/admin/loot'), can);
export const visibleEventTabs = (can) => asTabs(memberLinks.find((l) => l.to === '/attendance/calendar'), can);

// A tabbed group as one sidebar link, aimed at the first tab they can open:
// the Loot Council landing page needs loot.awards, and a catalog-only officer
// sent there would only meet "restricted". History opens to any loot
// capability, so it's only the landing tab when nothing more specific to them
// is visible. The link stays lit on every page in the group.
function collapseTabs(link, can) {
  const tabs = visibleTabs(link, can);
  const landing = tabs.find((p) => p.perm !== 'loot.history') || tabs[0];
  return landing ? { ...link, to: landing.to, match: link.match || [link.to], children: [] } : null;
}

export function visibleMemberLinks(can) {
  return memberLinks.map((l) => (l.tabs ? collapseTabs(l, can) : l)).filter(Boolean);
}

export function visibleAdminLinks(can) {
  const allowed = allowedFor(can);
  return adminLinks
    .map((l) => (l.tabs ? collapseTabs(l, can) : { ...l, children: (l.children || []).filter((c) => allowed(c.perm)) }))
    .filter((l) => l && (l.match || allowed(l.perm) || l.children.length > 0));
}

export const SIDEBAR_COLLAPSE_KEY = 'sidebarCollapsed';

// No stored preference yet → start collapsed on phone/small-tablet widths,
// matching today's Masthead losing the username below `sm`.
export function getInitialSidebarCollapsed() {
  const stored = localStorage.getItem(SIDEBAR_COLLAPSE_KEY);
  if (stored === 'true') return true;
  if (stored === 'false') return false;
  return window.matchMedia('(max-width: 767px)').matches;
}

// Nav labels stay English in the tables above (the Topbar matches on them too)
// and are translated at render through the `nav.<label>` keys.
export const navLabel = (t, label) => t(`nav.${label}`);

export default function Sidebar({ collapsed }) {
  const { t } = useT();
  const { user, logout, can } = useAuth();
  const { house, tag } = useGuild();
  // Section disappears entirely when no capability opens anything in it.
  const adminNav = visibleAdminLinks(can);

  const linkClass = ({ isActive }) =>
    `flex items-center gap-3 rounded-md font-medium tracking-wide transition-colors ${
      collapsed ? 'justify-center px-2 py-2.5' : 'px-3 py-2.5'
    } ${isActive ? 'text-brassbright bg-panel' : 'text-ash hover:text-bone'}`;

  return (
    <aside className={`shrink-0 border-r border-line bg-ink flex flex-col transition-[width] duration-150 ${collapsed ? 'w-16' : 'w-60'}`}>
      <NavLink to="/" className="flex items-center gap-3 px-4 h-16 border-b border-line shrink-0">
        <Sigil className="w-7 h-9 text-brass shrink-0" />
        {!collapsed && (
          <div className="leading-none min-w-0">
            <div className="font-display text-bone text-sm tracking-[0.18em] truncate">{house.toUpperCase()}</div>
            <div className="text-[10px] text-ash tracking-[0.25em] mt-1">⟨ {tag} ⟩</div>
          </div>
        )}
      </NavLink>

      <nav className="flex-1 overflow-y-auto px-2 py-3 space-y-4">
        <NavSection title={t('nav.section.guild')} links={guildLinks} linkClass={linkClass} collapsed={collapsed} />
        {user && <NavSection title={t('nav.section.member')} links={visibleMemberLinks(can)} linkClass={linkClass} collapsed={collapsed} />}
        {adminNav.length > 0 && <NavSection title={t('nav.section.admin')} links={adminNav} linkClass={linkClass} collapsed={collapsed} />}
      </nav>

      {user && (
        <div className="border-t border-line p-3 flex items-center gap-2.5">
          {/* Avatar and name are one link to your own profile. Collapsed, the
              avatar is the only affordance left, so it carries the link. */}
          <Link
            to="/me" title={t('nav.myProfile')}
            className={`flex items-center gap-2.5 min-w-0 text-bone hover:text-brassbright transition-colors ${collapsed ? '' : 'flex-1'}`}
          >
            {user.avatar
              ? <img src={user.avatar} alt="" className="w-7 h-7 rounded-full border border-line object-cover shrink-0" />
              : <div className="w-7 h-7 rounded-full bg-panelup border border-line flex items-center justify-center text-[11px] text-brass shrink-0">{(user.username || '?').slice(0, 1).toUpperCase()}</div>}
            {!collapsed && <span className="text-sm truncate">{user.username}</span>}
          </Link>
          {!collapsed && (
            <>
              <SettingsMenu />
              <button onClick={logout} title={t('nav.signOut')} aria-label={t('nav.signOut')} className="p-1.5 rounded-md text-ash hover:text-oxblood hover:bg-panel transition-colors shrink-0">
                <LogOut className="w-4 h-4" />
              </button>
            </>
          )}
        </div>
      )}
    </aside>
  );
}

function SettingsMenu() {
  const { t, lang, setLang } = useT();
  const [open, setOpen] = useState(false);
  const [timezone, setTimezone] = useState(getDisplayTimezone);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const chooseTimezone = (tz) => {
    setDisplayTimezone(tz);
    setTimezone(tz);
    // Timestamps already on screen were formatted at render time and won't
    // re-format themselves just because localStorage changed — a reload is
    // the simplest way to guarantee every open page reflects the new choice.
    window.location.reload();
  };

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        onClick={() => setOpen((o) => !o)}
        title={t('settings.title')} aria-label={t('settings.title')} aria-haspopup="true" aria-expanded={open}
        className="p-1.5 rounded-md text-ash hover:text-bone hover:bg-panel transition-colors"
      >
        <Settings className="w-4 h-4" />
      </button>

      {open && (
        <div className="absolute bottom-full left-0 mb-2 w-64 panel rounded-sm shadow-xl p-3 z-50">
          <div className="eyebrow text-[10px] text-ash mb-2">{t('settings.title')}</div>
          <label className="eyebrow text-[10px] text-ash/75 block mb-1.5">{t('settings.language')}</label>
          <select
            value={lang} onChange={(e) => setLang(e.target.value)}
            className="w-full mb-3 bg-hall border border-line rounded-md px-2.5 py-2 text-sm text-bone focus:outline-none focus:border-brass"
          >
            {LANGUAGES.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
          </select>
          <label className="eyebrow text-[10px] text-ash/75 block mb-1.5">{t('settings.timezone')}</label>
          <select
            value={timezone} onChange={(e) => chooseTimezone(e.target.value)}
            className="w-full bg-hall border border-line rounded-md px-2.5 py-2 text-sm text-bone focus:outline-none focus:border-brass"
          >
            {TIMEZONE_OPTIONS.map((tz) => <option key={tz.value} value={tz.value}>{tz.label}</option>)}
          </select>
        </div>
      )}
    </div>
  );
}

function NavSection({ title, links, linkClass, collapsed }) {
  const { t } = useT();
  const { pathname } = useLocation();
  const [expanded, setExpanded] = useState(() => new Set());

  const isParentActive = (to) => pathname === to || pathname.startsWith(`${to}/`);
  const isOpen = (link) => expanded.has(link.to) || link.children.some((c) => c.to === pathname);
  const toggle = (to) => setExpanded((prev) => {
    const next = new Set(prev);
    next.has(to) ? next.delete(to) : next.add(to);
    return next;
  });

  return (
    <div>
      {!collapsed && <div className="eyebrow text-[10px] text-ash/75 px-3 mb-1.5">{title}</div>}
      <div className="space-y-0.5">
        {links.map(({ to, label: rawLabel, end, icon: Icon, children, match }) => {
          const label = navLabel(t, rawLabel);
          // Collapsed rail has no room for a chevron/sub-list — just link
          // straight to the parent page, same as any other icon-only item.
          //
          // `children.length === 0` is not redundant. visibleAdminLinks() gives
          // EVERY link a children array (`children: (l.children || []).filter(…)`),
          // and an empty array is truthy — so without this every admin item took
          // the group branch below: a chevron that expanded to nothing, and a
          // parent-row highlight driven by pathname.startsWith('/admin/'), which
          // lit Upload Match on every page in the section.
          if (!children || children.length === 0 || collapsed) {
            return (
              <NavLink
                key={to} to={to} end={end} title={collapsed ? label : undefined}
                className={match ? () => linkClass({ isActive: match.some(isParentActive) }) : linkClass}
              >
                <Icon className="w-4 h-4 shrink-0" />
                {!collapsed && <span className="truncate">{label}</span>}
              </NavLink>
            );
          }

          const open = isOpen({ to, children });
          return (
            <div key={to}>
              <div className={linkClass({ isActive: isParentActive(to) })}>
                <NavLink to={to} end={end} className="flex items-center gap-3 flex-1 min-w-0">
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{label}</span>
                </NavLink>
                <button
                  onClick={() => toggle(to)} aria-label={open ? t('nav.collapse', { label }) : t('nav.expand', { label })} aria-expanded={open}
                  className="p-1 -mr-1 shrink-0 text-ash hover:text-bone"
                >
                  <ChevronDown className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
                </button>
              </div>
              {open && (
                <div className="ml-4 pl-3 mt-0.5 border-l border-line space-y-0.5">
                  {children.map((child) => (
                    <NavLink
                      key={child.to} to={child.to}
                      className={({ isActive }) => `block px-3 py-1.5 rounded-md text-sm truncate transition-colors ${isActive ? 'text-brassbright bg-panel' : 'text-ash hover:text-bone'}`}
                    >
                      {navLabel(t, child.label)}
                    </NavLink>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
