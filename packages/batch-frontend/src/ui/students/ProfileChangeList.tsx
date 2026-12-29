import { ChevronRight } from 'lucide-react';

import { ProductButton } from '../system/ProductButton';
import { describeLineChanges, type ProfileLineChange } from './profile-changes';
import type { ProfileDraftDiffItem } from './StudentProfileUi.logic';
import './ProfileChangeList.css';

const CHANGE_LABELS = { added: 'Added', reworded: 'Reworded', removed: 'Removed' };

/** What a draft changes in the current profile, one field after another, at reading width. */
export function ProfileChangeList({
  items,
  busy = false,
  onEdit,
}: {
  items: ProfileDraftDiffItem[];
  busy?: boolean;
  onEdit?: (key: ProfileDraftDiffItem['key']) => void;
}) {
  return (
    <div className="profile-changes">
      {items.map((item) => (
        <section key={item.key} className="profile-changes-field">
          <header>
            <h3>{item.label}</h3>
            {!item.before && <span>Empty until now</span>}
            {!item.after && <span>Will be empty</span>}
            {onEdit && (
              <ProductButton
                type="button"
                variant="quiet"
                aria-label={`Edit ${item.label}`}
                disabled={busy}
                onClick={() => onEdit(item.key)}
              >
                Edit
              </ProductButton>
            )}
          </header>
          <FieldChanges item={item} />
        </section>
      ))}
    </div>
  );
}

function FieldChanges({ item }: { item: ProfileDraftDiffItem }) {
  if (item.key === 'overallLevel' && item.before && item.after)
    return (
      <p className="profile-changes-level">
        <del>{item.before}</del> <span aria-hidden="true">→</span> <ins>{item.after}</ins>
      </p>
    );
  const { changes, unchanged } = describeLineChanges(item);
  return (
    <>
      {changes.length ? (
        <ul>
          {changes.map((change, index) => (
            <li key={`${change.kind}-${index}`} data-change={change.kind}>
              <strong>{CHANGE_LABELS[change.kind]}</strong>
              <p>
                <ChangedText change={change} />
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="profile-changes-note">Same entries in a different order.</p>
      )}
      {unchanged.length > 0 && (
        <details open={!changes.length}>
          <summary>
            <ChevronRight size={16} aria-hidden="true" />
            {unchanged.length} unchanged
          </summary>
          <ul>
            {unchanged.map((text, index) => (
              <li key={`${text}-${index}`}>
                <p>{text}</p>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function ChangedText({ change }: { change: ProfileLineChange }) {
  if (change.kind !== 'reworded') return change.text;
  return change.words.map((part, index) =>
    'kept' in part ? (
      <span key={index}>{part.kept}</span>
    ) : (
      <span key={index}>
        <MarkedWords tag="del" text={part.removed} />
        <MarkedWords tag="ins" text={part.added} />
      </span>
    ),
  );
}

/** The space before a change stays outside its mark. */
function MarkedWords({ tag: Tag, text }: { tag: 'del' | 'ins'; text: string }) {
  if (!text) return null;
  return (
    <>
      {text.startsWith(' ') && ' '}
      <Tag>{text.trimStart()}</Tag>
    </>
  );
}
