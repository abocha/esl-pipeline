import { ExternalLink } from 'lucide-react';
import { type MouseEvent, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import type { StudentLessonDto } from '@esl-pipeline/contracts';

import apiClient, { buildApiProxyPath } from '../../utils/api-client';
import { MaterialIcon } from '../MaterialIcon';
import { categoryNames, materialSource } from '../materialLibrary';
import type { StudentMaterial } from '../studentPortalData';
import { LoadingPlaceholder } from '../system/LoadingPlaceholder';

const categories = categoryNames(true);

/** The materials linked to this exact lesson. Links are edited in the student's library. */
export function LessonMaterials({
  lesson,
  onLeave,
}: {
  lesson: StudentLessonDto;
  onLeave: (event: MouseEvent) => void;
}) {
  const studentPath = '/students/' + encodeURIComponent(lesson.studentId) + '/materials';
  const sectionRef = useRef<HTMLElement>(null);
  const [materials, setMaterials] = useState<StudentMaterial[]>();
  const [status, setStatus] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  useEffect(() => {
    if (status !== 'loading') return;
    const controller = new AbortController();
    apiClient
      .get<{ materials: StudentMaterial[] }>(buildApiProxyPath(studentPath), {
        signal: controller.signal,
      })
      .then(({ data }) => {
        setMaterials(data.materials.filter((m) => m.lessonIds.includes(lesson.id)));
        setStatus('ready');
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus('unavailable');
      });
    return () => controller.abort();
  }, [studentPath, lesson.id, status]);
  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      className="lesson-panel__section"
      aria-label="Materials"
    >
      <header>
        <h3>Materials</h3>
        {status === 'ready' && !materials?.length ? <span>None linked</span> : null}
      </header>
      {status === 'loading' ? <LoadingPlaceholder label="Loading materials" count={1} /> : null}
      {status === 'unavailable' ? (
        <p className="lesson-panel__error" role="alert">
          Materials could not be loaded.
        </p>
      ) : null}
      {status === 'ready' && materials?.length ? (
        <ul className="lesson-panel__materials">
          {materials.map((m) => (
            <li key={m.id}>
              <MaterialIcon format={m.format} />
              <div>
                {m.url ? (
                  <a href={m.url} target="_blank" rel="noopener noreferrer">
                    {m.title}
                    <ExternalLink size={15} role="img" aria-label="Opens in a new tab" />
                  </a>
                ) : (
                  <strong>{m.title}</strong>
                )}
                <small>
                  {categories[m.category]} · {materialSource(m)}
                </small>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="lesson-panel__actions">
        {status === 'unavailable' ? (
          <button
            type="button"
            className="product-button product-button--secondary"
            onClick={() => {
              // Retry disappears while loading, so keep the keyboard position in this section.
              sectionRef.current?.focus();
              setStatus('loading');
            }}
          >
            Retry
          </button>
        ) : (
          <Link
            className="product-button product-button--secondary"
            to={studentPath}
            state={{ lessonId: lesson.id }}
            onClick={onLeave}
          >
            {status === 'ready' && !materials?.length ? 'Link materials' : 'Open Materials'}
          </Link>
        )}
      </div>
    </section>
  );
}
