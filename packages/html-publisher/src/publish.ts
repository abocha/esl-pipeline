import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';

import type { AssignmentV1 } from '@esl-pipeline/contracts';
import { uploadFile } from '@esl-pipeline/storage-uploader';

import { type AssignmentRenderOptions, renderAssignmentToHtml } from './assignment-adapter.js';

export interface PublishHtmlOptions {
  bucket?: string;
  keyPrefix?: string;
  publicRead?: boolean;
  filename?: string;
  key?: string;
  renderHash?: string;
  /** Publish once: an existing page with this identity is kept instead of overwritten. */
  createOnlyIdentity?: string;
}

export interface HtmlPublishResult {
  url: string;
  key: string;
  etag?: string;
  reused?: boolean;
  renderHash: string;
  html: string;
}

const HTML_ARTIFACT_IDENTITY_VERSION = 1;

export async function publishHtmlToS3(
  html: string,
  options: PublishHtmlOptions = {},
): Promise<Omit<HtmlPublishResult, 'html'>> {
  const renderHash =
    options.renderHash ?? hashHtmlArtifact(`html-v${HTML_ARTIFACT_IDENTITY_VERSION}:${html}`);
  const tempDir = await mkdtemp(join(tmpdir(), 'esl-html-'));
  const localPath = join(tempDir, 'handout.html');
  const key = resolveHtmlObjectKey(renderHash, options);

  try {
    await writeFile(localPath, html, 'utf8');
    const upload = await uploadFile(localPath, {
      backend: 's3',
      bucket: options.bucket,
      prefix: options.bucket ? '' : undefined,
      key,
      sha256: renderHash,
      skipIfExists: options.bucket ? false : true,
      public: options.publicRead ?? true,
      ...(options.createOnlyIdentity && { createOnlyIdentity: options.createOnlyIdentity }),
    });

    return {
      url: upload.url,
      key: upload.key,
      etag: upload.etag,
      reused: upload.reused,
      // A kept page may come from an earlier attempt with different bytes.
      renderHash: (options.createOnlyIdentity && upload.sha256) || renderHash,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function resolveFilename(filename?: string): string {
  const trimmed = filename?.trim();
  if (!trimmed) {
    return '';
  }

  const base = basename(trimmed);
  const extension = extname(base).toLowerCase();
  if (extension === '.html' || extension === '.htm') {
    return base;
  }

  return `${base}.html`;
}

function resolveHtmlObjectKey(renderHash: string, options: PublishHtmlOptions): string {
  if (options.key?.trim()) {
    return options.key.trim();
  }

  const fileName = resolveFilename(options.filename);
  if (fileName) {
    const keyPrefix = options.keyPrefix?.trim();
    return keyPrefix ? `${keyPrefix}/${fileName}` : fileName;
  }

  return buildHtmlArtifactKey(renderHash, options.keyPrefix);
}

function hashHtmlArtifact(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function buildHtmlArtifactKey(hash: string, keyPrefix?: string): string {
  const normalizedPrefix = keyPrefix?.replace(/^[/\\]+/, '').replace(/[/\\]+$/, '') ?? '';
  const baseKey = `materials/html/artifacts/${hash}.html`;
  return normalizedPrefix ? `${normalizedPrefix}/${baseKey}` : baseKey;
}

export async function renderAndPublishAssignmentToS3(
  options: AssignmentRenderOptions & PublishHtmlOptions & { assignment: AssignmentV1 },
): Promise<HtmlPublishResult> {
  const html = await renderAssignmentToHtml(options.assignment, options);
  return { ...(await publishHtmlToS3(html, options)), html };
}
