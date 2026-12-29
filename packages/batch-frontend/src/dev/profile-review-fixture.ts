import type { FoundationalProfile } from '../utils/api';

// A fictional learner with a long profile and a draft that touches most of it, for the
// `profile-review` sandbox scenario. Nothing here comes from a real learner.
export function longProfileReview() {
  const keptGoals = [
    'Speak up in the first ten minutes of the Monday planning call instead of waiting to be asked.',
    'Hold a relaxed conversation with the neighbours in Porto about repairs, deliveries and shared bills, including the moments when somebody is annoyed.',
    'Read product specifications without translating every sentence.',
    'Write shorter emails.',
    'Follow fast group conversations at the climbing club, where people talk over each other and rarely finish a sentence.',
  ];

  const longProfile: FoundationalProfile = {
    schemaVersion: 'foundational_profile_v1',
    overallLevel: 'B1',
    primaryGoals: [
      'Present the quarterly warehouse report to the regional team in English, answer follow-up questions without switching to a prepared script, and explain why the numbers changed since the previous quarter.',
      ...keptGoals,
      'Pass the internal English interview in spring and move into the supplier relations role.',
      'Prepare for a two-week business trip to Leeds: check in at the hotel, order food with a nut allergy card, and make small talk on the way to the site.',
    ],
    communicationContexts: [
      'Monday planning calls with six colleagues.',
      'Written questions from suppliers in Poland and Turkey.',
    ],
    interestsAndUsefulThemes: ['Bouldering', 'Repairing old radios', 'Detective series'],
    stableStrengths: ['Asks for clarification early.', 'Remembers new phrases from context.'],
    persistentChallenges: [
      'Drops articles in longer spoken answers.',
      'Uses the present simple for finished events when speaking quickly.',
    ],
    studyPreferences: ['Likes to see corrections in writing after the lesson.'],
    durableConstraints: [],
    teacherNotes:
      'Start with a short retelling of the work week, because it warms Alex up and shows which tenses need attention. Keep corrections for the end of each speaking task. Grammar explanations work best with two contrasting examples from warehouse work.',
  };

  const longProfileDraft: FoundationalProfile = {
    ...longProfile,
    overallLevel: 'B1+',
    primaryGoals: [
      'Present the quarterly warehouse report to the regional team in English, answer follow-up questions without switching to a prepared script, and compare the numbers with the forecast.',
      ...keptGoals,
      'Move into the supplier relations role and lead the weekly call with the Turkish supplier without a colleague on the line.',
      'Explain a delivery delay to a client calmly: what happened, what is being done about it, and when the next update will come.',
    ],
    communicationContexts: [
      ...longProfile.communicationContexts,
      'Short phone calls with drivers when a delivery is late, often with background noise.',
    ],
    interestsAndUsefulThemes: [],
    persistentChallenges: [
      'Drops articles in longer spoken answers.',
      'Uses the present simple for finished events when speaking quickly, especially when describing a problem at work.',
    ],
    studyPreferences: [
      'Likes to see corrections in writing after the lesson.',
      'Prefers ten-minute daily review.',
      'Prefers examples from current work.',
      'Prefers short practical review loops.',
    ],
    durableConstraints: ['No homework on Thursdays because of late shifts.'],
    teacherNotes:
      'Start with a short retelling of the work week, because it warms Alex up and shows which tenses need attention. Keep corrections for the end of each speaking task. Grammar explanations work best with two contrasting examples from warehouse work. Rehearse phone calls without video, so that Alex has to rely on listening.',
  };
  return { active: longProfile, draft: longProfileDraft };
}
