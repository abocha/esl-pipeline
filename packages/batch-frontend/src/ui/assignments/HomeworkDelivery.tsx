import { ArrowUpRight, CalendarDays, Copy } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { copyTextToClipboard } from '../../utils/clipboard';
import { ProductButton } from '../system/ProductButton';
import './HomeworkDelivery.css';

/** What happened to shared homework, and the way back to the lesson it belongs to. */
export function HomeworkDelivery({
  url,
  title,
  note,
  studentName,
  lessonPath,
  outdated = false,
  cancelEnabled = false,
  cancelling = false,
  cancelWarning,
  onCancel,
}: {
  /** Absent while the student page is still being published. */
  url?: string | null;
  title: string;
  note?: string;
  studentName?: string | null;
  lessonPath?: string;
  /** The link opens an earlier version than the one under review. */
  outdated?: boolean;
  cancelEnabled?: boolean;
  cancelling?: boolean;
  /** Names what cancelling costs, because it cannot be undone. */
  cancelWarning?: string;
  onCancel?: () => void;
}) {
  const [copied, setCopied] = useState<boolean | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const publishing = !url;
  useEffect(() => {
    // Share has just left the page, and its focus with it.
    if (publishing && document.activeElement === document.body)
      heading.current?.focus({ preventScroll: true });
  }, [publishing]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new link has not been copied yet.
  useEffect(() => setCopied(null), [url]);

  return (
    <section className="homework-delivery" aria-busy={publishing || undefined}>
      <div role="status">
        <h3 ref={heading} tabIndex={-1}>
          {title}
        </h3>
        {note ? <p>{note}</p> : null}
      </div>
      {url ? (
        <div className="homework-delivery__link">
          <span className="homework-delivery__url">{url}</span>
          <ProductButton
            variant={outdated ? 'secondary' : 'primary'}
            icon={<Copy size={16} />}
            onClick={() => void copyTextToClipboard(url).then(setCopied)}
          >
            Copy link
          </ProductButton>
          <a
            className="product-button product-button--secondary"
            href={url}
            target="_blank"
            rel="noreferrer"
          >
            {studentName ? `Open ${studentName}’s page` : 'Open student page'}
            <ArrowUpRight size={16} aria-hidden="true" />
          </a>
          <span role="status" className="homework-delivery__copied">
            {copied === null
              ? null
              : copied
                ? 'Link copied'
                : 'Could not copy. Select the link above.'}
          </span>
        </div>
      ) : null}
      <HomeworkNextSteps lessonPath={lessonPath}>
        {publishing && onCancel ? (
          <ProductButton
            className="homework-delivery__cancel"
            variant="quiet"
            onClick={() => {
              if (globalThis.confirm(cancelWarning)) onCancel();
            }}
            disabled={!cancelEnabled}
            busy={cancelling}
          >
            {cancelling ? 'Cancelling…' : 'Cancel sharing'}
          </ProductButton>
        ) : null}
      </HomeworkNextSteps>
    </section>
  );
}

export function HomeworkNextSteps({
  lessonPath,
  children,
}: {
  lessonPath?: string;
  children?: ReactNode;
}) {
  return (
    <div className="homework-delivery__next">
      <Link className="product-button product-button--quiet" to="/day">
        <CalendarDays size={16} aria-hidden="true" />
        Back to Your day
      </Link>
      {lessonPath ? (
        <Link className="product-button product-button--quiet" to={lessonPath}>
          Open lesson
        </Link>
      ) : null}
      {children}
    </div>
  );
}
