export const FRONTEND_SANDBOX_MODE = 'mock-auth';
export const FRONTEND_SANDBOX_ACCESS_TOKEN = 'sandbox-access-token';

export type FrontendSandboxScenario =
  | 'offline'
  | 'calm-studio-v2'
  | 'calendar-setup'
  | 'lesson-workflow'
  | 'homework-admin'
  | 'prompt-editor'
  | 'assignment-editor'
  | 'default'
  | 'step-one-no-recent'
  | 'step-one-resume-states'
  | 'step-one-resume-error'
  | 'step-one-no-learners'
  | 'step-one-learner-error'
  | 'student-availability'
  | 'step-one-slow'
  | 'materials-errors'
  | 'profile-review';

const frontendSandboxScenarios = new Set<FrontendSandboxScenario>([
  'offline',
  'calm-studio-v2',
  'calendar-setup',
  'lesson-workflow',
  'homework-admin',
  'prompt-editor',
  'assignment-editor',
  'default',
  'step-one-no-recent',
  'step-one-resume-states',
  'step-one-resume-error',
  'step-one-no-learners',
  'step-one-learner-error',
  'student-availability',
  'step-one-slow',
  'materials-errors',
  'profile-review',
]);

export interface FrontendSandboxEnv {
  DEV?: boolean;
  PROD?: boolean;
  VITE_BATCH_FRONTEND_SANDBOX?: unknown;
  /** Scenario when the address names none, so it survives navigation, reloads and new tabs. */
  VITE_BATCH_FRONTEND_SANDBOX_SCENARIO?: unknown;
}

function currentViteEnv(): FrontendSandboxEnv {
  return ((import.meta as { env?: FrontendSandboxEnv }).env ?? {}) as FrontendSandboxEnv;
}

export function isFrontendSandboxEnabled(env: FrontendSandboxEnv = currentViteEnv()): boolean {
  return (
    env.DEV === true &&
    env.PROD !== true &&
    env.VITE_BATCH_FRONTEND_SANDBOX === FRONTEND_SANDBOX_MODE
  );
}

export function readFrontendSandboxScenario(search: string): FrontendSandboxScenario {
  const scenario =
    new URLSearchParams(search).get('sandboxScenario') ??
    currentViteEnv().VITE_BATCH_FRONTEND_SANDBOX_SCENARIO;
  return scenario && frontendSandboxScenarios.has(scenario as FrontendSandboxScenario)
    ? (scenario as FrontendSandboxScenario)
    : 'default';
}

export function getFrontendSandboxUser() {
  const scenario = readFrontendSandboxScenario(window.location.search);
  return {
    id: 'sandbox-tutor',
    email: 'sandbox.tutor@example.test',
    role:
      scenario === 'homework-admin' || scenario === 'prompt-editor' || scenario === 'offline'
        ? ('admin' as const)
        : ('user' as const),
    isActive: true,
    createdAt: '2026-07-03T00:00:00.000Z',
    updatedAt: '2026-07-03T00:00:00.000Z',
  };
}
