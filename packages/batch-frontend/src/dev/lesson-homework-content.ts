import type { AssignmentMaterial, FreshAssignmentV1 } from '@esl-pipeline/contracts';

// Prewritten homework for the fictional teaching week. No model runs in the sandbox, so the
// content follows the lesson title and level, never the pasted transcript or guidance.
type Topic = Omit<FreshAssignmentV1, 'schemaVersion' | 'metadata' | 'input'> & {
  matches: RegExp;
  metadata: Omit<FreshAssignmentV1['metadata'], 'student'>;
  studyText: FreshAssignmentV1['input']['studyText'];
  comprehension: FreshAssignmentV1['input']['comprehension'];
};

const qa = (prompt: string, answer: string, explanation: string | null = null) => ({
  prompt,
  answer,
  explanation,
});
const speaker = (id: string, displayName: string, role: string, gender: 'male' | 'female') => ({
  id,
  displayName,
  role,
  persona: null,
  voiceDirection: null,
  gender,
  age: 'adult' as const,
  accent: null,
});
const dialogue = (
  speakers: ReturnType<typeof speaker>[],
  lines: [speakerId: string, text: string][],
): Topic['studyText'] => ({
  type: 'dialogue',
  deliveryDirection: 'Natural, unhurried conversation.',
  speakers,
  turns: lines.map(([speakerId, text]) => ({ speakerId, text })),
});

