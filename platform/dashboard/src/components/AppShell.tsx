import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import {
  useLocation,
  useMatch,
  useNavigate,
  NavLink,
  Outlet,
} from "react-router-dom";
import {
  ArrowLeft,
  Ban,
  BarChart3,
  Building2,
  Bot,
  ChevronRight,
  CircleUser,
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  PanelLeft,
  Rocket,
  Plug,
  Scale,
  ScrollText,
  Settings2,
  Files,
  House,
  Sun,
  Users,
  type LucideIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { OrgProjectSwitcher } from "@/components/OrgProjectSwitcher";
import { CreateOrgDialog } from "@/components/CreateOrgDialog";
import { CreateProjectDialog } from "@/components/CreateProjectDialog";
import { QuickstartDialog } from "@/components/quickstart/QuickstartDialog";
import { PreviewBanner } from "@/components/PreviewBanner";
import { VerifyEmailBanner } from "@/components/VerifyEmailBanner";

import { useAgentManifests } from "@/lib/agent-manifests";
import { AGENT_LIST_CAP } from "@/lib/agent-paths";
import { useActive, useProjectScoped } from "@/lib/active";
import { useActiveBanCount, useCanManageBans } from "@/lib/bans";
import { useLogout, useUser } from "@/lib/auth";
import { useOrgs } from "@/lib/orgs";
import { useProjects } from "@/lib/projects";
import { isEditableTarget, isModKey } from "@/lib/hotkeys";
import { selectSidebarCollapsed, useUi } from "@/lib/ui";
import {
  type Mode,
  SCHEMES,
  schemeAccent,
  useIsDark,
  useTheme,
} from "@/lib/theme";
import { usePresentMode } from "@/lib/present";
import { AccentSwatch } from "@/components/ui/accent-swatch";
import { cn } from "@/lib/utils";
import { MAIN_PADDING } from "@/lib/layout";
import { Badge } from "@/components/ui/badge";
import { EmailAvatar } from "@/components/ui/email-avatar";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

/**
 * Bootstrap effect — runs on every AppShell mount.
 *
 * If no active org is set (first-ever visit or post-logout sign-in),
 * pick the user's first org. Once an org is active, if no project is
 * set, pick its first project (or null if the org is empty). Keeps
 * the switcher in a usable default state so a freshly-signed-up user
 * immediately sees their own data, not an empty/error state.
 *
 * Idempotent — won't overwrite a valid existing selection.
 */
function useActiveBootstrap(): void {
  const { activeOrgId, activeProjectId, setActiveOrg, setActiveProject } =
    useActive();
  const orgsQuery = useOrgs();
  const projectsQuery = useProjects(activeOrgId);

  // First-org bootstrap. Don't run while orgs are loading — we'd
  // briefly set null and flicker the switcher label.
  useEffect(() => {
    if (orgsQuery.isLoading || !orgsQuery.data) return;
    if (activeOrgId === null) {
      const first = orgsQuery.data[0];
      if (first) setActiveOrg(first.id);
      return;
    }
    // Stale-org cleanup: the persisted activeOrgId refers to an org
    // the user no longer belongs to (e.g., they got removed). Reset
    // to the first remaining one.
    if (!orgsQuery.data.some((o) => o.id === activeOrgId)) {
      const fallback = orgsQuery.data[0] ?? null;
      setActiveOrg(fallback?.id ?? null);
    }
  }, [orgsQuery.isLoading, orgsQuery.data, activeOrgId, setActiveOrg]);

  // First-project bootstrap, scoped to the active org. setActiveOrg
  // clears activeProjectId in the store so we'll always come through
  // here after an org change.
  useEffect(() => {
    if (!activeOrgId || projectsQuery.isLoading || !projectsQuery.data) return;
    if (activeProjectId === null) {
      const first = projectsQuery.data[0];
      if (first) setActiveProject(first.id);
      return;
    }
    // Stale-project cleanup (e.g., project deleted in another tab).
    if (!projectsQuery.data.some((p) => p.id === activeProjectId)) {
      const fallback = projectsQuery.data[0] ?? null;
      setActiveProject(fallback?.id ?? null);
    }
  }, [
    activeOrgId,
    activeProjectId,
    projectsQuery.isLoading,
    projectsQuery.data,
    setActiveProject,
  ]);
}

interface NavLinkDef {
  to: string;
  label: string;
  icon: LucideIcon;
  end?: boolean;
}

interface NavGroup {
  /** Section heading; omitted for the top group (Home). */
  label?: string;
  links: NavLinkDef[];
}

// The core product features, grouped by job. Org/account admin lives in the
// settings space (see `settingsLinks`), reached from the account menu.
const workspaceGroups: NavGroup[] = [
  { links: [{ to: "/", label: "Home", icon: House, end: true }] },
  {
    label: "Build",
    links: [
      { to: "/agents", label: "Agents", icon: Bot },
      { to: "/policies", label: "Policies", icon: Files },
    ],
  },
  {
    label: "Monitor",
    links: [
      { to: "/audit", label: "Audit", icon: ScrollText },
      { to: "/usage", label: "Usage", icon: BarChart3 },
    ],
  },
  {
    label: "Control",
    links: [
      { to: "/bans", label: "Bans", icon: Ban },
      // One word, like every other entry here.
      { to: "/ai-act", label: "Governance", icon: Scale },
      { to: "/tokens", label: "API keys", icon: KeyRound },
    ],
  },
];

/** The settings-space pages that belong to the signed-in user, not an org. */
const USER_SETTINGS_PATHS = new Set(["/settings", "/connected-apps"]);

/** `pathname` without a trailing slash, so `/settings/` (a bookmark, a
 * hand-typed link) is read like the `/settings` the router renders for it. */
function trimSlash(pathname: string): string {
  return pathname.replace(/(.)\/+$/, "$1");
}

/** Whether a path belongs to the settings space (its own sidebar). Uses a
 * segment boundary so a future sibling like `/orgstats` isn't misread. */
function isSettingsPath(rawPath: string): boolean {
  const pathname = trimSlash(rawPath);
  return (
    USER_SETTINGS_PATHS.has(pathname) ||
    pathname === "/orgs" ||
    pathname.startsWith("/orgs/")
  );
}

/** The org the settings sidebar should scope its org links to: the one in the
 * URL (`/orgs/:id/...`) when present, else the active org — so a deep-link or
 * refresh keeps the sidebar pointed at the org being viewed. On a per-user page
 * there's no org in play, so we return null and the org-scoped links drop out. */
function settingsOrgId(
  rawPath: string,
  activeOrgId: string | null,
): string | null {
  const pathname = trimSlash(rawPath);
  if (USER_SETTINGS_PATHS.has(pathname)) return null;
  return pathname.match(/^\/orgs\/([^/]+)(?:\/|$)/)?.[1] ?? activeOrgId;
}

/** The settings-space sidebar. Member/settings links need the active org, so
 * they're built per-render; omitted when no org is selected. */
function settingsLinks(activeOrgId: string | null): NavLinkDef[] {
  return [
    { to: "/orgs", label: "Organizations", icon: Building2, end: true },
    ...(activeOrgId
      ? [
          {
            to: `/orgs/${activeOrgId}/members`,
            label: "Members",
            icon: Users,
          },
          {
            to: `/orgs/${activeOrgId}/settings`,
            label: "Organization settings",
            icon: Settings2,
          },
        ]
      : []),
    { to: "/settings", label: "Account", icon: CircleUser },
    // Per user, like Account: the AI clients acting for whoever is signed in.
    { to: "/connected-apps", label: "Connected apps", icon: Plug },
  ];
}

/** How the sidebar's content follows its width (`duration-200` on the aside). */
const SIDEBAR_EASE = "duration-200 motion-reduce:transition-none";

/** Text beside a sidebar icon. Kept while the sidebar folds, cut by its edge
 * as it narrows and fading out, so nothing jumps; once folded it is hidden
 * from screen readers (the row's title names it). */
function SideLabel({
  collapsed,
  className,
  children,
}: {
  collapsed: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      aria-hidden={collapsed || undefined}
      className={cn(
        "whitespace-nowrap transition-opacity",
        SIDEBAR_EASE,
        collapsed && "opacity-0",
        className,
      )}
    >
      {children}
    </span>
  );
}

/** A block of the open sidebar that folds to no height as it collapses, so
 * the rows below move up with the width rather than at once. Folded, it is
 * inert: out of the tab order and of the accessibility tree. */
function SideFold({
  open,
  className,
  children,
}: {
  open: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      inert={!open}
      aria-hidden={!open || undefined}
      className={cn(
        "grid transition-[grid-template-rows,opacity]",
        SIDEBAR_EASE,
        open ? "grid-rows-[1fr]" : "grid-rows-[0fr] opacity-0",
        className,
      )}
    >
      {/* The clip reaches 4 px past the content (-m-1 p-1, no net change to
          the layout), so a focus ring drawn round a row inside stays whole. */}
      <div className="-m-1 min-h-0 overflow-hidden p-1">{children}</div>
    </div>
  );
}

function NavItem({
  to,
  label,
  icon: Icon,
  end,
  badge,
  collapsed,
}: NavLinkDef & {
  /** A count that needs attention, and how to say it ("2 active bans"). */
  badge?: { value: number; text: string };
  collapsed?: boolean;
}) {
  const counted = badge && `${label}, ${badge.text}`;
  return (
    <NavLink
      to={to}
      end={end}
      // Collapsed, the tooltip carries the count the dot stands for.
      title={collapsed ? (counted ?? label) : undefined}
      aria-label={counted}
      className={({ isActive }) =>
        cn(
          // px-3 in both states: the icon sits at the rail's centre, and
          // stays put as the sidebar folds.
          "flex h-9 items-center justify-between overflow-hidden rounded-lg px-3 text-sm transition-colors",
          isActive
            ? "bg-accent font-semibold text-foreground"
            : "font-medium text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        )
      }
    >
      {({ isActive }) => (
        <>
          <span className="relative flex items-center gap-2.5">
            <Icon
              className={cn("size-4 shrink-0", isActive && "text-primary")}
            />
            <SideLabel collapsed={!!collapsed}>{label}</SideLabel>
            {/* Collapsed: a dot on the icon keeps the signal visible. */}
            {badge && (
              <span
                className={cn(
                  "absolute -top-0.5 left-3 size-2 rounded-full bg-deny ring-2 ring-card transition-opacity",
                  SIDEBAR_EASE,
                  !collapsed && "opacity-0",
                )}
              />
            )}
          </span>
          {/* The link's aria-label already reads the count. */}
          {badge && (
            <Badge
              variant="deny"
              aria-hidden
              className={cn(
                "h-[18px] min-w-[18px] shrink-0 justify-center rounded-full px-1.5 py-0 text-[11px] font-semibold transition-opacity",
                SIDEBAR_EASE,
                collapsed && "opacity-0",
              )}
            >
              {badge.value}
            </Badge>
          )}
        </>
      )}
    </NavLink>
  );
}

/** The Agents nav row with an inline, expandable agent list. Hovering the icon
 * reveals a chevron; clicking it toggles the list (the label still navigates to
 * /agents). The list is fetched lazily, only once opened. */
function AgentsNavItem({ collapsed }: { collapsed: boolean }) {
  const { projectId, status } = useProjectScoped();
  const [open, setOpen] = useState(false);
  // useMatch decodes the name safely; a raw decode throws on a stray "%".
  const hubMatch = useMatch("/agents/:name/*");
  const agents = useAgentManifests(projectId, { enabled: open && !collapsed });

  const toggle = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setOpen((v) => !v);
  };

  const rows = agents.data ?? [];
  // Past the cap, list the first few plus the agent being viewed, and link to
  // /agents for the rest: the sidebar navigates, it doesn't scroll.
  const current = hubMatch?.params.name ?? null;
  const shown = rows.slice(0, AGENT_LIST_CAP);
  const extra = rows.find((a, i) => i >= AGENT_LIST_CAP && a.name === current);
  if (extra) shown.push(extra);
  return (
    <div className="group/agents relative flex flex-col gap-0.5">
      {/* No `end`: the row stays active on every hub page, as on the rail. */}
      <NavLink
        to="/agents"
        title={collapsed ? "Agents" : undefined}
        className={({ isActive }) =>
          cn(
            "flex h-9 items-center gap-2.5 overflow-hidden rounded-lg px-3 text-sm transition-colors",
            isActive
              ? "bg-accent font-semibold text-foreground"
              : "font-medium text-muted-foreground hover:bg-accent/60 hover:text-foreground",
          )
        }
      >
        {({ isActive }) => (
          <>
            <Bot
              className={cn(
                "size-4 shrink-0 transition-opacity",
                isActive && "text-primary",
                // Folded, the icon stays: no chevron there.
                !collapsed &&
                  (open ? "opacity-0" : "group-hover/agents:opacity-0"),
              )}
            />
            <SideLabel collapsed={collapsed}>Agents</SideLabel>
          </>
        )}
      </NavLink>
      {/* Chevron overlaid on the icon — a sibling, never nested in the anchor. */}
      <button
        type="button"
        onClick={toggle}
        inert={collapsed}
        aria-label={open ? "Hide agent list" : "Show agent list"}
        aria-expanded={open}
        className={cn(
          "absolute left-3 top-2.5 grid size-4 place-items-center rounded text-muted-foreground transition-opacity hover:text-foreground",
          collapsed
            ? "opacity-0"
            : open
              ? "opacity-100"
              : "opacity-0 group-hover/agents:opacity-100",
        )}
      >
        <ChevronRight
          className={cn("size-4 transition-transform", open && "rotate-90")}
        />
      </button>
      {open && (
        <SideFold open={!collapsed}>
          <div className="ml-[22px] flex flex-col gap-0.5 border-l border-border pl-1.5">
            {status === "no-project" ? (
              <span className="px-2 py-1 text-[11px] text-muted-foreground">
                No project yet
              </span>
            ) : agents.isError && !agents.data ? (
              <span className="px-2 py-1 text-[11px] text-muted-foreground">
                Couldn't load agents
              </span>
            ) : agents.isPending ? (
              <span className="px-2 py-1 text-[11px] text-muted-foreground">
                Loading…
              </span>
            ) : rows.length ? (
              shown.map((a) => (
                <NavLink
                  key={a.name}
                  to={`/agents/${encodeURIComponent(a.name)}`}
                  className={({ isActive }) =>
                    cn(
                      "truncate rounded-md px-2 py-1 font-mono text-[12px] transition-colors",
                      isActive
                        ? "bg-accent/70 text-foreground"
                        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                    )
                  }
                >
                  {a.name}
                </NavLink>
              ))
            ) : (
              <span className="px-2 py-1 text-[11px] text-muted-foreground">
                No agents yet
              </span>
            )}
            {rows.length > AGENT_LIST_CAP && (
              <NavLink
                to="/agents"
                end
                className="rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
              >
                View all {rows.length} →
              </NavLink>
            )}
          </div>
        </SideFold>
      )}
    </div>
  );
}

export function AppShell() {
  // Pick a default active org + project on first load so the switcher
  // shows something usable instead of "Pick an organization" empty
  // state. Idempotent — won't overwrite an existing valid selection.
  useActiveBootstrap();
  // Selectors, so quickstart open/step changes don't re-render the shell.
  const sidebarCollapsed = useUi(selectSidebarCollapsed);
  const toggleSidebar = useUi((s) => s.toggleSidebar);
  const navigate = useNavigate();

  // Two sidebar "spaces" share this one shell frame: the product features, and
  // an org/account settings space (its own nav), entered from the account menu.
  const location = useLocation();
  const { pathname } = location;
  // Full-screen "presentation" mode (opened in its own tab from the Playground):
  // render just the route, no sidebar/nav chrome. Detected from the URL so it
  // survives a reload of the presentation tab.
  const present = usePresentMode();
  const inSettings = isSettingsPath(pathname);
  const activeOrgId = useActive((s) => s.activeOrgId);
  // Scope the settings links to the URL's org (falling back to the active one)
  // so a refresh/deep-link to /orgs/:id/... keeps the sidebar on that org.
  const groups: NavGroup[] = inSettings
    ? [{ links: settingsLinks(settingsOrgId(pathname, activeOrgId)) }]
    : workspaceGroups;
  // Active bans need attention, so the nav shows their count. Admin-only
  // endpoint, and only once the project scope has resolved.
  const canManageBans = useCanManageBans();
  const scope = useProjectScoped();
  const activeBans = useActiveBanCount(
    // projectName is set only once the id is found in the projects list, so
    // an unverified id (the list failed to load) is never polled.
    !inSettings && canManageBans && scope.projectName !== null
      ? scope.projectId
      : null,
  ).data;
  const bansBadge = activeBans
    ? {
        value: activeBans,
        text: `${activeBans} active ${activeBans === 1 ? "ban" : "bans"}`,
      }
    : undefined;

  // The workspace create-dialogs live here, not in OrgProjectSwitcher, so
  // collapsing the sidebar (which unmounts the switcher trigger) can't unmount
  // an open dialog and drop the user's half-typed form.
  const [createOrgOpen, setCreateOrgOpen] = useState(false);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);

  // Cmd/Ctrl-B toggles the sidebar (standard editor shortcut). toggleSidebar is
  // a stable zustand action, so this binds once. Guard the match: ignore key
  // repeat and extra modifiers, and — crucially — presses inside an editable
  // target (an input, or the CodeMirror policy editor, which binds Ctrl-B to
  // move-cursor-left) so the shortcut never hijacks typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isModKey(e, "b") || isEditableTarget(e.target)) return;
      e.preventDefault();
      toggleSidebar();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleSidebar]);

  if (present) {
    // No sidebar, no nav — just the route, full-bleed. The playground drops its
    // negative margins in this mode and renders its own close affordance.
    return (
      <div className="h-screen bg-background text-foreground">
        <Outlet />
      </div>
    );
  }

  return (
    <div className="flex h-screen bg-background text-foreground">
      <aside
        className={cn(
          // A lighter surface than the page (card over the gray content area),
          // set off by a hairline, so the sidebar reads as its own panel. The
          // whole shell lives here (switcher on top, account on the bottom),
          // so the content column reclaims the old header's height.
          "flex flex-col overflow-hidden border-r border-border bg-card transition-[width] duration-200",
          sidebarCollapsed ? "w-14" : "w-[240px]",
        )}
      >
        {/* Top: project/org switcher (two lines) + the collapse toggle,
            top-aligned so it sits level with the project line. */}
        {/* Folding, the switcher narrows to nothing and folds up, and the
            toggle rides the right edge to the rail's centre (pr-3 there). */}
        <div
          className={cn(
            "flex items-start gap-1 overflow-hidden py-2 pl-2 transition-[padding]",
            SIDEBAR_EASE,
            sidebarCollapsed ? "pr-3" : "pr-2",
          )}
        >
          <SideFold open={!sidebarCollapsed} className="min-w-0 flex-1">
            <div className="min-w-0">
              {inSettings ? (
                <button
                  type="button"
                  onClick={() => navigate("/")}
                  className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ArrowLeft className="size-4" />
                  Back to workspace
                </button>
              ) : (
                <OrgProjectSwitcher
                  onNewOrg={() => setCreateOrgOpen(true)}
                  onNewProject={() => setCreateProjectOpen(true)}
                />
              )}
            </div>
          </SideFold>
          <Button
            variant="ghost"
            size="icon"
            className="size-8 shrink-0 text-muted-foreground hover:bg-accent/60"
            title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-label={
              sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"
            }
            onClick={toggleSidebar}
          >
            <PanelLeft className="size-4" />
          </Button>
        </div>

        <nav className="flex-1 overflow-y-auto overflow-x-hidden px-2 py-2 scrollbar-thin">
          {/* Collapsed settings space has no switcher line, so surface the exit
              as a nav row too. */}
          {inSettings && (
            <SideFold open={sidebarCollapsed}>
              <div className="mb-0.5 flex flex-col gap-0.5">
                <NavItem
                  to="/"
                  end
                  label="Back to workspace"
                  icon={ArrowLeft}
                  collapsed
                />
              </div>
            </SideFold>
          )}
          <div className="flex flex-col gap-4">
            {groups.map((g, i) => (
              <div key={g.label ?? i} className="flex flex-col">
                {/* The heading's space under it folds with it (pb-1.5 = the
                    links' gap and its own pb-1), so the folded rail keeps
                    no gap where it was. */}
                {g.label && (
                  <SideFold open={!sidebarCollapsed}>
                    <div className="whitespace-nowrap px-3 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                      {g.label}
                    </div>
                  </SideFold>
                )}
                <div className="flex flex-col gap-0.5">
                  {g.links.map((l) =>
                    l.to === "/agents" ? (
                      <AgentsNavItem key={l.to} collapsed={sidebarCollapsed} />
                    ) : (
                      <NavItem
                        key={l.to}
                        {...l}
                        badge={l.to === "/bans" ? bansBadge : undefined}
                        collapsed={sidebarCollapsed}
                      />
                    ),
                  )}
                </div>
              </div>
            ))}
          </div>
        </nav>

        {!inSettings && <QuickstartButton collapsed={sidebarCollapsed} />}
        <AccountChip collapsed={sidebarCollapsed} />
      </aside>

      <div className="flex flex-1 flex-col">
        <PreviewBanner />
        <VerifyEmailBanner />

        <main
          className={cn("flex-1 overflow-y-auto scrollbar-thin", MAIN_PADDING)}
        >
          <Outlet />
        </main>
      </div>

      {/* Workspace dialogs live at the shell level so their lifecycle is
          independent of the sidebar's collapse state. */}
      <CreateOrgDialog open={createOrgOpen} onOpenChange={setCreateOrgOpen} />
      <CreateProjectDialog
        open={createProjectOpen}
        onOpenChange={setCreateProjectOpen}
      />
      <QuickstartDialog />
    </div>
  );
}

