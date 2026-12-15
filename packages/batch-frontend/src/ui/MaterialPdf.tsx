import {
  AnnotationMode,
  GlobalWorkerOptions,
  getDocument,
  type PDFDocumentProxy,
} from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { useEffect, useRef, useState } from 'react';

GlobalWorkerOptions.workerSrc = workerUrl;

export default function MaterialPdf({
  bytes,
  title,
  en,
  unavailable,
}: {
  bytes: ArrayBuffer;
  title: string;
  en: boolean;
  unavailable: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [document, setDocument] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [failed, setFailed] = useState(false);
  const [rendered, setRendered] = useState(0);

  useEffect(() => {
    let active = true;
    const task = getDocument({
      data: new Uint8Array(bytes.slice(0)),
      enableXfa: false,
      useWasm: false,
      maxImageSize: 16_000_000,
    });
    void task.promise.then(
      (pdf) => {
        if (active) setDocument(pdf);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
      void task.destroy().catch(() => {});
    };
  }, [bytes]);

  useEffect(() => {
    if (!document || !canvas.current) return;
    let active = true;
    let task: ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['render']> | undefined;
    const target = canvas.current;
    async function draw(pdf: PDFDocumentProxy) {
      try {
        const pdfPage = await pdf.getPage(page);
        if (!active) return;
        const natural = pdfPage.getViewport({ scale: 1 });
        const scale = Math.min(1600 / natural.width, 2200 / natural.height, 2);
        const viewport = pdfPage.getViewport({ scale });
        target.width = Math.max(1, Math.floor(viewport.width));
        target.height = Math.max(1, Math.floor(viewport.height));
        task = pdfPage.render({ canvas: target, viewport, annotationMode: AnnotationMode.DISABLE });
        await task.promise;
        if (active) setRendered(page);
      } catch {
        if (active) setFailed(true);
      }
    }
    void draw(document);
    return () => {
      active = false;
      task?.cancel();
    };
  }, [document, page]);

  if (failed) return <p role="status">{unavailable}</p>;
  return (
    <div className="sp-material-pdf">
      {rendered !== page && <p role="status">{en ? 'Loading page…' : 'Загружаем страницу…'}</p>}
      {document && document.numPages > 1 && (
        <div className="sp-pdf-pages">
          <button type="button" disabled={page === 1} onClick={() => setPage(page - 1)}>
            {en ? 'Previous' : 'Назад'}
          </button>
          <span aria-live="polite">
            {page} / {document.numPages}
          </span>
          <button
            type="button"
            disabled={page === document.numPages}
            onClick={() => setPage(page + 1)}
          >
            {en ? 'Next' : 'Дальше'}
          </button>
        </div>
      )}
      <canvas
        key={page}
        ref={canvas}
        hidden={rendered !== page}
        role="img"
        aria-label={title + ' · ' + (en ? 'page ' : 'страница ') + page}
      />
    </div>
  );
}
