import { FileText, Headphones, Image, Link2, BookOpen } from 'lucide-react';
import type { StudentMaterial } from './studentPortalData';
import './MaterialIcon.css';
export function MaterialIcon({ format }: { format: StudentMaterial['format'] }) {
  const Icon = {
    pdf: BookOpen,
    mp3: Headphones,
    txt: FileText,
    md: FileText,
    png: Image,
    jpg: Image,
    link: Link2,
  }[format];
  return (
    <span className={'sp-file-icon sp-f-' + format} aria-hidden="true">
      <Icon size={20} strokeWidth={1.8} />
    </span>
  );
}