/** Sidebar entry that opens the quickstart dialog (rendered at shell level). */
function QuickstartButton({ collapsed }: { collapsed: boolean }) {
  const openQuickstart = useUi((s) => s.openQuickstart);
  return (
    <div className="px-2">
      <button
        type="button"
        onClick={() => openQuickstart()}
        title={collapsed ? "Quickstart" : undefined}
        aria-label={collapsed ? "Quickstart" : undefined}
        className={cn(
          "flex h-9 w-full items-center gap-2.5 overflow-hidden rounded-lg px-3 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
        <Rocket className="size-4 shrink-0" />
        <SideLabel collapsed={collapsed}>Quickstart</SideLabel>
      </button>
    </div>
  );
}

/**
 * Bottom-of-sidebar account chip — the signed-in user, opening a menu
 * upward with settings shortcuts and sign-out (OpenAI-style). The project
 * and org now live in the top switcher, so this is purely the user's
 * identity. When the sidebar is collapsed it shrinks to just the avatar.
 */
function AccountChip({ collapsed }: { collapsed: boolean }) {
  const { user } = useUser();
  const logout = useLogout();
  const navigate = useNavigate();

  if (!user) return null;

  const username = user.email.split("@")[0] || user.email;

  return (
    <div className="p-2">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            title={collapsed ? user.email : undefined}
            className={cn(
              // px-1.5 in both states: the avatar sits at the rail's centre.
              "flex w-full items-center gap-2 overflow-hidden rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-accent/60",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
          >
            <EmailAvatar email={user.email} />
            <SideLabel collapsed={collapsed} className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">
                {username}
              </span>
              <span className="block truncate text-xs text-muted-foreground">
                {user.email}
              </span>
            </SideLabel>
          </button>
        </DropdownMenuTrigger>

        <DropdownMenuContent align="start" side="top" className="min-w-[240px]">
          <DropdownMenuLabel className="truncate text-xs font-normal text-muted-foreground">
            {user.email}
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => navigate("/settings")}>
            <Settings2 className="size-4" />
            <span>Settings</span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => navigate("/orgs")}>
            <Building2 className="size-4" />
            <span>Organizations</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <AppearanceControl />
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={logout.isPending}
            onSelect={async () => {
              await logout.mutateAsync().catch(() => undefined);
              navigate("/sign-in", { replace: true });
            }}
          >
            <LogOut className="size-4" />
            <span>Log out</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

const MODES = [
  ["light", Sun, "Light"],
  ["dark", Moon, "Dark"],
  ["system", Monitor, "System"],
] as const;

/** Appearance picker inside the account menu: mode (light/dark/system) + accent
 * scheme. A toggle group and plain buttons, not menu items, so a pick doesn't
 * close the menu. */
function AppearanceControl() {
  const mode = useTheme((s) => s.mode);
  const scheme = useTheme((s) => s.scheme);
  const setMode = useTheme((s) => s.setMode);
  const setScheme = useTheme((s) => s.setScheme);
  // Reactive, so the dots follow an OS light/dark flip while mode is "system".
  const dark = useIsDark();

  return (
    <div className="space-y-3 px-2 py-2">
      <div className="text-caption font-semibold uppercase tracking-wider text-muted-foreground">
        Appearance
      </div>
      <ToggleGroup
        type="single"
        value={mode}
        // Radix sends "" when the selected item is clicked again: keep it.
        onValueChange={(v) => v && setMode(v as Mode)}
        aria-label="Theme"
        className="grid w-full grid-cols-3"
      >
        {MODES.map(([m, Icon, label]) => (
          <ToggleGroupItem key={m} value={m} className="px-1">
            <Icon className="size-3.5" />
            {label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <div>
        <div className="mb-1.5 text-xs font-medium text-muted-foreground">
          Accent
        </div>
        <div className="flex gap-2">
          {SCHEMES.map(({ id, label }) => (
            <AccentSwatch
              key={id}
              label={label}
              color={schemeAccent(id, dark)}
              selected={scheme === id}
              onSelect={() => setScheme(id)}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
