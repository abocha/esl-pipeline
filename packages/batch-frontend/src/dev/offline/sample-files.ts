import type { StudentMaterial } from '../../ui/studentPortalData';
import type { OfflineFile } from './state';

const types = {
  txt: 'text/plain',
  md: 'text/markdown',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  mp3: 'audio/mpeg',
  link: 'text/plain',
} as const;

function samplePdf(title: string): string {
  const lines = [
    title,
    'I have been to Rome. (at some time in my life)',
    'I went to Rome in 2019.',
  ];
  const text = lines
    .map((line, i) => {
      const plain = line.replace(/[^ -~]/g, '?').replace(/[\\()]/g, '\\$&');
      return `BT /F1 ${i ? 13 : 18} Tf 60 ${760 - i * 34} Td (${plain}) Tj ET`;
    })
    .join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let file = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = file.length;
    file += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const start = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) file += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return `${file}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
}

/** Three quiet notes. A WAV, because the browser cannot encode an MP3 without a library. */
function sampleAudio(): Blob {
  const rate = 8000;
  const samples = rate * 3;
  const view = new DataView(new ArrayBuffer(44 + samples * 2));
  const write = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  write(0, 'RIFF');
  view.setUint32(4, 36 + samples * 2, true);
  write(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) {
    const note = [392, 494, 587][Math.floor(i / rate)]!;
    const fade = 1 - (i % rate) / rate;
    view.setInt16(44 + i * 2, Math.sin((2 * Math.PI * note * i) / rate) * 6000 * fade, true);
  }
  return new Blob([view], { type: 'audio/wav' });
}

export function sampleFile(material: StudentMaterial, stored?: OfflineFile): Blob {
  const type = types[material.format];
  if (stored)
    return new Blob([Uint8Array.from(atob(stored.base64), (char) => char.charCodeAt(0))], { type });
  if (material.format === 'mp3') return sampleAudio();
  if (material.format === 'pdf') return new Blob([samplePdf(material.title)], { type });
  return new Blob(
    [
      `# ${material.title}\n\nFictional sandbox text.\n\n- boarding pass\n- hand luggage\n- to miss a connection\n- to be delayed\n`,
    ],
    { type },
  );
}

/** What a file button receives when the panel's sample file option is on. */
export function uploadSample(kind: 'pdf' | 'audio'): File {
  return kind === 'pdf'
    ? new File([samplePdf('Sample handout')], 'Sample handout.pdf', { type: 'application/pdf' })
    : new File([sampleAudio()], 'sample-lesson.wav', { type: 'audio/wav' });
}
