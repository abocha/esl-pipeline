import { useEffect, useRef, useState } from 'react';

import { studentMatchRank, studentSearchKey } from '@esl-pipeline/contracts';

import { LoadingPlaceholder } from '../../system/LoadingPlaceholder';
import { ProductButton } from '../../system/ProductButton';
import type { StudentStepProps } from '../assignment-step-props';

export function StudentStep({
  children,
  students,
  selectedStudentId,
  selectionLocked = false,
  loading = false,
  error,
  onSelect,
  onContinue,
}: StudentStepProps) {
  const [isChangingStudent, setIsChangingStudent] = useState(false);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const optionRef = useRef<HTMLButtonElement>(null);
  const changeStudentRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const selectedStudent = students.find((student) => student.id === selectedStudentId) ?? null;
  const showSelector = !selectedStudent || isChangingStudent;

  const focusOption = selectedStudent ?? students[0];
  const searchable = students.length > 6;
  const filter = searchable ? studentSearchKey(query) : '';
  const matches = filter
    ? students.filter((student) => Number.isFinite(studentMatchRank(student, filter)))
    : students;

  useEffect(() => {
    if (!isChangingStudent && !restoreFocus.current) return;
    restoreFocus.current = false;
    const target = showSelector
      ? (searchRef.current ?? optionRef.current)
      : changeStudentRef.current;
    target?.focus();
  }, [isChangingStudent, showSelector]);

  const handleStudentChange = (studentId: string) => {
    setQuery('');
    restoreFocus.current = true;
    setIsChangingStudent(false);
    onSelect(studentId);
  };

  if (loading) {
    return (
      <div className="assignment-step assignment-step--student">
        <div className="assignment-student-choice">
          <LoadingPlaceholder label="Loading learners" kind="form" count={1} />
        </div>
      </div>
    );
  }

  return (
    <div className="assignment-step assignment-step--student">
      {children}
      {showSelector ? (
        <section
          className="assignment-student-choice assignment-student-choice--open"
          aria-labelledby="assignment-student-heading"
        >
          <div className="assignment-student-choice__header">
            <h3 id="assignment-student-heading">Choose learner</h3>
            {selectedStudent && (
              <button
                type="button"
                className="product-button product-button--quiet assignment-student-choice__clear"
                disabled={selectionLocked}
                onClick={() => handleStudentChange('')}
              >
                Clear {selectedStudent.name}
              </button>
            )}
          </div>
          {searchable && (
            <input
              type="search"
              id="assignment-learner-search"
              ref={searchRef}
              aria-label="Search learners"
              placeholder="Search by name or alias"
              disabled={selectionLocked}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                event.preventDefault();
                const onlyMatch = matches.length === 1 ? matches[0] : null;
                if (onlyMatch) handleStudentChange(onlyMatch.id);
              }}
            />
          )}
          {matches.length ? (
            <div className="assignment-student-choice__list">
              {matches.map((student) => (
                <button
                  key={student.id}
                  className="assignment-student-choice__option"
                  type="button"
                  ref={student === focusOption ? optionRef : null}
                  aria-pressed={student === selectedStudent}
                  disabled={selectionLocked}
                  onClick={() => handleStudentChange(student.id)}
                >
                  <span className="assignment-choice-summary__avatar" aria-hidden="true">
                    {student.name.trim().charAt(0).toUpperCase()}
                  </span>
                  {student.name}
                  {student === selectedStudent && <span aria-hidden="true">✓</span>}
                </button>
              ))}
            </div>
          ) : (
            <p role="status">{filter ? 'No matching learners' : 'No learners available'}</p>
          )}
          {error ? <p className="assignment-source-pane__error">{error}</p> : null}
        </section>
      ) : (
        <section
          className="assignment-student-choice assignment-choice-summary"
          aria-labelledby="assignment-student-heading"
        >
          <div className="assignment-choice-summary__identity">
            <span className="assignment-choice-summary__avatar" aria-hidden="true">
              {selectedStudent.name.trim().charAt(0).toUpperCase()}
            </span>
            <div>
              <h3 id="assignment-student-heading">{selectedStudent.name}</h3>
              <p>Selected for this assignment</p>
            </div>
          </div>
          <button
            ref={changeStudentRef}
            type="button"
            className="product-button product-button--quiet"
            disabled={selectionLocked}
            aria-label="Change student"
            onClick={() => setIsChangingStudent(true)}
          >
            Change
          </button>
          {error ? <p className="assignment-source-pane__error">{error}</p> : null}
        </section>
      )}
      <ProductButton
        type="button"
        busy={selectionLocked}
        disabled={showSelector}
        onClick={onContinue}
      >
        {selectionLocked ? 'Starting…' : 'Continue'}
      </ProductButton>
    </div>
  );
}
