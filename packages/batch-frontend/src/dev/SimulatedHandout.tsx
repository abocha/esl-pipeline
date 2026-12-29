import { useEffect } from 'react';

import { renderSandboxHandout } from './sandbox-handout';
import { loadSandboxHandout } from './sandbox-handout-store';

/** Stands in for the public handout page a real share would publish. */
export default function SimulatedHandout({ id }: { id: string }) {
  const assignment = loadSandboxHandout(id);
  useEffect(() => {
    if (assignment) document.title = assignment.metadata.title;
  }, [assignment]);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100dvh' }}>
      <p
        role="note"
        style={{ margin: 0, padding: '8px 16px', background: '#1d2935', color: '#fff' }}
      >
        Mock data · Simulated student link. It opens only in this browser.
      </p>
      {assignment ? (
        <iframe
          title={assignment.metadata.title}
          srcDoc={renderSandboxHandout(assignment)}
          style={{ flex: 1, border: 0 }}
        />
      ) : (
        <p role="alert" style={{ padding: 16 }}>
          This simulated handout is no longer stored in this browser.
        </p>
      )}
    </div>
  );
}
