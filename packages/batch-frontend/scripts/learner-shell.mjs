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
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex,nofollow">
<meta name="theme-color" content="#f4f6f8">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="ESL Pipeline">
<link rel="manifest" href="/portal.webmanifest">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<title>ESL Pipeline</title>
<link rel="stylesheet" href="${style}">
<script type="module" src="${script}"></script>
</head>
<body><div id="root"></div></body>
</html>
`,
);
