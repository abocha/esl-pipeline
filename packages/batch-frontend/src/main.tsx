import './configure-zod';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';

import { ThemeProvider } from './context/ThemeContext';
import './index.css';

import { StudentPortal } from './ui/StudentPortal';
import { portalData } from './ui/studentPortalData';

// Must finish before the router starts loading data. Production builds drop this branch.
const sandbox = import.meta.env.DEV
  ? await import('./dev/offline/install').then((module) => module.installSandbox())
  : null;

const portalRoute = {
  element: <StudentPortal />,
  ...portalData,
  hydrateFallbackElement: (
    <main className="student-portal" role="status">
      <header>
        <strong>ESL Pipeline</strong>
      </header>
      <div className="sp-loading" />
      <div className="sp-placeholder" aria-hidden="true" />
      <div className="sp-placeholder" aria-hidden="true" />
    </main>
  ),
};
const router = createBrowserRouter([
  { path: '/portal', ...portalRoute },
  { path: '/portal/lessons/:lessonId', ...portalRoute },
  ...(sandbox?.routes ?? []),
  {
    path: '*',
    // Keep teacher screens and authentication out of the learner's initial download.
    lazy: async () => {
      const [{ AuthProvider }, { App }] = await Promise.all([
        import('./context/AuthContext'),
        import('./ui/App'),
      ]);
      return {
        element: (
          <AuthProvider>
            <App />
          </AuthProvider>
        ),
      };
    },
    hydrateFallbackElement: <div role="status">ESL Pipeline…</div>,
  },
]);

ReactDOM.createRoot(document.querySelector('#root') as HTMLElement).render(
  <React.StrictMode>
    <ThemeProvider>
      <RouterProvider router={router} />
      {sandbox?.Panel && <sandbox.Panel />}
    </ThemeProvider>
  </React.StrictMode>,
);
