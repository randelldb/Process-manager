import { createBrowserRouter, Navigate } from 'react-router';
import { AppLayout } from '@/components/app-layout';
import { RequireAuth } from '@/components/require-auth';
import { AssistantPage } from '@/pages/assistant';
import { InboxPage } from '@/pages/inbox';
import { LoginPage } from '@/pages/login';
import { ProcessEditorPage, ProcessesPage } from '@/pages/processes';
import { RouterPage } from '@/pages/router';
import { RunDetailPage } from '@/pages/run-detail';
import { RunsPage } from '@/pages/runs';
import { ScriptEditorPage, ScriptsPage } from '@/pages/scripts';
import { SettingsPage } from '@/pages/settings';
import { SkillEditorPage, SkillsPage } from '@/pages/skills';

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
      { path: 'processes/new', element: <ProcessEditorPage key="new" /> },
      { path: 'processes/:id', element: <ProcessEditorPage /> },
      { path: 'skills', element: <SkillsPage /> },
      { path: 'skills/new', element: <SkillEditorPage key="new" /> },
      { path: 'skills/:name', element: <SkillEditorPage /> },
      { path: 'scripts', element: <ScriptsPage /> },
      { path: 'scripts/new', element: <ScriptEditorPage key="new" /> },
      { path: 'scripts/:scope/:name', element: <ScriptEditorPage /> },
      { path: 'runs', element: <RunsPage /> },
      { path: 'runs/:id', element: <RunDetailPage /> },
      { path: 'inbox', element: <InboxPage /> },
      { path: 'router', element: <RouterPage /> },
      { path: 'assistant', element: <AssistantPage /> },
      { path: 'assistant/:sessionId', element: <AssistantPage /> },
      { path: 'settings', element: <SettingsPage /> },
      { path: '*', element: <Navigate to="/processes" replace /> },
    ],
  },
]);
