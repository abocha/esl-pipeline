import { Maximize2, Minus, Plus } from 'lucide-react';
import { useState } from 'react';

export default function MaterialImage({
  src,
  title,
  en,
  unavailable,
}: {
  src: string;
  title: string;
  en: boolean;
  unavailable: string;
}) {
  // A percentage of the fitted size, or the image's own pixels.
  const [zoom, setZoom] = useState<number | 'full'>(100);
  const [failed, setFailed] = useState(false);
  // Width over height, known once the browser has decoded the image.
  const [ratio, setRatio] = useState<number>();
  const full = zoom === 'full';

  if (failed) return <p role="status">{unavailable}</p>;
  return (
    <div className="sp-material-pdf">
      <div className="sp-pdf-pages">
        <button
          type="button"
          aria-label={en ? 'Zoom out' : 'Уменьшить'}
          disabled={zoom === 100}
          onClick={() => setZoom(full ? 100 : zoom - 50)}
        >
          <Minus size={16} />
        </button>
        <span aria-live="polite">{full ? '1:1' : zoom + '%'}</span>
        <button
          type="button"
          aria-label={en ? 'Zoom in' : 'Увеличить'}
          disabled={zoom === 300}
          onClick={() => setZoom(full ? 150 : zoom + 50)}
        >
          <Plus size={16} />
        </button>
        <button
          type="button"
          aria-label={en ? 'Full size' : 'Полный размер'}
          title={en ? 'Full size' : 'Полный размер'}
          aria-pressed={full}
          onClick={() => setZoom(full ? 100 : 'full')}
        >
          <Maximize2 size={16} />
        </button>
      </div>
      <div className="sp-paper sp-image-paper">
        <img
          // Percent of the visible area: whichever of its width or height limits the image.
          style={full || !ratio ? undefined : { width: `min(${zoom}cqw, ${zoom * ratio}cqh)` }}
          src={src}
          alt={title}
          onLoad={({ currentTarget: image }) => setRatio(image.naturalWidth / image.naturalHeight)}
          onError={() => setFailed(true)}
        />
      </div>
    </div>
  );
}
