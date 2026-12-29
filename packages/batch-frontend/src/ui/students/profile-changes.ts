import type { ProfileDraftDiffItem } from './StudentProfileUi.logic';

/** Words kept from the current text, or the words that replace each other at one place. */
export type WordChange = { kept: string } | { removed: string; added: string };

export type ProfileLineChange =
  | { kind: 'reworded'; text: string; words: WordChange[] }
  | { kind: 'added'; text: string }
  | { kind: 'removed'; text: string };

/** Below this share of common words, two lines read as different entries, not as one reworded. */
const REWORDED_SHARE = 0.6;
/** Shorter common runs inside a change ("in the") would only chop it into pieces. */
const SHORTEST_KEPT_RUN = 3;

/** Every changed line of one profile field, with an edited line shown once instead of twice. */
export function describeLineChanges(item: ProfileDraftDiffItem): {
  changes: ProfileLineChange[];
  unchanged: string[];
} {
  const removed = item.beforeLines
    .filter((line) => line.changeType === 'removed')
    .map((line) => line.text);
  const changes: ProfileLineChange[] = [];
  for (const line of item.afterLines) {
    if (line.changeType === 'unchanged') continue;
    const candidates = removed
      .map((text) => ({ text, ...compareWords(text, line.text) }))
      .sort((left, right) => right.share - left.share);
    const match = candidates[0];
    if (match && match.share >= REWORDED_SHARE) {
      removed.splice(removed.indexOf(match.text), 1);
      changes.push({ kind: 'reworded', text: line.text, words: match.words });
    } else changes.push({ kind: 'added', text: line.text });
  }
  return {
    changes: [...changes, ...removed.map((text) => ({ kind: 'removed' as const, text }))],
    unchanged: item.afterLines
      .filter((line) => line.changeType === 'unchanged')
      .map((line) => line.text),
  };
}

interface Word {
  text: string;
  spaced: boolean;
}

/** Punctuation counts as its own word, so a comma that replaces a full stop is the whole change. */
function splitWords(line: string): Word[] {
  return [...line.matchAll(/(\s*)([\p{L}\p{N}\p{M}'’-]+|[^\s\p{L}\p{N}\p{M}'’-]+)/gu)].map(
    ([, space, text]) => ({ text: text!, spaced: Boolean(space) }),
  );
}

const joinWords = (words: Word[]) =>
  words.map((word) => (word.spaced ? ` ${word.text}` : word.text)).join('');

function compareWords(before: string, after: string): { share: number; words: WordChange[] } {
  const left = splitWords(before);
  const right = splitWords(after);
  const same = (i: number, j: number) => left[i]?.text === right[j]?.text;
  // common[i][j]: length of the longest common word sequence of left[i..] and right[j..].
  const common = Array.from({ length: left.length + 1 }, () =>
    new Array<number>(right.length + 1).fill(0),
  );
  for (let i = left.length - 1; i >= 0; i -= 1)
    for (let j = right.length - 1; j >= 0; j -= 1)
      common[i]![j] = same(i, j)
        ? common[i + 1]![j + 1]! + 1
        : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);

  const runs: { kept: Word[]; removed: Word[]; added: Word[] }[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    const run = { kept: [] as Word[], removed: [] as Word[], added: [] as Word[] };
    for (; i < left.length && j < right.length && same(i, j); i += 1, j += 1)
      run.kept.push(right[j]!);
    while ((i < left.length || j < right.length) && !same(i, j))
      if (j >= right.length || (i < left.length && common[i + 1]![j]! >= common[i]![j + 1]!))
        run.removed.push(left[i++]!);
      else run.added.push(right[j++]!);
    const previous = runs.at(-1);
    if (previous && run.kept.length < SHORTEST_KEPT_RUN && run.removed.length + run.added.length) {
      previous.removed.push(...run.kept, ...run.removed);
      previous.added.push(...run.kept, ...run.added);
    } else runs.push(run);
  }
  return {
    share: (2 * common[0]![0]!) / (left.length + right.length),
    words: runs.flatMap((run) => [
      ...(run.kept.length ? [{ kept: joinWords(run.kept) }] : []),
      ...(run.removed.length || run.added.length
        ? [{ removed: joinWords(run.removed), added: joinWords(run.added) }]
        : []),
    ]),
  };
}
