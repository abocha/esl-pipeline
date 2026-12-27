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
    activatedAt: string;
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
      createdBy: 'sandbox-tutor',
      restoredFromRevisionId: null,
    };
  }

  const shipped = revision(1, shippedContent, '2026-12-01T10:00:00.000Z');
  let active = revision(2, activeContent, '2026-12-03T10:00:00.000Z');
  const history = [{ ...shipped, status: 'deprecated' as const, deprecatedAt: active.createdAt }];

  return {
    catalog(): TemplateControlPlaneListDto {
      const matchingRevision = [active, ...history].find(
        (item) => item.content === shipped.content,
      );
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
            drift: active.content === shipped.content ? 'in_sync' : 'update_available',
          },
        ],
      };
    },
    revisions() {
      return [active, ...history];
    },
    save(content: string): TemplateContentResponse {
      const timestamp = new Date().toISOString();
      const matchingRevision = [active, ...history].find((item) => item.content === content);
      history.unshift({ ...active, status: 'deprecated', deprecatedAt: timestamp });
      active = revision(history.length + 1, content, timestamp);
      active.contentHash = matchingRevision?.contentHash ?? active.contentHash;
      return {
        id: sandboxPromptTemplateId,
        label,
        content: active.content,
        currentRevisionId: active.id,
        updatedAt: active.createdAt,
      };
    },
  };
}
