import { useQueryClient } from '@tanstack/react-query';
import {
  Bot,
  FileCode2,
  Inbox,
  Split,
  LogOut,
  Play,
  Settings,
  Sparkles,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { NavLink, Outlet, useNavigate } from 'react-router';
import { ThemeToggle } from '@/components/theme-toggle';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useOpenHumanRequests } from '@/lib/human';
import { cn } from '@/lib/utils';

type NavItem = { to: string; label: string; icon: LucideIcon; badge?: number };

export function AppLayout() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const open = useOpenHumanRequests();
  const openCount = open.data?.length ?? 0;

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

  return (
    <div className="flex min-h-svh">
      <aside className="flex w-56 shrink-0 flex-col border-r bg-sidebar text-sidebar-foreground">
        <div className="px-4 py-4 text-sm font-semibold tracking-tight">Process Manager</div>
        <nav className="flex flex-1 flex-col gap-0.5 px-2">
          {nav.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) =>
                cn(
                  'flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-sidebar-accent',
                  isActive && 'bg-sidebar-accent font-medium text-sidebar-accent-foreground',
                )
              }
            >
              <item.icon className="size-4" />
              <span className="flex-1">{item.label}</span>
              {item.badge ? (
                <span className="rounded-full bg-destructive px-1.5 text-xs font-medium text-white">
                  {item.badge}
                </span>
              ) : null}
            </NavLink>
          ))}
        </nav>
        <div className="flex items-center justify-between border-t px-3 py-3 text-xs text-muted-foreground">
          <span className="truncate">{user?.username}</span>
          <Button variant="ghost" size="icon" onClick={logout} aria-label="Log out">
            <LogOut className="size-4" />
          </Button>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-10 flex h-12 shrink-0 items-center justify-end border-b bg-background/95 px-4 backdrop-blur">
          <ThemeToggle />
        </header>
        <main className="min-w-0 flex-1 overflow-auto">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
