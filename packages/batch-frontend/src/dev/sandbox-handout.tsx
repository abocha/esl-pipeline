import { renderToStaticMarkup } from 'react-dom/server';

import type { AssignmentV1 } from '@esl-pipeline/contracts';
import { LearnerHandout } from '@esl-pipeline/learner-handout';
import handoutCss from '@esl-pipeline/learner-handout/handout.css?raw';
import interactions from '@esl-pipeline/learner-handout/handout-interactions.js?raw';

// The same learner component and styles the backend renders, without audio or publication.
const documentCss = `:root{color-scheme:light;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1d2935;background:#fff;line-height:1.65;font-size:16px}*{box-sizing:border-box}body{margin:0}`;

export function renderSandboxHandout(assignment: AssignmentV1, preview = false): string {
  return `<!doctype html>${renderToStaticMarkup(
    <html lang={assignment.metadata.instructionLanguage ?? 'en'}>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{assignment.metadata.title}</title>
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: Trusted package CSS. */}
        <style dangerouslySetInnerHTML={{ __html: `${documentCss}\n${handoutCss}` }} />
      </head>
      <body>
        <LearnerHandout assignment={assignment} presentation={{ preview }} />
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: Trusted package behavior. */}
        <script dangerouslySetInnerHTML={{ __html: interactions }} />
      </body>
    </html>,
  )}`;
}