const travelPlans: Topic = {
  matches: /travel|trip|holiday|journey/i,
  metadata: {
    title: 'A change of plan',
    icon: '🧳',
    level: 'B1',
    topic: 'Travel plans',
    instructionLanguage: 'en',
  },
  mission: {
    goal: 'Explain your travel plans and react calmly when something changes.',
    keyLanguage: ['I’m `flying` on Friday', 'We’re `going to` stay near…', 'In that case, I’ll…'],
  },
  studyText: dialogue(
    [
      speaker('nina', 'Nina', 'Traveller', 'female'),
      speaker('tom', 'Tom', 'Colleague at the Lisbon office', 'male'),
    ],
    [
      ['tom', 'Hi Nina! Are you all set for Lisbon?'],
      ['nina', 'Almost. I’m `flying` on Thursday morning, and I’m `staying` near the river.'],
      ['tom', 'Nice. What are you doing in the evening?'],
      ['nina', 'I’m `going to` take the old tram and find somewhere quiet for dinner.'],
      ['tom', 'Ah, one problem. There’s a tram strike on Thursday.'],
      ['nina', 'Really? In that case, `I’ll` walk to the hotel and take the tram on Friday.'],
      ['tom', 'Good idea. Shall I book a table for us near your hotel?'],
      ['nina', 'That would be lovely. `I’ll` message you when I land.'],
    ],
  ),
  comprehension: [
    qa(
      'How is Nina planning to spend Thursday evening?',
      'She wants to take the old tram and have a quiet dinner.',
    ),
    qa('What changes her plan?', 'There is a tram strike on Thursday.'),
    qa(
      'Which decision does she make during the conversation?',
      'To walk to the hotel and take the tram on Friday.',
      'She uses `I’ll` because she decides as she speaks.',
    ),
  ],
  toolkit: {
    grammar: [
      {
        name: 'Talking about future plans',
        explanation:
          'English shows how certain a plan is. Booked arrangements, intentions and decisions made now take different forms.',
        formBlocks: [
          {
            label: 'Arrangement (booked)',
            pattern: 'am / is / are + verb-ing',
            examples: ['I’m `flying` on Thursday morning.'],
          },
          {
            label: 'Intention',
            pattern: 'am / is / are + going to + verb',
            examples: ['I’m `going to` take the old tram.'],
          },
          {
            label: 'Decision made now',
            pattern: 'will + verb',
            examples: ['In that case, `I’ll` walk to the hotel.'],
          },
        ],
        comparisons: [
          {
            label: 'Did you decide before, or right now?',
            alternatives: [
              {
                label: 'Before',
                example: 'I’m going to visit the castle.',
                explanation: 'You already had this idea.',
              },
              {
                label: 'Now',
                example: 'It’s raining. I’ll visit the museum.',
                explanation: 'You react to new information.',
              },
            ],
          },
        ],
        examples: ['We’re meeting Tom at eight.', 'I’m going to pack tonight.'],
        uses: [
          { label: 'A booked flight', example: 'We’re leaving at 7:40.' },
          { label: 'An offer', example: 'I’ll book a table.' },
        ],
        traps: [
          {
            original: 'I will fly on Thursday, I have a ticket.',
            improved: 'I’m flying on Thursday. I have a ticket.',
            explanation: 'A ticket makes it an arrangement.',
          },
          {
            original: 'I going to take a taxi.',
            improved: 'I’m going to take a taxi.',
            explanation: 'Keep the form of be.',
          },
        ],
      },
    ],
    vocabulary: [
      { expression: 'be all set', meaning: 'to be ready', example: 'I’ve packed, so I’m all set.' },
      {
        expression: 'in that case',
        meaning: 'because of what you just told me',
        example: 'It’s closed? In that case, let’s go tomorrow.',
      },
      {
        expression: 'land',
        meaning: 'to arrive by plane',
        example: 'We land at half past nine.',
      },
      {
        expression: 'a strike',
        meaning: 'when people stop work as a protest',
        example: 'The strike lasts one day.',
      },
    ],
  },
  practice: [
    {
      title: 'Choose the best future form',
      instructions: 'Complete each sentence. Use the verb in brackets.',
      items: [
        qa('I’ve got my ticket. I ___ (fly) to Lisbon on Thursday.', 'am flying', 'It is booked.'),
        qa('The phone is ringing. I ___ (answer) it.', 'will answer', 'You decide now.'),
        qa('We ___ (visit) the castle one day. That’s our plan.', 'are going to visit'),
        qa('She ___ (meet) her guide at ten. It’s in her calendar.', 'is meeting'),
        qa('No trams today? Then we ___ (walk).', 'will walk'),
      ],
    },
    {
      title: 'React to a change',
      instructions: 'Read the news and reply in one or two sentences. Start with “In that case, …”',
      items: [
        qa(
          'Your hotel has no rooms tonight.',
          'In that case, I’ll look for one near the station.',
          'Other answers are possible.',
        ),
        qa('The museum is closed on Monday.', 'In that case, we’ll go on Tuesday morning.'),
        qa('Your train is two hours late.', 'In that case, I’ll have lunch at the station.'),
      ],
    },
  ],
  pronunciation: {
    mode: 'sentence_stress',
    target: 'Stress in travel plans',
    focus: 'Make the new information stronger than the small grammar words.',
    action: 'Listen, then say each sentence and tap the table on the stressed words.',
    deliverable: 'Record the last sentence once.',
    deliveryDirection: 'Keep the small words short and light.',
    naturalSentence: 'I’m flying on Thursday and staying near the river.',
    contourCue: null,
    drills: [
      {
        text: 'I’m flying on Thursday.',
        transcription: null,
        deliveryDirection: 'Stress flying and Thursday.',
        chunks: ['I’m flying', 'on Thursday.'],
        stressedWords: ['flying', 'Thursday'],
      },
      {
        text: 'I’ll walk to the hotel.',
        transcription: null,
        deliveryDirection: 'Stress walk and hotel.',
        chunks: ['I’ll walk', 'to the hotel.'],
        stressedWords: ['walk', 'hotel'],
      },
    ],
  },
  outputTask: {
    task: 'Leave a voice message for a friend who is meeting you on a trip.',
    preparation: ['Choose a place you know or want to visit.', 'Decide what has changed.'],
    requirements: [
      'Say what is already booked.',
      'Say what you are going to do there.',
      'Explain one change and your new decision.',
    ],
    delivery: 'Speak for about one minute.',
    selfCheck: ['Did I use three different future forms?', 'Did I sound clear and friendly?'],
    extension: 'Listen to your message and record it again without notes.',
    sampleResponse:
      'Hi Sam! I’m arriving in Porto on Friday at six. I’m going to visit the market on Saturday morning. The boat tour is cancelled, so I’ll book a walking tour instead. See you soon!',
  },
  learnerRationale:
    'Plans often change. This homework helps you explain them without stopping to translate.',
  teacherRationale: 'Contrasts arrangement, intention and instant decision in one short story.',
  teacherFollowUp: {
    warmUp: 'Tell the learner their next lesson moved by one hour and ask for a new plan.',
    correctionFocus: 'Missing be before going to, and will for booked arrangements.',
  },
};

