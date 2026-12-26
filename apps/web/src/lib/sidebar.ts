import { useEffect, useState } from 'react';

const STORAGE_KEY = 'pm-sidebar';
/** Tailwind's `md` breakpoint: below it the sidebar is a drawer instead of a column. */
const DESKTOP = '(min-width: 48rem)';

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'collapsed';
  } catch {
    // Storage can be unavailable (private mode, blocked site data).
    return false;
  }
}

/**
 * Desktop: expanded or collapsed to icons, remembered per browser.
 * Mobile: a drawer that always starts closed.
 */
export function useSidebar() {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [drawerOpen, setDrawerOpen] = useState(false);

  // A drawer left open while the window grows would keep the page blocked behind it.
  useEffect(() => {
    const mq = window.matchMedia(DESKTOP);
    const close = () => setDrawerOpen(false);
    mq.addEventListener('change', close);
    return () => mq.removeEventListener('change', close);
  }, []);

  const toggleCollapsed = () => {
    const next = !collapsed;
    try {
      localStorage.setItem(STORAGE_KEY, next ? 'collapsed' : 'expanded');
    } catch {
      // Not remembered, but still applied for this visit.
    }
    setCollapsed(next);
  };

  return { collapsed, toggleCollapsed, drawerOpen, setDrawerOpen };
}
