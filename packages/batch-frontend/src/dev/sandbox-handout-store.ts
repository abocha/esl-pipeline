import type { AssignmentV1 } from '@esl-pipeline/contracts';

// A simulated share stays in this browser, so its link opens in a new tab and nowhere else.
const STORAGE_KEY = 'esl-sandbox-handouts';
const KEPT = 12;

function read(): [id: string, assignment: AssignmentV1][] {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
  } catch {
    return [];
  }
}

export function saveSandboxHandout(id: string, assignment: AssignmentV1) {
  const kept = read().filter(([known]) => known !== id);
  localStorage.setItem(STORAGE_KEY, JSON.stringify([...kept, [id, assignment]].slice(-KEPT)));
}

export function loadSandboxHandout(id: string): AssignmentV1 | null {
  return read().find(([known]) => known === id)?.[1] ?? null;
}

export function sandboxHandoutUrl(id: string) {
  return `${window.location.origin}/?sandboxHandout=${encodeURIComponent(id)}`;
}
