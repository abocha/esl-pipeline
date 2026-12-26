import {
  formatTimestamp,
  mergeSegments,
  type SttTranscriptionResult,
  type TranscriptSegment,
} from '@esl-pipeline/stt-core';

import type { VoicePlan } from '../infrastructure/voice-lab.js';

// A playback label can bleed through an acoustic boundary. Use it only as
// negative evidence when its speech is overwhelmingly inside an exercise.
function playbackLabels(words: TranscriptSegment[], plan: VoicePlan) {
  const zones = plan.exclusions.filter((z) => z.reason === 'extra');
  const votes = new Map<number, { inside: number; outside: number }>();
  let i = 0;
  for (const word of words) {
    const a = word.start!;
    const b = word.end!;
    while (i < zones.length && zones[i]!.end <= a) i++;
    const zone = zones[i];
    const score = votes.get(word.speaker!) ?? { inside: 0, outside: 0 };
    if (zone && a >= zone.start && b <= zone.end) score.inside += b - a;
    else score.outside += b - a;
    votes.set(word.speaker!, score);
  }
  return new Set(
    [...votes].filter(([, v]) => v.inside >= 2 && v.inside >= 3 * v.outside).map(([id]) => id),
  );
}

// Input words have already passed the provider timing / attribution checks.
// An ASR label may split one voice or cover several people. Grant a word only
// the identity supported at its own time, never a role from the label number.
export function alignMixedDialogue(
  result: SttTranscriptionResult,
  plan: VoicePlan,
): SttTranscriptionResult {
  const { speech, exclusions } = plan;
  const ids = new Map([...new Set(speech.map((row) => row[2]))].map((id, i) => [id, i]));
  const words = result.segments
    .filter((s) => s.kind !== 'non_speech' && s.text.trim())
    .sort((a, b) => a.start! - b.start!);
  const veto = playbackLabels(words, plan);
  const kept: TranscriptSegment[] = [];
  let index = 0;
  for (const word of words) {
    if (veto.has(word.speaker!)) continue;
    const start = word.start!;
    const end = word.end!;
    while (index < speech.length && speech[index]![1] <= start) index++;
    const region = speech[index];
    if (!region || start < region[0] || end <= start || end > region[1]) continue;
    // Do not let provider text introduce its own stack or timeline headers.
    const text = word.text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
    kept.push({ start, end, text, speaker: ids.get(region[2]) });
  }
  const omittedWords = words.length - kept.length;
  // Insert markers before merging so turns cannot span a removed exercise.
  for (const { start, end, reason } of exclusions) {
    const label = reason === 'extra' ? 'Listening' : 'Uncertain speech';
    kept.push({
      kind: 'non_speech',
      start,
      end,
      text: `[${label} excluded until ${formatTimestamp(end)}]`,
    });
  }
  kept.sort((a, b) => a.start! - b.start!);
  const segments = mergeSegments(kept, { preserveSegmentTimings: true });
  return {
    ...result,
    text: segments
      .filter((s) => s.kind !== 'non_speech')
      .map((s) => s.text)
      .join(' '),
    segments,
    summary: {
      ...result.summary,
      dialogue: {
        providerSpeakerCount: new Set(words.map((s) => s.speaker)).size,
        omittedWords,
        excludedIntervals: exclusions.length,
      },
    },
  };
}
