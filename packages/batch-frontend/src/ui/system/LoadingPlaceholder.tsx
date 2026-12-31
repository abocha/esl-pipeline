import type { ReactNode } from 'react';

import './LoadingPlaceholder.css';

type RowKind = 'rows' | 'lines' | 'roster' | 'form' | 'inline' | RecordKind;
/** Rows that match a real list: a tile, two lines of text and what sits at the end of the row. */
type RecordKind = 'lessons' | 'agenda' | 'work' | 'materials' | 'entries';

const recordKinds: ReadonlySet<string> = new Set<RecordKind>([
  'lessons',
  'agenda',
  'work',
  'materials',
  'entries',
]);

function Rows({ kind, count }: { kind: RowKind; count: number }) {
  const record = recordKinds.has(kind);
  return Array.from({ length: count }, (_, index) => (
    <div
      className={`loading-placeholder__row${record ? ' loading-placeholder__row--record' : ''}`}
      key={index}
    >
      <span />
      <span />
      {record && (
        <>
          <i className="loading-placeholder__tile" />
          <i className="loading-placeholder__end" />
        </>
      )}
    </div>
  ));
}

export function LoadingPlaceholder({
  label,
  kind = 'rows',
  count = 3,
}: {
  label: string;
  kind?: RowKind;
  count?: number;
}) {
  return (
    <div
      className={`loading-placeholder loading-placeholder--${kind}`}
      role="status"
      aria-label={label}
    >
      <span className="loading-placeholder__label">{label}</span>
      {kind === 'materials' && <Bars className="page-loading__filters" count={4} />}
      <div className="loading-placeholder__shapes" aria-hidden="true">
        <Rows kind={kind} count={count} />
      </div>
    </div>
  );
}

const pageTitles = {
  overview: 'Overview',
  learning: 'Learning',
  history: 'History',
  schedule: 'Schedule',
  billing: 'Billing',
  materials: 'Materials',
  day: 'Your day',
  assignments: 'Assignments',
  students: 'Students',
  business: 'Business',
} as const;
type LoadingPage = keyof typeof pageTitles;

function Bars({ className, count }: { className: string; count: number }) {
  return (
    <div className={className} aria-hidden="true">
      {Array.from({ length: count }, (_, index) => (
        <span key={index} />
      ))}
    </div>
  );
}

/** One titled list of a page: its heading, the control beside it and its rows. */
function Section({
  kind,
  count,
  aside = false,
  className = '',
  children,
}: {
  kind: RowKind;
  count: number;
  aside?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={`page-loading__section ${className}`} aria-hidden="true">
      <div className="page-loading__section-heading">
        <span />
        {aside && <span />}
      </div>
      {children}
      <div className={`loading-placeholder--${kind}`}>
        <Rows kind={kind} count={count} />
      </div>
    </div>
  );
}

// Each shape follows the loaded page, wide panes included, so nothing jumps when data arrives.
const pageBodies: Partial<Record<LoadingPage, ReactNode>> = {
  billing: (
    <>
      <div className="page-loading__credit" aria-hidden="true">
        <Bars className="page-loading__credit-balance" count={3} />
        <span />
        <Bars className="page-loading__credit-links" count={2} />
      </div>
      <Section kind="entries" count={5} aside />
    </>
  ),
  schedule: (
    <>
      <Bars className="page-loading__calendar" count={2} />
      <Section kind="lessons" count={1} />
      <Section kind="lessons" count={2} />
      <Section kind="lessons" count={5} className="page-loading__recent" />
    </>
  ),
  learning: (
    <>
      <Section kind="lines" count={2}>
        <Bars className="page-loading__leads" count={2} />
        <Bars className="page-loading__card" count={2} />
      </Section>
      <Section kind="lines" count={4} aside>
        <Bars className="page-loading__links" count={3} />
        <Bars className="page-loading__card" count={2} />
      </Section>
    </>
  ),
  overview: (
    <>
      <div className="page-loading__story" aria-hidden="true">
        <span />
        <span />
        <Bars className="page-loading__focus" count={3} />
        <Bars className="page-loading__pair" count={2} />
      </div>
      <Bars className="page-loading__glance" count={6} />
      <Section kind="rows" count={1} aside className="page-loading__work">
        <Bars className="page-loading__card" count={2} />
      </Section>
      <Section kind="lines" count={3} aside className="page-loading__activity" />
    </>
  ),
  day: (
    <>
      <Section kind="work" count={1} aside />
      <Section kind="agenda" count={3} aside />
    </>
  ),
};

const pageRows: Partial<Record<LoadingPage, RowKind>> = {
  assignments: 'work',
  materials: 'materials',
};

export function PageLoading({ page, label }: { page?: LoadingPage; label?: string }) {
  const title = page && pageTitles[page];
  const status = label ?? (title ? `Loading ${title}` : 'Loading workspace');
  const body = page && pageBodies[page];
  return (
    <section className={`page-loading${page ? ` page-loading--${page}` : ''}`}>
      {title && (
        <header className="page-loading__heading">
          <h2>{title}</h2>
          <span className="page-loading__action" aria-hidden="true" />
        </header>
      )}
      {page === 'learning' || page === 'assignments' || page === 'history' ? (
        <Bars className="page-loading__toolbar" count={2} />
      ) : null}
      {body ? (
        <div className="page-loading__body" role="status" aria-label={status}>
          <span className="loading-placeholder__label">{status}</span>
          {body}
        </div>
      ) : (
        <LoadingPlaceholder label={status} kind={page && pageRows[page]} />
      )}
    </section>
  );
}

/** Business keeps its own heading and tabs in view while the overview's numbers load. */
export function BusinessOverviewLoading() {
  return (
    <div
      className="page-loading page-loading--business-overview"
      role="status"
      aria-label="Loading business overview"
    >
      <span className="loading-placeholder__label">Loading business overview</span>
      <Bars className="page-loading__month" count={1} />
      <div className="page-loading__facts" aria-hidden="true">
        <Rows kind="lines" count={4} />
      </div>
      <div className="page-loading__lists">
        <Section kind="lines" count={2} />
        <Section kind="lines" count={3} />
      </div>
    </div>
  );
}
