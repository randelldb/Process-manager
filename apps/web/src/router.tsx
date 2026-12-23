import { createBrowserRouter, Navigate } from 'react-router';
import { AppLayout } from '@/components/app-layout';
import { RequireAuth } from '@/components/require-auth';
import { AssistantPage } from '@/pages/assistant';
import { InboxPage } from '@/pages/inbox';
import { LoginPage } from '@/pages/login';
import { ProcessesPage } from '@/pages/processes';
import { RunsPage } from '@/pages/runs';
import { ScriptsPage } from '@/pages/scripts';
import { SettingsPage } from '@/pages/settings';
import { SkillsPage } from '@/pages/skills';

export const router = createBrowserRouter([
  { path: '/login', element: <LoginPage /> },
  {
    element: (
      <RequireAuth>
        <AppLayout />
      </RequireAuth>
    ),
    children: [
      { index: true, element: <Navigate to="/processes" replace /> },
      { path: 'processes', element: <ProcessesPage /> },
      { path: 'skills', element: <SkillsPage /> },
      { path: 'scripts', element: <ScriptsPage /> },
      { path: 'runs', element: <RunsPage /> },
      { path: 'inbox', element: <InboxPage /> },
      { path: 'assistant', element: <AssistantPage /> },
      { path: 'settings', element: <SettingsPage /> },
      { path: '*', element: <Navigate to="/processes" replace /> },
    ],
  },
]);
