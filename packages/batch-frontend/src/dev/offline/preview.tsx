import { renderToStaticMarkup } from 'react-dom/server';

import type { AssignmentV1 } from '@esl-pipeline/contracts';
import { LearnerHandout } from '@esl-pipeline/learner-handout';
import handoutCss from '@esl-pipeline/learner-handout/handout.css?inline';

/** What the backend's preview route returns: the learner's page as one document, without audio. */
export function renderPreview(assignment: AssignmentV1): string {
  return `<!doctype html><html lang="${
    assignment.metadata.instructionLanguage ?? 'en'
  }"><head><meta charset="utf-8"><style>${handoutCss}</style></head><body>${renderToStaticMarkup(
    <LearnerHandout assignment={assignment} />,
  )}</body></html>`;
}
