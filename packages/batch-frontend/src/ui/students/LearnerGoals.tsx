import { ChevronRight } from 'lucide-react';

import './LearnerGoals.css';

const FIRST_SHOWN = 3;

/** A long list opens with its first goals; the rest unfold in place, word for word. */
export function LearnerGoals({ goals }: { goals: string[] }) {
  // One goal more than the short list costs less room than the control that would hide it.
  const shown = goals.length > FIRST_SHOWN + 1 ? FIRST_SHOWN : goals.length;
  const rest = goals.slice(shown);
  const items = (part: string[]) => (
    <ul>
      {part.map((goal, index) => (
        <li key={`${index}-${goal}`}>{goal}</li>
      ))}
    </ul>
  );
  return (
    <div className="learner-goals">
      {items(goals.slice(0, shown))}
      {rest.length > 0 && (
        <details>
          <summary>
            <ChevronRight size={16} aria-hidden="true" />
            {rest.length} more goals
          </summary>
          {items(rest)}
        </details>
      )}
    </div>
  );
}