const clientFollowUps: Topic = {
  matches: /client|follow-?up/i,
  metadata: {
    title: 'A short client update',
    icon: '📬',
    level: 'A2',
    topic: 'Client follow-ups',
    instructionLanguage: 'en',
  },
  mission: {
    goal: 'Give a client a short update and ask one clear question.',
    keyLanguage: ['We `finished`…', 'The next step is…', 'Can you confirm…?'],
  },
  studyText: dialogue(
    [
      speaker('maya', 'Maya', 'Project coordinator', 'female'),
      speaker('ben', 'Ben', 'Client', 'male'),
    ],
    [
      ['maya', 'Good morning, Ben. I have a quick update for you.'],
      ['ben', 'Great, thank you.'],
      ['maya', 'We `finished` the first design yesterday.'],
      ['ben', 'Good news. Did you change the colours?'],
      ['maya', 'Yes, we `changed` them on Monday. The next step is your feedback.'],
      ['ben', 'When do you need it?'],
      ['maya', 'Can you send it by Thursday?'],
      ['ben', 'Thursday is fine.'],
    ],
  ),
  comprehension: [
    qa('What did the team finish yesterday?', 'The first design.'),
    qa('What does Maya need from Ben?', 'His feedback.'),
    qa('When will Ben send it?', 'By Thursday.'),
  ],
  toolkit: {
    grammar: [
      {
        name: 'Past simple for finished work',
        explanation: 'Use the past simple to say what you completed and when.',
        formBlocks: [
          {
            label: 'Say it',
            pattern: 'subject + verb-ed (or irregular form)',
            examples: ['We `finished` the design yesterday.'],
          },
          {
            label: 'Ask it',
            pattern: 'Did + subject + verb?',
            examples: ['`Did` you `change` the colours?'],
          },
        ],
        comparisons: [],
        examples: ['I sent the file on Monday.', 'They called us last week.'],
        uses: [{ label: 'A finished task', example: 'We tested the page on Friday.' }],
        traps: [
          {
            original: 'Did you sent the file?',
            improved: 'Did you send the file?',
            explanation: 'After did, use the base verb.',
          },
        ],
      },
    ],
    vocabulary: [
      {
        expression: 'a quick update',
        meaning: 'short news about work',
        example: 'I have a quick update.',
      },
      {
        expression: 'the next step',
        meaning: 'what happens after this',
        example: 'The next step is a test.',
      },
      {
        expression: 'by Thursday',
        meaning: 'on Thursday or earlier',
        example: 'Please reply by Thursday.',
      },
    ],
  },
  practice: [
    {
      title: 'Finish the update',
      instructions: 'Put the verb in the past simple.',
      items: [
        qa('We ___ (finish) the report yesterday.', 'finished'),
        qa('I ___ (send) the file on Monday.', 'sent'),
        qa('The client ___ (ask) one question.', 'asked'),
        qa('Did you ___ (get) my email?', 'get', 'Base verb after did.'),
      ],
    },
    {
      title: 'Ask a clear question',
      instructions: 'Write one polite question for each situation.',
      items: [
        qa('You need feedback this week.', 'Can you send your feedback by Friday?'),
        qa('You are not sure about the meeting time.', 'Can you confirm the time, please?'),
      ],
    },
  ],
  pronunciation: {
    mode: 'shadow_sentence',
    target: 'Past endings',
    focus: 'Finished ends with a short t sound; changed ends with d.',
    action: 'Listen and repeat with the speaker.',
    deliverable: 'Say the full sentence twice.',
    deliveryDirection: 'Calm and clear, one breath.',
    words: [
      { text: 'finished', transcription: '/ˈfɪnɪʃt/', deliveryDirection: 'Two syllables.' },
      { text: 'changed', transcription: '/tʃeɪndʒd/', deliveryDirection: 'One syllable.' },
    ],
    shadowSentence: 'We finished the design and changed the colours.',
  },
  outputTask: {
    task: 'Record a short update for a client.',
    preparation: ['Choose one task you finished this week.'],
    requirements: ['Say what you finished.', 'Say the next step.', 'Ask one question.'],
    delivery: 'Speak for 30 to 45 seconds.',
    selfCheck: ['Did I use the past simple?', 'Is my question clear?'],
    extension: null,
    sampleResponse:
      'Hello Ben. We finished the first page on Tuesday. The next step is a small test. Can you send your comments by Friday?',
  },
  learnerRationale: 'A clear, short update helps your client answer quickly.',
  teacherRationale: 'Keeps the first homework concrete: update, next step, one question.',
  teacherFollowUp: {
    warmUp: 'Ask for one thing the learner finished this week.',
    correctionFocus: 'Base verb after did.',
  },
};

