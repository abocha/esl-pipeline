import { readFile, writeFile } from 'node:fs/promises';

const index = await readFile(new URL('../dist/index.html', import.meta.url), 'utf8');
const script = index.match(/src="(\/assets\/index-[\w-]+\.js)"/)?.[1];
const style = index.match(/href="(\/assets\/index-[\w-]+\.css)"/)?.[1];
if (!script || !style) throw Error('Learner shell requires the built entry points.');
await writeFile(
  new URL('../dist/learner.html', import.meta.url),
  `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex,nofollow">
<title>ESL Pipeline</title>
<link rel="stylesheet" href="${style}">
<script type="module" src="${script}"></script>
</head>
<body><div id="root"></div></body>
</html>
`,
);
