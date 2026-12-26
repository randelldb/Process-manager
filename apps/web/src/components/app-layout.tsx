import { useQueryClient } from '@tanstack/react-query';
import {
  Bot,
  FileCode2,
  Inbox,
  Split,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Settings,
  Sparkles,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { NavLink, Outlet, useNavigate } from 'react-router';
import { ThemeToggle } from '@/components/theme-toggle';
import { Button } from '@/components/ui/button';
import { Dialog, DialogOverlay, DialogPortal, DialogTitle } from '@/components/ui/dialog';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useOpenHumanRequests } from '@/lib/human';
import { useSidebar } from '@/lib/sidebar';
import { cn } from '@/lib/utils';

type NavItem = { to: string; label: string; icon: LucideIcon; badge?: number };

export function AppLayout() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const open = useOpenHumanRequests();
  const openCount = open.data?.length ?? 0;
  const { collapsed, toggleCollapsed, drawerOpen, setDrawerOpen } = useSidebar();

  const nav: NavItem[] = [
    { to: '/processes', label: 'Processes', icon: Workflow },
    { to: '/skills', label: 'Skills', icon: Sparkles },
    { to: '/scripts', label: 'Scripts', icon: FileCode2 },
    { to: '/runs', label: 'Runs', icon: Play },
    { to: '/inbox', label: 'Inbox', icon: Inbox, badge: openCount },
    { to: '/router', label: 'Router', icon: Split },
    { to: '/assistant', label: 'Assistant', icon: Bot },
    { to: '/settings', label: 'Settings', icon: Settings },
  ];

  async function logout() {
    await api.post('/auth/logout');
    queryClient.setQueryData(['me'], null);
    queryClient.clear();
    navigate('/login');
  }

  const sidebar = { nav, username: user?.username, onLogout: logout };

  return (
    <div className="flex min-h-svh">
      <aside
        id="sidebar"
        className={cn(
          'hidden shrink-0 flex-col border-r bg-sidebar text-sidebar-foreground transition-[width] duration-200 motion-reduce:transition-none md:flex',
          collapsed ? 'w-14' : 'w-56',
        )}
      >
        {collapsed ? null : (
          <div className="truncate px-4 pt-4 text-sm font-semibold tracking-tight">
            Process Manager
          </div>
        )}
        <SidebarContent {...sidebar} collapsed={collapsed} />
      </aside>

      <Dialog open={drawerOpen} onOpenChange={setDrawerOpen}>
        <DialogPortal>
          <DialogOverlay className="md:hidden" />
          <DialogPrimitive.Content
            aria-describedby={undefined}
            className="fixed inset-y-0 left-0 z-50 flex w-64 max-w-[80vw] flex-col overflow-y-auto border-r bg-sidebar text-sidebar-foreground shadow-lg duration-200 outline-none data-[state=closed]:animate-out data-[state=closed]:slide-out-to-left data-[state=open]:animate-in data-[state=open]:slide-in-from-left md:hidden"
          >
            <DialogTitle className="px-4 pt-4 text-sm leading-normal tracking-tight">
              Process Manager
            </DialogTitle>
            <SidebarContent {...sidebar} onNavigate={() => setDrawerOpen(false)} />
          </DialogPrimitive.Content>
        </DialogPortal>
      </Dialog>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-10 flex h-12 shrink-0 items-center justify-between border-b bg-background/95 px-4 backdrop-blur md:pl-2">
          <Button
            variant="ghost"
            size="icon"
            className="relative -ml-2 md:hidden"
            onClick={() => setDrawerOpen(true)}
            aria-label={openCount ? `Open menu, ${openCount} open in inbox` : 'Open menu'}
            aria-haspopup="dialog"
            aria-expanded={drawerOpen}
          >
            <Menu className="size-4" />
            {openCount ? (
              <span className="absolute top-1.5 right-1.5 size-2 rounded-full bg-destructive" />
            ) : null}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="hidden md:inline-flex"
            onClick={toggleCollapsed}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-controls="sidebar"
            aria-expanded={!collapsed}
          >
            {collapsed ? (
              <PanelLeftOpen className="size-4" />
            ) : (
              <PanelLeftClose className="size-4" />
            )}
          </Button>
          <ThemeToggle />
        </header>
        <main className="min-w-0 flex-1 overflow-auto">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

/** Navigation and account row, shared by the desktop column and the mobile drawer. */
function SidebarContent({
  nav,
  username,
  onLogout,
  onNavigate,
  collapsed = false,
}: {
  nav: NavItem[];
  username?: string;
  onLogout: () => void;
  onNavigate?: () => void;
  collapsed?: boolean;
}) {
  return (
    <>
      <nav className={cn('flex flex-1 flex-col gap-0.5 px-2', collapsed ? 'pt-2' : 'pt-4')}>
        {nav.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            onClick={onNavigate}
            title={collapsed ? item.label : undefined}
            className={({ isActive }) =>
              cn(
                'relative flex items-center gap-2 rounded-md px-2 py-2.5 text-sm hover:bg-sidebar-accent md:py-1.5',
                collapsed && 'justify-center md:py-2',
                isActive && 'bg-sidebar-accent font-medium text-sidebar-accent-foreground',
              )
            }
          >
            <item.icon className="size-4 shrink-0" />
            <span className={collapsed ? 'sr-only' : 'flex-1 truncate'}>{item.label}</span>
            {item.badge ? (
              <span
                className={cn(
                  'rounded-full bg-destructive font-medium text-white',
                  collapsed ? 'absolute top-0 right-0 px-1 text-[10px]' : 'px-1.5 text-xs',
                )}
              >
                {item.badge}
              </span>
            ) : null}
          </NavLink>
        ))}
      </nav>
      <div
        className={cn(
          'flex items-center border-t py-3 text-xs text-muted-foreground',
          collapsed ? 'justify-center' : 'justify-between px-3',
        )}
      >
        {collapsed ? null : <span className="truncate">{username}</span>}
        <Button
          variant="ghost"
          size="icon"
          onClick={onLogout}
          aria-label="Log out"
          title={collapsed ? 'Log out' : undefined}
        >
          <LogOut className="size-4" />
        </Button>
      </div>
    </>
  );
}