const clarification: Topic = {
  matches: /clarif|phone|call/i,
  metadata: {
    title: 'Sorry, could you say that again?',
    icon: '📞',
    level: 'A2–B1',
    topic: 'Asking for clarification',
    instructionLanguage: 'en',
  },
  mission: {
    goal: 'Check what you heard on a call without feeling awkward.',
    keyLanguage: ['Sorry, I `didn’t catch` that', '`Did you say`…?', 'So you mean…?'],
  },
  studyText: dialogue(
    [speaker('lena', 'Lena', 'Caller', 'female'), speaker('marc', 'Marc', 'Receptionist', 'male')],
    [
      ['marc', 'Good afternoon, Northside Clinic.'],
      ['lena', 'Hello. I’d like to move my appointment, please.'],
      ['marc', 'Of course. We have Tuesday at ten fifteen.'],
      ['lena', 'Sorry, I `didn’t catch` the time. `Did you say` ten fifty?'],
      ['marc', 'No, ten fifteen. One five.'],
      ['lena', 'Thank you. So you mean this Tuesday, the ninth?'],
      ['marc', 'That’s right. Shall I send you a message?'],
      ['lena', 'Yes, please. That would help.'],
    ],
  ),
  comprehension: [
    qa('Why is Lena calling?', 'To move her appointment.'),
    qa('What does she hear incorrectly?', 'The time. She hears ten fifty.'),
    qa('How does Marc make the number clear?', 'He says each digit: one five.'),
  ],
  toolkit: {
    grammar: [
      {
        name: 'Checking questions',
        explanation: 'Repeat the part you are not sure about. It is polite and saves time.',
        formBlocks: [
          {
            label: 'Check a detail',
            pattern: 'Did you say + detail?',
            examples: ['`Did you say` ten fifty?'],
          },
          {
            label: 'Check the meaning',
            pattern: 'So you mean + idea?',
            examples: ['So you mean this Tuesday?'],
          },
        ],
        comparisons: [],
        examples: ['Did you say Monday?', 'So you mean the new office?'],
        uses: [{ label: 'Numbers and times', example: 'Did you say thirteen or thirty?' }],
        traps: [
          {
            original: 'What you said?',
            improved: 'What did you say?',
            explanation: 'Questions need did. Sorry? is also polite.',
          },
        ],
      },
    ],
    vocabulary: [
      {
        expression: 'catch',
        meaning: 'to hear and understand',
        example: 'I didn’t catch your name.',
      },
      {
        expression: 'move an appointment',
        meaning: 'to change its time',
        example: 'Can I move my appointment?',
      },
      {
        expression: 'That’s right',
        meaning: 'yes, you understood correctly',
        example: 'That’s right, the ninth.',
      },
    ],
  },
  practice: [
    {
      title: 'Check what you heard',
      instructions: 'Write a checking question.',
      items: [
        qa(
          '“The meeting is at thirteen thirty.” You are not sure about the time.',
          'Sorry, did you say thirteen thirty?',
        ),
        qa('“My name is Siobhan.” You did not hear it.', 'Sorry, I didn’t catch your name.'),
        qa(
          '“Come to the second building.” You want to check the meaning.',
          'So you mean the building behind this one?',
        ),
      ],
    },
    {
      title: 'Put it right',
      instructions: 'Correct each question.',
      items: [
        qa('What you said?', 'What did you say?'),
        qa('You said did Tuesday?', 'Did you say Tuesday?'),
      ],
    },
  ],
  pronunciation: {
    mode: 'minimal_pair',
    target: 'Teen or ty?',
    focus: 'Stress the end of fifteen and the start of fifty.',
    action: 'Say both words, then ask someone which one they heard.',
    deliverable: 'Say each pair three times.',
    pairs: [
      {
        left: {
          text: 'fifteen',
          transcription: '/ˌfɪfˈtiːn/',
          deliveryDirection: 'Long final vowel.',
        },
        right: {
          text: 'fifty',
          transcription: '/ˈfɪfti/',
          deliveryDirection: 'Stress the first syllable.',
        },
      },
    ],
  },
  outputTask: {
    task: 'Act out a short call and check two details.',
    preparation: ['Write a time and a name for the other speaker to say.'],
    requirements: ['Say why you are calling.', 'Check one number.', 'Check one meaning.'],
    delivery: 'Record both parts, about one minute.',
    selfCheck: ['Did I use did you say?', 'Did I sound polite?'],
    extension: null,
    sampleResponse:
      'Hello, I’d like to book a table. Sorry, did you say seven fifteen? Great. So you mean the table outside?',
  },
  learnerRationale: 'Asking again is normal on the phone. These phrases make it quick and polite.',
  teacherRationale: 'Rehearses repair strategies before a real call.',
  teacherFollowUp: {
    warmUp: 'Dictate three times quickly and let the learner check each one.',
    correctionFocus: 'Missing did in questions.',
  },
};

