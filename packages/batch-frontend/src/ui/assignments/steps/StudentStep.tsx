import { useEffect, useRef, useState } from 'react';

import { LoadingPlaceholder } from '../../system/LoadingPlaceholder';
import type { StudentStepProps } from '../assignment-step-props';

export function StudentStep({
  children,
  students,
  selectedStudentId,
  selectionLocked = false,
  loading = false,
  error,
  onSelect,
}: StudentStepProps) {
  const [isChangingStudent, setIsChangingStudent] = useState(false);
  const studentSelectRef = useRef<HTMLSelectElement>(null);
  const changeStudentRef = useRef<HTMLButtonElement>(null);
  const returnFocusToSummary = useRef(false);
  const selectedStudent = students.find((student) => student.id === selectedStudentId) ?? null;
  const showSelector = !selectedStudent || isChangingStudent;

  useEffect(() => {
    if (isChangingStudent) {
      studentSelectRef.current?.focus();
    } else if (!showSelector && returnFocusToSummary.current) {
      returnFocusToSummary.current = false;
      changeStudentRef.current?.focus();
    }
  }, [isChangingStudent, showSelector]);

  const handleStudentChange = (studentId: string) => {
    if (students.some((student) => student.id === studentId)) {
      returnFocusToSummary.current = document.activeElement === studentSelectRef.current;
      setIsChangingStudent(false);
    }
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
          <div className="assignment-student-choice__copy">
            <h3 id="assignment-student-heading">Choose learner</h3>
          </div>
          <select
            ref={studentSelectRef}
            aria-label="Choose learner"
            value={selectedStudentId}
            disabled={selectionLocked}
            onChange={(event) => handleStudentChange(event.target.value)}
          >
            <option value="">Select…</option>
            {students.map((student) => (
              <option key={student.id} value={student.id}>
                {student.name}
              </option>
            ))}
          </select>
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
    </div>
  );
}
