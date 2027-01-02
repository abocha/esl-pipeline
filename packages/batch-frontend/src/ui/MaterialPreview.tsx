import { lazy, Suspense, useEffect, useState } from 'react';

import MaterialImage from './MaterialImage';
import type { StudentMaterial } from './studentPortalData';

const MaterialPdf = lazy(() => import('./MaterialPdf'));

const types = {
  txt: 'text/plain',
  md: 'text/markdown',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  mp3: 'audio/mpeg',
} as const;

type Preview = { text: string } | { pdf: ArrayBuffer } | { image: string } | null;

export function MaterialPreview({ material, en }: { material: StudentMaterial; en: boolean }) {
  const format = material.format;
  if (format === 'link') return null;
  if (format === 'mp3') return <AudioPreview id={material.id} title={material.title} en={en} />;
  return <PreviewFile id={material.id} format={format} title={material.title} en={en} />;
}

function AudioPreview({ id, title, en }: { id: string; title: string; en: boolean }) {
  const [failed, setFailed] = useState(false);
  return failed ? (
    <p role="status">
      {en
        ? 'Playback unavailable. Download the MP3 instead.'
        : 'Не удалось воспроизвести. Можно скачать MP3.'}
    </p>
  ) : (
    <audio
      className="sp-material-audio"
      controls
      preload="metadata"
      src={'/api/student/materials/' + id + '/file?play=1'}
      aria-label={title}
      onError={() => setFailed(true)}
    />
  );
}

function dataUrl(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function PreviewFile({
  id,
  format,
  title,
  en,
}: {
  id: string;
  format: Exclude<keyof typeof types, 'mp3'>;
  title: string;
  en: boolean;
}) {
  const [preview, setPreview] = useState<Preview>();
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch('/api/student/materials/' + id + '/file', {
          signal: controller.signal,
          cache: 'no-store',
        });
        if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== types[format])
          throw new Error('Preview unavailable');
        if (format === 'txt' || format === 'md') {
          const text = await response.text();
          if (!controller.signal.aborted) setPreview({ text });
        } else if (format === 'png' || format === 'jpg') {
          // A data URL: the application's content policy does not allow blob: images.
          const image = await dataUrl(await response.blob());
          if (!controller.signal.aborted) setPreview({ image });
        } else {
          const pdf = await response.arrayBuffer();
          if (!controller.signal.aborted) setPreview({ pdf });
        }
      } catch {
        if (!controller.signal.aborted) setPreview(null);
      }
    }
    void load();
    return () => {
      controller.abort();
    };
  }, [format, id]);

  const unavailable = en
    ? 'Preview unavailable. You can still try downloading the file.'
    : 'Предпросмотр недоступен. Можно попробовать скачать файл.';
  if (preview === undefined)
    return <p role="status">{en ? 'Loading preview…' : 'Загружаем предпросмотр…'}</p>;
  if (preview === null) return <p role="status">{unavailable}</p>;
  if ('text' in preview) return <pre className="sp-material-text">{preview.text}</pre>;
  if ('image' in preview)
    return <MaterialImage src={preview.image} title={title} en={en} unavailable={unavailable} />;
  return (
    <Suspense fallback={<p role="status">{en ? 'Loading PDF…' : 'Загружаем PDF…'}</p>}>
      <MaterialPdf bytes={preview.pdf} title={title} en={en} unavailable={unavailable} />
    </Suspense>
  );
}