const workUpdates: Topic = {
  matches: /./,
  metadata: {
    title: 'What’s new this week?',
    icon: '💬',
    level: 'B1',
    topic: 'Sharing an update',
    instructionLanguage: 'en',
  },
  mission: {
    goal: 'Tell someone what has changed and what happens next.',
    keyLanguage: ['We’ve `just` finished…', 'We haven’t… `yet`', 'As a result, …'],
  },
  studyText: dialogue(
    [speaker('sara', 'Sara', 'Team lead', 'female'), speaker('leo', 'Leo', 'Designer', 'male')],
    [
      ['sara', 'Morning, Leo. How is the new website going?'],
      ['leo', 'Pretty well. We’ve `just` finished the home page.'],
      ['sara', 'Great. And the booking form?'],
      ['leo', 'We haven’t tested it `yet`. The data arrived late.'],
      ['sara', 'I see. Does that change the launch?'],
      ['leo', 'Not really. We’ll test it today. As a result, we can still launch on Monday.'],
      ['sara', 'Perfect. What do you need from me?'],
      ['leo', 'Could you check the text on the home page?'],
    ],
  ),
  comprehension: [
    qa('What has Leo’s team finished?', 'The home page.'),
    qa('Why is the booking form late?', 'The data arrived late.'),
    qa('What does Leo ask Sara to do?', 'To check the text on the home page.'),
  ],
  toolkit: {
    grammar: [
      {
        name: 'Present perfect for news',
        explanation: 'Use the present perfect when the result matters now, not the exact time.',
        formBlocks: [
          {
            label: 'Recent news',
            pattern: 'have / has + just + past participle',
            examples: ['We’ve `just` finished the home page.'],
          },
          {
            label: 'Still to do',
            pattern: 'haven’t / hasn’t + past participle + yet',
            examples: ['We haven’t tested it `yet`.'],
          },
        ],
        comparisons: [
          {
            label: 'Result now, or a finished time?',
            alternatives: [
              {
                label: 'Result',
                example: 'The data has arrived.',
                explanation: 'We can use it now.',
              },
              {
                label: 'Time',
                example: 'The data arrived on Tuesday.',
                explanation: 'We say when.',
              },
            ],
          },
        ],
        examples: ['She has already sent it.', 'They haven’t replied yet.'],
        uses: [{ label: 'A status update', example: 'We’ve fixed two problems.' }],
        traps: [
          {
            original: 'We have finished it yesterday.',
            improved: 'We finished it yesterday.',
            explanation: 'With yesterday, use the past simple.',
          },
        ],
      },
    ],
    vocabulary: [
      {
        expression: 'launch',
        meaning: 'to make something public',
        example: 'We launch on Monday.',
      },
      {
        expression: 'as a result',
        meaning: 'because of this',
        example: 'As a result, we saved a day.',
      },
      {
        expression: 'How is … going?',
        meaning: 'What progress is there?',
        example: 'How is the project going?',
      },
    ],
  },
  practice: [
    {
      title: 'Just, already or yet?',
      instructions: 'Complete the update with one word.',
      items: [
        qa('We’ve ___ finished. One minute ago!', 'just'),
        qa('They haven’t replied ___.', 'yet'),
        qa('Don’t worry, I’ve ___ sent it.', 'already'),
      ],
    },
    {
      title: 'Give the news',
      instructions: 'Write one sentence with the present perfect.',
      items: [
        qa('You repaired the form this morning. It works now.', 'We’ve repaired the form.'),
        qa('The text is not ready.', 'We haven’t finished the text yet.'),
      ],
    },
  ],
  pronunciation: {
    mode: 'connected_speech',
    target: 'Short forms',
    focus: 'We have becomes we’ve in natural speech.',
    action: 'Say the careful form, then the natural one.',
    deliverable: 'Say the final sentence in one breath.',
    deliveryDirection: 'Light and quick on the short forms.',
    lines: [
      {
        careful: 'We have just finished',
        spoken: 'We’ve just finished',
        deliveryDirection: 'One smooth group.',
      },
      {
        careful: 'We have not tested it',
        spoken: 'We haven’t tested it',
        deliveryDirection: 'Stress tested.',
      },
    ],
    naturalSentence: 'We’ve just finished, but we haven’t tested it yet.',
  },
  outputTask: {
    task: 'Record an update about something you are working on or learning.',
    preparation: ['Choose one finished thing and one unfinished thing.'],
    requirements: [
      'Say what you have just done.',
      'Say what is not ready yet.',
      'Ask for one thing.',
    ],
    delivery: 'Speak for about one minute.',
    selfCheck: ['Did I use just and yet?', 'Is the next step clear?'],
    extension: 'Give the same update again in 30 seconds.',
    sampleResponse:
      'Hi! I’ve just finished the first chapter. I haven’t done the exercises yet, so I’ll do them tonight. Could you recommend a podcast?',
  },
  learnerRationale: 'You can now share news clearly at work, in class or with friends.',
  teacherRationale: 'Recycles result-focused present perfect in a natural status update.',
  teacherFollowUp: {
    warmUp: 'Ask what has changed since the last lesson.',
    correctionFocus: 'Present perfect with a finished time.',
  },
};

