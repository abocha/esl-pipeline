import type { TemplateControlPlaneListDto } from '@esl-pipeline/contracts';

import type { TemplateContentResponse, TemplateRevisionDetailResponse } from '../utils/api';

export const sandboxPromptTemplateId = 'hw/sandbox-conversation.md';
const label = 'Conversation practice';
const shippedContent = `# Conversation practice
Use the lesson transcript to choose one everyday speaking situation.
Write one model answer and three follow-up questions.`;
const activeContent = `# Conversation practice
Use the lesson transcript to choose one everyday speaking situation.
Write one model answer and two follow-up questions.
Close with a short self-check.`;

export function createPromptEditorSandbox() {
  function revision(
    version: number,
    content: string,
    createdAt: string,
  ): TemplateRevisionDetailResponse & {
    status: 'active' | 'deprecated';
    versionLabel: string;
    activatedAt: string | null;
    deprecatedAt: string | null;
  } {
    return {
      id: `sandbox-prompt-v${version}`,
      templateId: sandboxPromptTemplateId,
      versionNumber: version,
      versionLabel: `v${version}`,
      content,
      // Synthetic hashes distinguish fixture content in the UI.
      contentHash: version.toString(16).padEnd(64, '0'),
      status: 'active',
      source: version === 1 ? 'create' : 'update',
      createdAt,
      activatedAt: createdAt,
      deprecatedAt: null,
      createdBy: 'sandbox-tutor',
      restoredFromRevisionId: null,
    };
  }

  const shipped = revision(1, shippedContent, '2026-12-01T10:00:00.000Z');
  const initialActive = revision(2, activeContent, '2026-12-03T10:00:00.000Z');
  let history = [
    initialActive,
    {
      ...shipped,
      status: 'deprecated' as const,
      activatedAt: null,
      deprecatedAt: initialActive.createdAt,
    },
  ];

  const now = () => new Date().toISOString();
  function activate(next: (typeof history)[number], insert: boolean) {
    const timestamp = now();
    if (insert) history.unshift(next);
    history = history.map((item) => {
      if (item.id === next.id) {
        return { ...item, status: 'active', activatedAt: timestamp, deprecatedAt: null };
      }
      if (item.status === 'active') {
        return { ...item, status: 'deprecated', activatedAt: null, deprecatedAt: timestamp };
      }
      return item;
    });
    return history.find((item) => item.id === next.id) ?? next;
  }
  function toContent(active: (typeof history)[number]): TemplateContentResponse {
    return {
      id: sandboxPromptTemplateId,
      label,
      content: active.content,
      currentRevisionId: active.id,
      updatedAt: active.createdAt,
    };
  }

  return {
    catalog(): TemplateControlPlaneListDto {
      const active = history.find((item) => item.status === 'active') ?? null;
      const matchingRevision = history.find((item) => item.content === shipped.content);
      return {
        defaultTemplateId: sandboxPromptTemplateId,
        items: [
          {
            templateId: sandboxPromptTemplateId,
            label,
            databasePresent: true,
            active,
            shipped: {
              content: shipped.content,
              contentHash: shipped.contentHash,
              matchingRevision: matchingRevision ?? null,
              imported: true,
            },
            drift: active?.content === shipped.content ? 'in_sync' : 'update_available',
          },
        ],
      };
    },
    revisions() {
      return [...history];
    },
    save(content: string): TemplateContentResponse {
      // History stays in creation order when a save reactivates older content.
      const matchingRevision = history.find((item) => item.content === content);
      return toContent(
        activate(
          matchingRevision ?? revision(history.length + 1, content, now()),
          !matchingRevision,
        ),
      );
    },
    /** Mirrors the backend: activation switches the active revision without creating one. */
    activateRevision(revisionId: string) {
      const target = history.find((item) => item.id === revisionId);
      return target ? activate(target, false) : null;
    },
    /** Mirrors the backend: restore always records a new revision copied from the old one. */
    restoreRevision(revisionId: string): TemplateContentResponse | null {
      const source = history.find((item) => item.id === revisionId);
      if (!source) return null;
      const restored = {
        ...revision(history.length + 1, source.content, now()),
        contentHash: source.contentHash,
        source: 'restore' as const,
        restoredFromRevisionId: source.id,
      };
      return toContent(activate(restored, true));
    },
  };
}
