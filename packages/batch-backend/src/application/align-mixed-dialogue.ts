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

// Learn only from fully supported words. Several provider labels may agree
// on one participant. Require both voices to be independently corroborated
// before recovering weak words. A one-sided contradiction still vetoes.
function corroboration(words: TranscriptSegment[], plan: VoicePlan, veto: Set<number>) {
  type Evidence = { seconds: number; turns: number; lastTurn: number };
  const votes = new Map<number, Map<string, Evidence>>();
  const totals = new Map<string, number>();
  let turn = 0;
  let i = 0;
  const lastEnd = new Map<number, number>();
  for (const w of words) {
    const a = w.start!;
    const b = w.end!;
    const id = w.speaker!;
    if (veto.has(id) || a === b) continue;
    while (i < plan.speech.length && plan.speech[i]![1] <= a) {
      if (plan.speech[i]![2] !== plan.speech[i + 1]?.[2]) turn++;
      i++;
    }
    const span = plan.speech[i];
    if (!span || a < span[0] || b > span[1]) continue;
    const seconds = b - Math.max(a, lastEnd.get(id) ?? 0);
    if (seconds <= 0) continue;
    lastEnd.set(id, b);
    const group = span[2];
    const byVoice = votes.get(id) ?? new Map<string, Evidence>();
    const sample = byVoice.get(group) ?? { seconds: 0, turns: 0, lastTurn: -1 };
    if (sample.lastTurn !== turn) sample.turns++;
    sample.lastTurn = turn;
    sample.seconds += seconds;
    byVoice.set(group, sample);
    votes.set(id, byVoice);
    totals.set(group, (totals.get(group) ?? 0) + seconds);
  }
  const labels = new Map<number, string>();
  const explained = new Map<string, number>();
  for (const [id, byVoice] of votes) {
    const total = [...byVoice.values()].reduce((a, b) => a + b.seconds, 0);
    for (const [voice, { seconds: duration, turns }] of byVoice) {
      if (duration >= 10 && duration >= 0.9 * total && turns >= 3) {
        labels.set(id, voice);
        explained.set(voice, (explained.get(voice) ?? 0) + duration);
      }
    }
  }
  const paired =
    totals.size === 2 && [...totals].every(([g, t]) => (explained.get(g) ?? 0) >= 0.8 * t);
  return { labels, paired, bothKnown: explained.size === 2 };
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
  const { labels, paired, bothKnown } = corroboration(words, plan, veto);
  const kept: TranscriptSegment[] = [];
  let index = 0;
  let zone = 0;
  let unknownIndex = 0;
  const unknown = plan.unknown ?? [];
  let recovered = 0;
  let conflicts = 0;
  for (const word of words) {
    if (veto.has(word.speaker!) || word.end! > plan.duration) continue;
    const start = word.start!;
    const end = word.end!;
    while (zone < exclusions.length && exclusions[zone]!.end <= start) zone++;
    const next = exclusions[zone];
    if (next && (start === end ? start >= next.start : end > next.start)) continue;
    while (unknownIndex < unknown.length && unknown[unknownIndex]![1] <= start) unknownIndex++;
    const unclear = unknown[unknownIndex];
    if (unclear && (start === end ? start >= unclear[0] : end > unclear[0])) continue;
    while (index < speech.length && speech[index]![1] <= start) index++;
    const region = speech[index];
    const previous = speech[index - 1];
    const label = labels.get(word.speaker!);
    if (!region) continue;
    const strict = start >= region[0] && end > start && end <= region[1];
    const voice = region[2];
    // Even if one side loses support, its uncertainty cannot overrule
    // a known contradiction or turn a third actor into a participant.
    if (bothKnown && !label) continue;
    if (!strict && (!paired || !plan.unknown)) continue;
    if (label && label !== voice) {
      conflicts++;
      continue;
    }
    if (!strict) {
      if (start === end) {
        if (start < region[0] || (previous?.[1] === start && previous[2] !== voice)) continue;
      } else if (end <= region[0]) {
        // Bridge a small pause only with the same voice on both sides.
        if (
          !previous ||
          previous[2] !== voice ||
          region[0] - previous[1] > 1.5 ||
          (unclear && unclear[0] < region[0]) ||
          (unknown[unknownIndex - 1]?.[1] ?? 0) > previous[1] ||
          start - previous[1] > 0.75 ||
          region[0] - end > 0.75 ||
          (next && next.start < region[0]) ||
          (exclusions[zone - 1]?.end ?? 0) > previous[1]
        )
          continue;
      } else {
        const covered = Math.min(end, region[1]) - Math.max(start, region[0]);
        if (covered < (end - start) / 2 || (speech[index + 1]?.[0] ?? Infinity) < end) continue;
      }
      recovered++;
    }
    // Do not let provider text introduce its own stack or timeline headers.
    const text = word.text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
    kept.push({ start, end, text, speaker: ids.get(voice) });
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
        corroboratedLabels: labels.size,
        paired,
        recovered,
        conflicts,
        excludedIntervals: exclusions.length,
      },
    },
  };
}
