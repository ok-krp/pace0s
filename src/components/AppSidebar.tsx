import { Link, useRouterState } from "@tanstack/react-router";
import { memo, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { LayoutDashboard, Moon, Apple, Scale, Briefcase, Calendar, Wallet, Settings, Sparkles, User as UserIcon, Menu, Dumbbell, AlertTriangle, ChevronDown, Wrench, History, Search, Watch, ShoppingCart } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
/* Legacy Radix Sheet imports kept commented for rollback/reference:
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
*/
import { useNavPrefs, type NavItemKey } from "@/hooks/use-nav-prefs";
import { useLocalState } from "@/lib/storage";
import { interactiveRing } from "@/lib/motion";
const NativeNavLink = ({ to, className, children, onClick }: { to: NavItemKey; className?: string; children: React.ReactNode; onClick?: React.MouseEventHandler<HTMLAnchorElement> }) => <Link to={to} onClick={onClick} className={className}>{children}</Link>;
export const NAV_REGISTRY: Record<NavItemKey, { label: string; icon: typeof LayoutDashboard }> = { "/": { label: "Accueil", icon: LayoutDashboard }, "/assistant": { label: "Assistant IA", icon: Sparkles }, "/development": { label: "Développement", icon: Wrench }, "/ai-activity": { label: "Actions IA", icon: History }, "/nutrition": { label: "Nutrition", icon: Apple }, "/courses": { label: "Courses", icon: ShoppingCart }, "/sport": { label: "Sport", icon: Dumbbell }, "/watch": { label: "Montre", icon: Watch }, "/sleep": { label: "Sommeil", icon: Moon }, "/routine": { label: "Routine", icon: Moon }, "/body": { label: "Poids & Corps", icon: Scale }, "/work": { label: "Travail", icon: Briefcase }, "/calendar": { label: "Calendrier", icon: Calendar }, "/recalls": { label: "Rappels conso", icon: AlertTriangle }, "/finance": { label: "Finance & Invest.", icon: Wallet }, "/profile": { label: "Profil", icon: UserIcon }, "/settings": { label: "Paramètres", icon: Settings } };
type Group = { id: string; label: string; items: NavItemKey[] };
const GROUPS: Group[] = [{ id: "assistant", label: "Intelligence Artificielle", items: ["/assistant", "/development", "/ai-activity"] }, { id: "nutrition", label: "Nutrition", items: ["/nutrition", "/courses"] }, { id: "activite", label: "Activité", items: ["/body", "/sport", "/watch", "/sleep", "/calendar", "/work"] }, { id: "finance", label: "Finance", items: ["/finance"] }];
const getNavItem = (key: string) => NAV_REGISTRY[key as NavItemKey];
const NavLink = memo(function NavLink({ to, active, onClick }: { to: NavItemKey; active: boolean; onClick?: React.MouseEventHandler<HTMLAnchorElement> }) {
  const item = getNavItem(to);
  if (!item) return null;
  const Icon = item.icon;
  const className = `group flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors duration-150 ${interactiveRing} ${active
    ? "text-foreground font-medium bg-[color-mix(in_oklab,var(--primary)_10%,var(--background))] shadow-[inset_0_0_0_1px_var(--border)]"
    : "text-muted-foreground hover:bg-[color-mix(in_oklab,var(--foreground)_5%,transparent)]"}`;
  return <NativeNavLink to={to} onClick={onClick} className={className}>
    <Icon className={`size-4 shrink-0 ${active ? "text-primary" : ""}`} />
    <span>{item.label}</span>
  </NativeNavLink>;
});

function GroupedNav({ currentPath, onNavigate }: { currentPath: string; onNavigate?: () => void }) {
  const [openMap, setOpenMap] = useLocalState<Record<string, boolean>>("pace.sidebar.groups", { assistant: true, nutrition: true, activite: true, finance: true });
  const [orderMap] = useLocalState<Record<string, NavItemKey[]>>("pace.sidebar.submenu-order", {});
  const { visibleOrder } = useNavPrefs();
  const visibleSet = new Set(visibleOrder);

  const orderedItems = (group: Group) => {
    const visible = group.items.filter((to) => visibleSet.has(to));
    const saved = orderMap[group.id] ?? [];
    return [...saved.filter((to) => visible.includes(to)), ...visible.filter((to) => !saved.includes(to))];
  };

  return <nav aria-label="Navigation principale" className="flex flex-col gap-0.5">
    <NavLink to="/" active={currentPath === "/"} onClick={onNavigate} />
    {GROUPS.map((group) => {
      const items = orderedItems(group);
      if (!items.length) return null;
      const hasActive = items.includes(currentPath as NavItemKey);
      const open = openMap[group.id] ?? hasActive;
      return <Collapsible
        key={group.id}
        open={open}
        onOpenChange={(value) => setOpenMap((previous) => ({ ...previous, [group.id]: value }))}
        className="mt-3 border-t border-[var(--border)] pt-3"
      >
        <CollapsibleTrigger className={`flex w-full items-center justify-between rounded-md px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground ${interactiveRing}`}>
          <span>{group.label}</span>
          <ChevronDown className={`size-3 transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-0.5 flex flex-col gap-0.5">
          {items.map((to) => (
            <NavLink key={to} to={to} active={currentPath === to} onClick={onNavigate} />
          ))}
        </CollapsibleContent>
      </Collapsible>;
    })}
  </nav>;
}

function BottomNav({ currentPath, onNavigate }: { currentPath: string; onNavigate?: () => void }) {
  return (
    <div className="pace-sidebar-bottom-nav mt-auto flex-none shrink-0 pt-3 border-t border-[color-mix(in_oklab,white_calc(var(--glass-edge)*30%),transparent)] space-y-0.5">
      <NavLink to="/profile" active={currentPath === "/profile"} onClick={onNavigate} />
      <NavLink to="/settings" active={currentPath === "/settings"} onClick={onNavigate} />
    </div>
  );
}

function SidebarContent({ currentPath, onNavigate, mobile = false }: { currentPath: string; onNavigate?: () => void; mobile?: boolean }) {
  return (
    <div className="pace-sidebar-content flex min-h-0 flex-1 flex-col">
      <button
        type="button"
        onClick={() => window.dispatchEvent(new Event("pace.command-palette.open"))}
        className="flex-none w-full flex items-center gap-2 px-3 py-2 mb-2 rounded-xl glass-thin border border-white/20 bg-white/10 backdrop-blur-2xl text-sm text-foreground transition"
      >
        <Search className="size-3.5 shrink-0" />
        <span className="flex-1 text-left">Rechercher…</span>
        <kbd className="text-[10px] px-1.5 py-0.5 rounded bg-muted font-mono">⌘K</kbd>
      </button>
      <div className="pace-sidebar-scroll flex-1 min-h-0 overflow-y-auto overscroll-y-contain">
        <GroupedNav currentPath={currentPath} onNavigate={onNavigate} />
      </div>
      <BottomNav currentPath={currentPath} onNavigate={onNavigate} />
      {!mobile && <div className="flex-none px-3 pt-2 text-[11px] text-muted-foreground">v2 · cloud sync</div>}
    </div>
  );
}
export function AppSidebar() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  return <aside aria-label="Navigation latérale" className="pace-desktop-sidebar fixed left-3 top-3 bottom-3 z-[100] hidden xl:flex w-72 min-h-0 flex-none flex-col overflow-hidden px-3 py-5">
    <SidebarContent currentPath={path} />
  </aside>;
}

export function MobileTopBar() {
  const [open, setOpen] = useState(false);
  const path = useRouterState({ select: (s) => s.location.pathname });
  const current = getNavItem(path)?.label ?? "Pace";

  useEffect(() => {
    if (!open) return;
    const scrollContainer = document.querySelector<HTMLElement>(".pace-main-scroll");
    const previousOverflowY = scrollContainer?.style.overflowY ?? "";
    if (scrollContainer) scrollContainer.style.overflowY = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (scrollContainer) scrollContainer.style.overflowY = previousOverflowY;
    };
  }, [open]);

  const drawer = open && typeof document !== "undefined"
    ? createPortal(
        <>
          <div
            className="pace-mobile-drawer-backdrop fixed inset-0 z-[9998] xl:hidden"
            aria-hidden="true"
            onClick={() => setOpen(false)}
          />
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Navigation mobile"
            className="pace-mobile-drawer fixed left-0 top-0 z-[9999] flex w-[280px] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden p-4 xl:hidden"
          >
            <div className="pace-mobile-drawer__inner flex h-full w-full min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex items-center justify-between flex-none pb-3">
                <div className="text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">Navigation</div>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="size-9 grid place-items-center rounded-md text-muted-foreground hover:text-foreground"
                  aria-label="Fermer le menu"
                >
                  <span aria-hidden="true" className="text-xl leading-none">×</span>
                </button>
              </div>
              <SidebarContent currentPath={path} onNavigate={() => setOpen(false)} mobile />
            </div>
          </aside>
        </>,
        document.body,
      )
    : null;

  return (
    <>
      <header className="xl:hidden sticky top-0 z-[120] flex min-h-14 items-center gap-2 mx-3 mt-[max(0.5rem,env(safe-area-inset-top))] mb-1 px-3 py-3 glass-card rounded-xl border border-white/20 bg-white/5 backdrop-blur-3xl shadow-[0_12px_40px_0_rgba(0,0,0,0.15)]">
        <button
          type="button"
          className={`relative z-[130] size-10 ${interactiveRing}`}
          aria-label="Menu"
          aria-expanded={open}
          onClick={() => setOpen(true)}
        >
          <Menu className="size-5" />
        </button>
        <div className="flex-1 font-display font-semibold text-sm truncate">{current}</div>
        <button onClick={() => window.dispatchEvent(new Event("pace.command-palette.open"))} aria-label="Rechercher" className={`size-10 ${interactiveRing}`}>
          <Search className="size-4" />
        </button>
      </header>
      {drawer}
    </>
  );
}
export function MobileTabBar() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const { bottom } = useNavPrefs();

  if (!bottom.length) return null;

  return (
    <nav
      aria-label="Navigation principale"
      className="pace-mobile-tabbar md:hidden fixed bottom-0 inset-x-0 z-[110] px-3 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-2 pointer-events-none select-none"
    >
      <div className="pace-mobile-tabbar__surface pointer-events-auto mx-auto max-w-md rounded-3xl px-2 py-1.5">
        <div className="grid grid-cols-5 gap-1">
          {bottom.map((to) => {
            const item = getNavItem(to);
            if (!item) return null;
            const active = path === to;
            const Icon = item.icon;
            const className = `flex min-w-0 min-h-12 shrink-0 flex-col items-center justify-center gap-0.5 rounded-2xl px-1.5 py-1.5 text-[9px] leading-tight transition-colors duration-150 ${interactiveRing} ${active ? "text-primary bg-[color-mix(in_oklab,var(--primary)_14%,transparent)]" : "text-muted-foreground"}`;

            return (
              <Link
                key={to}
                to={to}
                className={className}
                aria-current={active ? "page" : undefined}
              >
                <Icon className="size-[18px] shrink-0" />
                <span className="max-w-full truncate">{item.label}</span>
              </Link>
            );
          })}
        </div>
      </div>
    </nav>
  );
}
