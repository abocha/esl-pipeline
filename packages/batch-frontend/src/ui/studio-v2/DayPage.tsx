import { Plus } from 'lucide-react';
import { useState } from 'react';

import { BusinessSchedulePage } from '../business/BusinessSchedulePage';
import { ProductButton } from '../system/ProductButton';
import { ContinueAssignments } from './ContinueAssignments';
import '../business/BusinessDashboard.css';
import './DayPage.css';

export default function DayPage() {
  const [scheduling, setScheduling] = useState(false);
  return (
    <section className="business-dashboard-page studio-v2-day">
      <header className="business-dashboard-header">
        <h1>Your day</h1>
        <ProductButton type="button" icon={<Plus />} onClick={() => setScheduling(true)}>
          Schedule lesson
        </ProductButton>
      </header>
      <BusinessSchedulePage
        scheduling={scheduling}
        onSchedulingClose={() => setScheduling(false)}
      />
      <ContinueAssignments />
    </section>
  );
}
