# ESL Pipeline

**From the lesson you just taught to the homework your student actually needs.**

ESL Pipeline is an AI-assisted workspace for independent English tutors. It connects lesson recordings, transcripts, learner history, assignment generation, and publishing in one workflow, without taking pedagogical decisions away from the teacher.

A lesson can start with a conversation about the last assignment or whatever is on the learner's mind. Tutors can make materials as they go, keep a transcript without setting homework, or turn the lesson into a new assignment.

## The tutor workflow

When homework makes sense, the tutor follows five steps.

1. **Student** — Select a learner and start or resume an assignment.
2. **Lesson source** — Upload a lesson recording for transcription or provide an existing transcript.
3. **Teaching context** — Review the learner's history and specify what the next assignment should focus on.
4. **Create** — Generate and edit a structured homework draft.
5. **Review & share** — Preview the student-facing handout, make final corrections, and publish a shareable version.

The teacher remains responsible for the content. AI generates drafts and helps maintain context; it does not decide what a learner should study or publish assignments without approval.

## Beyond homework generation

ESL Pipeline also brings together several parts of a tutor's everyday work:

- **Learner memory.** Lesson and homework observations contribute to an evolving picture of each student's progress, difficulties, and learning needs.
- **Structured assignments.** Generated homework uses a validated `AssignmentV1` contract rather than relying on loosely formatted model output.
- **Audio-supported materials.** Speech synthesis, voice selection, and pronunciation-related content can be integrated into published assignments.
- **Corrections and recovery.** Assignment versions, background job states, and source provenance remain traceable when work needs to be resumed or corrected.
- **Scheduling and lesson credits.** Student records connect learning activity with lessons, payments, and remaining prepaid sessions.

- **Google Calendar.** Tutors can connect a calendar to schedule lessons. ESL keeps the lesson history and credit decisions.
- **Learner portal.** Invited learners can see their own lessons and materials. Booking and notifications have separate controls.
- **ChatGPT connector.** A private integration lets tutors consult teaching context. Sensitive financial and transcript capabilities require additional permission.

## Under the hood

ESL Pipeline is a TypeScript monorepo with a React/Vite tutor interface, a Fastify API, PostgreSQL for durable state, and Redis/BullMQ for background processing.

See [the project map](docs/README.md) for technical guidance.

## Running locally

Requirements include Docker, Node.js (the version pinned in [`.nvmrc`](.nvmrc)), and Corepack/pnpm.

```bash
corepack enable
pnpm install
cp .env.example .env
pnpm env:validate -- --profile=development
pnpm docker:up
```

The Docker development stack exposes the tutor frontend at `http://localhost:5173`.

For an isolated product rehearsal without external provider spending, use:

```bash
pnpm smoke:start
```

Follow the [local product smoke guide](docs/operations/local-product-smoke.md) for its setup, limitations, and cleanup.

Additional developer documentation:

- [Quick Start](docs/QUICK_START.md): environment setup and development commands
- [Frontend](packages/batch-frontend/README.md) and [Backend](packages/batch-backend/README.md): application boundaries
- [AssignmentV1](docs/reference/ASSIGNMENT_V1.md): structured assignment format
- [Operations](docs/operations/README.md): maintenance and recovery procedures

## Project status

ESL Pipeline is a free, invitation-only alpha intended to grow into a managed service for independent tutors. Learner access requires an individual grant and confirmation of adulthood or guardian permission. This public repository is for engineering reference. We do not support self-hosted installations or accept outside contributions.

Security concerns can be reported privately through [GitHub Security Advisories](SECURITY.md).

## Copyright

Copyright © 2026 abocha. All rights reserved.

No license to use, modify, or redistribute it is granted.