const topics = [travelPlans, clientFollowUps, clarification, workUpdates];

export function lessonHomeworkContent(options: {
  lessonTitle: string | null;
  studentName: string;
  material?: AssignmentMaterial;
  /** A repeated generation is titled so the replacement is visible. */
  take: number;
}): FreshAssignmentV1 {
  const { lessonTitle, studentName, material, take } = options;
  const { matches, metadata, studyText, comprehension, ...rest } = topics.find((topic) =>
    topic.matches.test(lessonTitle ?? 'update'),
  )!;
  const own = material?.mode === 'authentic' ? material : null;
  const paragraphs = own?.sourceText.split(/\n+/).filter((line) => line.trim()) ?? [];
  return structuredClone({
    schemaVersion: 1,
    metadata: {
      ...metadata,
      title: take > 1 ? `${metadata.title} (version ${take})` : metadata.title,
      student: studentName,
    },
    input: own
      ? {
          kind: 'authentic',
          source: { title: null, attribution: null, url: own.sourceUrl || null },
          media: [],
          studyText: {
            type: 'monologue',
            deliveryDirection: null,
            speakers: [speaker('narrator', 'Narrator', 'Reader', 'female')],
            turns: paragraphs.map((text) => ({ speakerId: 'narrator', text: text.trim() })),
          },
          comprehension: [
            qa('What is the main idea of the text?', 'Answers will vary. Use your own words.'),
            qa('Which detail is most useful for you? Why?', 'Answers will vary.'),
          ],
        }
      : {
          kind: 'generate',
          source: { title: null, attribution: null, url: null },
          media: [],
          studyText,
          comprehension,
        },
    ...rest,
  } satisfies FreshAssignmentV1);
}
