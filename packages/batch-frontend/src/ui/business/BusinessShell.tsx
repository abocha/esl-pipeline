import React from 'react';
import { NavLink, Outlet } from 'react-router-dom';

import { useStudioV2 } from '../studio-v2/StudioV2Context';
import './BusinessDashboard.css';

// Lessons are worked on in Your day; Business keeps money, the calendar and workspace defaults.
const studioTabs = [
  ['overview', 'Overview'],
  ['calendar', 'Calendar & booking'],
  ['settings', 'Settings'],
];
const legacyTabs = [
  ['schedule', 'My Schedule'],
  ['stats', 'Stats'],
  ['settings', 'Settings'],
];
export const BusinessShell: React.FC = () => {
  const tabs = useStudioV2() ? studioTabs : legacyTabs;
  return (
    <section className="business-dashboard-page">
      <header className="business-dashboard-header">
        <div>
          <h1>Business</h1>
        </div>
        <nav className="business-dashboard-tabs" aria-label="Business">
          {tabs.map(([path, label]) => (
            <NavLink
              key={path}
              to={`/business/${path}`}
              className={({ isActive }) =>
                isActive ? 'business-dashboard-tab active' : 'business-dashboard-tab'
              }
            >
              {label}
            </NavLink>
          ))}
        </nav>
      </header>
      <Outlet />
    </section>
  );
};
