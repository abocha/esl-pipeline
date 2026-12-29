import { describe, expect, it } from 'vitest';

import { describeLineChanges } from './profile-changes';
import { buildProfileDraftDiff, INITIAL_FOUNDATIONAL_PROFILE_FORM } from './StudentProfileUi.logic';

function goals(before: string[], after: string[]) {
  const [item] = buildProfileDraftDiff({
    base: { ...INITIAL_FOUNDATIONAL_PROFILE_FORM, primaryGoals: before.join('\n') },
    draft: { ...INITIAL_FOUNDATIONAL_PROFILE_FORM, primaryGoals: after.join('\n') },
  });
  return describeLineChanges(item!);
}

describe('describeLineChanges', () => {
  it('shows an edited line once and keeps every word of both versions', () => {
    const before = 'Answer questions in the weekly call, slowly.';
    const after = 'Answer questions in the weekly call without notes.';
    const [change] = goals([before, 'Read faster.'], ['Read faster.', after]).changes;
    if (change?.kind !== 'reworded') throw new Error('Expected one reworded line.');
    const side = (key: 'removed' | 'added') =>
      change.words.map((part) => ('kept' in part ? part.kept : part[key])).join('');
    expect([side('removed'), side('added')]).toEqual([before, after]);
  });

  it('never pairs entries that only share a few words', () => {
    const before = 'Pass the English interview and move into sales.';
    const after = 'Move into sales and lead the call with the new supplier.';
    expect(goals([before], [after]).changes.map(({ kind, text }) => [kind, text])).toEqual([
      ['added', after],
      ['removed', before],
    ]);
  });

  it('accounts for every line, duplicates and reordering included', () => {
    expect(goals(['a', 'a', 'b'], ['b', 'a'])).toEqual({
      changes: [{ kind: 'removed', text: 'a' }],
      unchanged: ['b', 'a'],
    });
    expect(goals(['a', 'b'], ['b', 'a'])).toEqual({ changes: [], unchanged: ['b', 'a'] });
  });
});
