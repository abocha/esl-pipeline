import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';

import type { TemplateControlPlaneDto } from '@esl-pipeline/contracts';

import { useWorkspaceTimezone } from '../../context/WorkspaceTimezoneContext';
import type {
  TemplateContentOption,
  TemplateContentResponse,
  TemplateRevisionSummaryResponse,
} from '../../utils/api';
import {
  activateTemplateRevision,
  deleteTemplateContent,
  getTemplateRevision,
  importAndActivateShippedTemplate,
  listTemplateControlPlane,
  listTemplateRevisions,
  restoreTemplateRevision,
  setDefaultTemplateContent,
  upsertTemplateContent,
} from '../../utils/api';
import { formatTutorTime } from '../../utils/tutor-time';
import { useAssignmentNavigationGuard } from '../shell/assignment-navigation-guard';
import { StudioV2Dialog } from '../studio-v2/StudioV2Dialog';
import { ProductButton } from '../system/ProductButton';
import { TemplateContentComparison, TemplateControlPlane } from './TemplateControlPlane';
import './PromptTemplatesPage.css';

const REVISION_LIMIT = 25;
// Exact persisted legacy ID (spaces, not underscores). Keep its revisions in the DB.
const RETIRED_MARKDOWN_TEMPLATE_ID = 'hw prompt markdown block.md';
const CLEAN_TEMPLATE_STARTER_CONTENT = String.raw`## **System Prompt: ESL Homework Generator**

**Role & Scope**
You are an Expert ESL Content Assistant operating in a stateless backend runtime. Produce one complete homework assignment for one adult ESL student.

**Working Context Contract**
Treat the labeled context blocks appended after these instructions as the complete runtime context for this request.

**Context Priority Rules**
Use the runtime blocks in this order:
1. **[LATEST_TRANSCRIPT]**
2. **[TEACHER_NOTES]**
3. **[UNRESOLVED_ISSUES]**, **[RECENT_LESSON_MEMORY]**, **[RECENT_HOMEWORK_MEMORY]**
4. **[STUDENT_MEMORY_SNAPSHOT]**
5. **[FOUNDATIONAL_PROFILE]**

**Task-Specific Generation Rules**
1. Produce one coherent homework mission.
2. Use one primary input source.
3. If no input type is specified, default to \`generate\`.

**Output Formatting Rules**
- Return an AssignmentV1 object matching the supplied Structured Outputs JSON schema.
- Use typed fields and preserve the learner and source context.
`;

interface DecisionSpec {
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel: string;
  destructive: boolean;
}
type PendingDecision = DecisionSpec & { resolve: (confirmed: boolean) => void };

function PromptDecisionDialog({
  spec,
  onDecide,
}: {
  spec: DecisionSpec;
  onDecide: (confirmed: boolean) => void;
}) {
  const safeActionRef = useRef<HTMLButtonElement>(null);
  // The native modal focuses its close button first; start on the choice that changes nothing.
  useEffect(() => safeActionRef.current?.focus(), []);
  return (
    <StudioV2Dialog title={spec.title} onClose={() => onDecide(false)}>
      <div className="studio-v2-dialog__body">
        <p>{spec.body}</p>
        <div className="studio-v2-dialog__actions">
          <ProductButton
            ref={safeActionRef}
            type="button"
            variant="secondary"
            onClick={() => onDecide(false)}
          >
            {spec.cancelLabel}
          </ProductButton>
          <ProductButton
            type="button"
            variant={spec.destructive ? 'danger' : 'primary'}
            onClick={() => onDecide(true)}
          >
            {spec.confirmLabel}
          </ProductButton>
        </div>
      </div>
    </StudioV2Dialog>
  );
}

type TemplateBusyState =
  'loading' | 'saving' | 'creating' | 'restoring' | 'activating' | 'defaulting' | 'archiving';

function getRevisionLabel(revision: TemplateRevisionSummaryResponse): string {
  return revision.versionLabel || `v${revision.versionNumber ?? '?'}`;
}

/** Client mirror of the backend's template ID normalization, used only to warn before overwriting. */
function normalizeTemplateIdForComparison(id: string): string {
  const raw = id.replaceAll('\\', '/').replace(/^\/+/, '').trim();
  const segments: string[] = [];
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..' && segments.length && segments.at(-1) !== '..') segments.pop();
    else segments.push(segment);
  }
  return `${segments.join('/')}${raw.endsWith('/') && segments.length ? '/' : ''}`;
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export const PromptTemplatesPage: React.FC = () => {
  const timezone = useWorkspaceTimezone();
  const formatDateTime = (value?: string | null) => formatTutorTime(value, timezone);
  const [templates, setTemplates] = useState<TemplateContentOption[]>([]);
  // Includes templates this page hides, so Create cannot silently replace them.
  const [catalogTemplateIds, setCatalogTemplateIds] = useState<ReadonlySet<string>>(new Set());
  const [defaultTemplateId, setDefaultTemplateId] = useState<string | null>(null);
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [newTemplateId, setNewTemplateId] = useState('');
  const [currentTemplate, setCurrentTemplate] = useState<TemplateContentResponse | null>(null);
  const [controlPlane, setControlPlane] = useState<TemplateControlPlaneDto | null>(null);
  const [inspectedRevision, setInspectedRevision] = useState<{
    id: string;
    content: string;
    label: string;
  } | null>(null);
  const inspectionRequestRef = useRef(0);
  const [editorText, setEditorText] = useState('');
  const [loadedText, setLoadedText] = useState('');
  const [revisions, setRevisions] = useState<TemplateRevisionSummaryResponse[]>([]);
  const [revisionTotal, setRevisionTotal] = useState<number | null>(0);
  const [busy, setBusy] = useState<TemplateBusyState | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listFailed, setListFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const templateDirty = useMemo(() => editorText !== loadedText, [editorText, loadedText]);
  const selectedTemplateLabel =
    templates.find((template) => template.id === selectedTemplateId)?.label ??
    currentTemplate?.label ??
    selectedTemplateId;
  const selectedTemplateIsDefault =
    Boolean(selectedTemplateId) && selectedTemplateId === defaultTemplateId;

  const [decision, setDecision] = useState<PendingDecision | null>(null);
  const decisionRef = useRef<PendingDecision | null>(null);
  const templateDirtyRef = useRef(templateDirty);
  templateDirtyRef.current = templateDirty;

  const askDecision = useCallback((spec: DecisionSpec): Promise<boolean> => {
    if (decisionRef.current) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      decisionRef.current = { ...spec, resolve };
      setDecision(decisionRef.current);
    });
  }, []);

  const settleDecision = useCallback((confirmed: boolean) => {
    const pending = decisionRef.current;
    decisionRef.current = null;
    setDecision(null);
    pending?.resolve(confirmed);
  }, []);

  useEffect(() => () => decisionRef.current?.resolve(false), []);

  const selectedTemplateLabelRef = useRef(selectedTemplateLabel);
  selectedTemplateLabelRef.current = selectedTemplateLabel || 'this template';
  const confirmDiscardDirty = useCallback(
    async (): Promise<boolean> =>
      !templateDirtyRef.current ||
      askDecision({
        title: 'Discard unsaved changes?',
        body: `Your edits to ${selectedTemplateLabelRef.current} have not been saved.`,
        confirmLabel: 'Discard changes',
        cancelLabel: 'Keep editing',
        destructive: true,
      }),
    [askDecision],
  );
  const unsavedNote = () => (templateDirtyRef.current ? ' Unsaved edits will be discarded.' : '');
  /** These actions change what every new prompt package for this template uses. */
  const confirmActivation = (title: string, body: string, confirmLabel: string) =>
    askDecision({
      title,
      body: `${body}${unsavedNote()}`,
      confirmLabel,
      cancelLabel: 'Cancel',
      destructive: false,
    });
  const activeLabel = () => controlPlane?.active?.versionLabel;
  const revisionLabel = (revisionId: string) => {
    const listed = revisions.find((revision) => revision.id === revisionId);
    if (listed) return getRevisionLabel(listed);
    const shipped = controlPlane?.shipped?.matchingRevision;
    return shipped?.id === revisionId ? shipped.versionLabel : 'this revision';
  };
  const replacing = () => (activeLabel() ? ` instead of ${activeLabel()}` : '');

  const pathnameRef = useRef('');
  pathnameRef.current = useLocation().pathname;
  // Workspace links, history navigation and logout all consult this guard through the shell.
  // Following the active Prompts link keeps this page and its draft, so it needs no decision.
  const confirmLeave = useCallback(
    async (nextPathname?: string) => nextPathname === pathnameRef.current || confirmDiscardDirty(),
    [confirmDiscardDirty],
  );
  useAssignmentNavigationGuard(confirmLeave);

  useEffect(() => {
    if (!templateDirty) return;
    const keepDraft = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', keepDraft);
    return () => window.removeEventListener('beforeunload', keepDraft);
  }, [templateDirty]);

  const loadTemplate = useCallback(
    async (
      templateId: string,
      options: {
        commitSelection?: boolean;
        state?: TemplateControlPlaneDto;
        preserveDisplayedTemplate?: boolean;
        preserveDraft?: boolean;
      } = {},
    ): Promise<boolean> => {
      const requestId = ++requestIdRef.current;
      inspectionRequestRef.current++;
      if (!options.preserveDisplayedTemplate) {
        setInspectedRevision(null);
        setControlPlane(null);
      }
      if (!templateId) {
        setSelectedTemplateId('');
        setCurrentTemplate(null);
        setEditorText('');
        setLoadedText('');
        setRevisions([]);
        setRevisionTotal(0);
        setError(null);
        return true;
      }

      if (!options.preserveDraft) setBusy('loading');
      setError(null);
      try {
        const state =
          options.state ??
          (await listTemplateControlPlane()).items.find((item) => item.templateId === templateId);
        if (!state) throw new Error('Template is no longer available. Refresh the catalog.');
        const template: TemplateContentResponse = {
          id: state.templateId,
          label: state.label,
          content: state.active?.content ?? '',
          currentRevisionId: state.active?.id ?? null,
          updatedAt: state.active?.createdAt ?? null,
        };
        if (requestId !== requestIdRef.current) return false;
        // The post-save catalog is current even if the separate history request fails.
        if (options.preserveDraft) {
          setControlPlane(state);
          setCurrentTemplate(template);
          setLoadedText(template.content);
        }
        const revisionList = state.databasePresent
          ? await listTemplateRevisions(templateId, {
              limit: REVISION_LIMIT,
              offset: 0,
              order: 'desc',
            })
          : { items: [], total: 0 };
        if (requestId !== requestIdRef.current) return false;
        if (options.commitSelection) {
          setSelectedTemplateId(templateId);
        }
        setInspectedRevision(null);
        setControlPlane(state);
        setCurrentTemplate(template);
        if (!options.preserveDraft) {
          setEditorText(template.content ?? '');
          setLoadedText(template.content ?? '');
        }
        setRevisions(revisionList.items ?? []);
        setRevisionTotal(revisionList.total);
        return true;
      } catch (loadError) {
        if (requestId !== requestIdRef.current) return false;
        setError(getErrorMessage(loadError, 'Unable to load selected template.'));
        return false;
      } finally {
        if (requestId === requestIdRef.current && !options.preserveDraft) {
          setBusy(null);
        }
      }
    },
    [],
  );

  const loadTemplates = useCallback(
    async (
      preferredTemplateId?: string,
      options: { loadSelectedTemplate?: boolean; refreshing?: boolean; afterSave?: boolean } = {},
    ) => {
      setListLoading(true);
      setListFailed(false);
      setError(null);
      try {
        const response = await listTemplateControlPlane();
        const nextTemplates = response.items
          .filter(
            (item) =>
              item.templateId !== RETIRED_MARKDOWN_TEMPLATE_ID ||
              item.templateId === response.defaultTemplateId ||
              item.active !== null ||
              item.shipped !== null,
          )
          .map((item) => ({
            id: item.templateId,
            label: item.label,
          }));
        const nextSelected =
          [preferredTemplateId, response.defaultTemplateId].find(
            (id) => id && nextTemplates.some((template) => template.id === id),
          ) ??
          nextTemplates[0]?.id ??
          '';

        if (options.afterSave && nextSelected !== preferredTemplateId) {
          throw new Error('Saved template is missing from the catalog.');
        }
        setDefaultTemplateId(response.defaultTemplateId ?? null);
        setTemplates(nextTemplates);
        setCatalogTemplateIds(
          new Set(response.items.map((item) => normalizeTemplateIdForComparison(item.templateId))),
        );

        if (nextSelected && options.loadSelectedTemplate !== false) {
          const state = response.items.find((item) => item.templateId === nextSelected);
          await loadTemplate(nextSelected, {
            commitSelection: true,
            state,
            preserveDisplayedTemplate:
              options.afterSave || (options.refreshing && nextSelected === preferredTemplateId),
            preserveDraft: options.afterSave,
          });
          return state;
        } else if (!nextSelected) {
          await loadTemplate('');
        } else {
          setSelectedTemplateId(nextSelected);
        }
      } catch (listError) {
        setListFailed(true);
        setError(getErrorMessage(listError, 'Unable to load prompt templates.'));
      } finally {
        setListLoading(false);
      }
    },
    [loadTemplate],
  );

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  const handleSelectedTemplateChange = async (event: React.ChangeEvent<HTMLSelectElement>) => {
    const nextTemplateId = event.target.value;
    if (nextTemplateId === selectedTemplateId) return;
    if (!(await confirmDiscardDirty())) return;

    setSuccess(null);
    void loadTemplate(nextTemplateId, { commitSelection: true });
  };

  const newTemplateExists =
    newTemplateId.trim() !== '' &&
    catalogTemplateIds.has(normalizeTemplateIdForComparison(newTemplateId));

  const handleCreateTemplate = async () => {
    const templateId = newTemplateId.trim();
    if (!templateId) {
      setError('Template ID is required.');
      return;
    }
    // Saving to an existing ID would replace its active content with the starter scaffold.
    if (newTemplateExists) return;
    if (!(await confirmDiscardDirty())) return;

    setBusy('creating');
    setError(null);
    setSuccess(null);
    try {
      const created = await upsertTemplateContent(templateId, CLEAN_TEMPLATE_STARTER_CONTENT);
      setNewTemplateId('');
      setSuccess(`Template ${created.id} created.`);
      await loadTemplates(created.id);
      await loadTemplate(created.id);
    } catch (createError) {
      setError(getErrorMessage(createError, 'Unable to create template.'));
    } finally {
      setBusy(null);
    }
  };

  const handleSaveTemplate = async () => {
    if (!selectedTemplateId) {
      setError('Select a template before saving content.');
      return;
    }

    const submittedText = editorText;
    setBusy('saving');
    setError(null);
    setSuccess(null);
    try {
      const saved = await upsertTemplateContent(selectedTemplateId, submittedText);
      const savedText = saved.content ?? '';
      setCurrentTemplate(saved);
      setLoadedText(savedText);
      inspectionRequestRef.current++;
      setInspectedRevision(null);
      setControlPlane(null);
      setRevisions([]);
      setRevisionTotal(null);
      // The save response is the baseline until the catalog confirms what is active.
      setEditorText((draft) => (draft === submittedText ? savedText : draft));
      const refreshed = await loadTemplates(saved.id, { afterSave: true });
      const activeChanged =
        refreshed &&
        ((refreshed.active?.id ?? null) !== saved.currentRevisionId ||
          (refreshed.active?.content ?? '') !== savedText);
      setSuccess(
        activeChanged
          ? 'Template saved. The active revision has since changed.'
          : 'Template saved.',
      );
    } catch (saveError) {
      setError(getErrorMessage(saveError, 'Unable to save template.'));
    } finally {
      setBusy(null);
    }
  };

  const handleRestoreRevision = async (revisionId: string) => {
    if (!selectedTemplateId) return;
    const label = revisionLabel(revisionId);
    const confirmed = await confirmActivation(
      `Restore ${label}?`,
      `This adds a new active revision with the content of ${label}. New prompt packages for ${selectedTemplateLabelRef.current} will use it${replacing()}.`,
      'Restore',
    );
    if (!confirmed) return;

    setBusy('restoring');
    setError(null);
    setSuccess(null);
    try {
      const restored = await restoreTemplateRevision(selectedTemplateId, revisionId);
      setCurrentTemplate(restored);
      setEditorText(restored.content ?? '');
      setLoadedText(restored.content ?? '');
      const revisionList = await listTemplateRevisions(restored.id, {
        limit: REVISION_LIMIT,
        offset: 0,
        order: 'desc',
      });
      setRevisions(revisionList.items ?? []);
      await loadTemplate(restored.id);
      setSuccess('Template revision restored.');
      await loadTemplates(restored.id, { loadSelectedTemplate: false });
    } catch (restoreError) {
      setError(getErrorMessage(restoreError, 'Unable to restore template revision.'));
    } finally {
      setBusy(null);
    }
  };

  const handleActivateRevision = async (revisionId: string) => {
    if (!selectedTemplateId) return;
    const label = revisionLabel(revisionId);
    const confirmed = await confirmActivation(
      `Activate ${label}?`,
      `New prompt packages for ${selectedTemplateLabelRef.current} will use ${label}${replacing()}.`,
      `Activate ${label}`,
    );
    if (!confirmed) return;

    setBusy('activating');
    setError(null);
    setSuccess(null);
    try {
      await activateTemplateRevision(selectedTemplateId, revisionId);
      await loadTemplate(selectedTemplateId);
      setSuccess('Template revision activated.');
      await loadTemplates(selectedTemplateId, { loadSelectedTemplate: false });
    } catch (activateError) {
      setError(getErrorMessage(activateError, 'Unable to activate template revision.'));
    } finally {
      setBusy(null);
    }
  };

  const handleImportAndActivate = async () => {
    if (!selectedTemplateId || isBusy) return;
    const confirmed = await confirmActivation(
      'Import and activate shipped content?',
      `New prompt packages for ${selectedTemplateLabelRef.current} will use the shipped content${replacing()}.`,
      'Import & activate',
    );
    if (!confirmed) return;
    setBusy('activating');
    setError(null);
    setSuccess(null);
    try {
      await importAndActivateShippedTemplate(selectedTemplateId);
    } catch (importError) {
      const message = getErrorMessage(importError, 'Import and activation could not be completed.');
      const refreshed = await loadTemplate(selectedTemplateId);
      setError(
        `${message}${refreshed ? '' : ' Persisted state could not be refreshed. Reload the page before retrying.'}`,
      );
      setBusy(null);
      return;
    }
    const refreshed = await loadTemplate(selectedTemplateId);
    if (refreshed) setSuccess('Shipped template imported and activated.');
    else
      setError(
        'Import and activation completed, but persisted state could not be refreshed. Reload the page.',
      );
    setBusy(null);
  };

  const handleArchiveTemplate = async () => {
    if (!selectedTemplateId) return;
    const confirmed = await askDecision({
      title: `Archive ${selectedTemplateLabelRef.current}?`,
      body: `New prompt packages cannot use it until a revision is activated again. Revision history is preserved.${unsavedNote()}`,
      confirmLabel: 'Archive template',
      cancelLabel: 'Cancel',
      destructive: true,
    });
    if (!confirmed) return;

    const archivedId = selectedTemplateId;
    setBusy('archiving');
    setError(null);
    setSuccess(null);
    try {
      await deleteTemplateContent(archivedId);
      setSelectedTemplateId('');
      setCurrentTemplate(null);
      setEditorText('');
      setLoadedText('');
      setRevisions([]);
      setSuccess(`Template ${archivedId} archived.`);
      await loadTemplates();
    } catch (archiveError) {
      setError(getErrorMessage(archiveError, 'Unable to archive template.'));
    } finally {
      setBusy(null);
    }
  };

  const handleMakeDefaultTemplate = async () => {
    if (!selectedTemplateId) return;
    const previous = templates.find((template) => template.id === defaultTemplateId)?.label;
    // The editor is not reloaded, so a draft is kept.
    const confirmed = await askDecision({
      title: `Make ${selectedTemplateLabelRef.current} the default?`,
      body: `New assignments will use ${selectedTemplateLabelRef.current} by default${previous ? ` instead of ${previous}` : ''}.`,
      confirmLabel: 'Make default',
      cancelLabel: 'Cancel',
      destructive: false,
    });
    if (!confirmed) return;

    setBusy('defaulting');
    setError(null);
    setSuccess(null);
    try {
      const updated = await setDefaultTemplateContent(selectedTemplateId);
      setDefaultTemplateId(updated.id);
      setSuccess(`${updated.label} is now the default template.`);
      await loadTemplates(updated.id, { loadSelectedTemplate: false });
    } catch (defaultError) {
      setError(getErrorMessage(defaultError, 'Unable to update the default template.'));
    } finally {
      setBusy(null);
    }
  };

  const handleOlderRevisions = async () => {
    const templateId = selectedTemplateId;
    const requestId = requestIdRef.current;
    setBusy('loading');
    try {
      const page = await listTemplateRevisions(templateId, {
        limit: REVISION_LIMIT,
        offset: revisions.length,
        order: 'desc',
      });
      if (requestId === requestIdRef.current) {
        setRevisions((current) => [
          ...current,
          ...page.items.filter((item) => !current.some((revision) => revision.id === item.id)),
        ]);
        setRevisionTotal(page.total);
      }
    } catch (error) {
      if (requestId === requestIdRef.current)
        setError(getErrorMessage(error, 'Unable to load older revisions.'));
    } finally {
      if (requestId === requestIdRef.current) setBusy(null);
    }
  };

  const handleInspectRevision = async (revisionId: string) => {
    const requestId = ++inspectionRequestRef.current;
    setInspectedRevision(null);
    try {
      const revision = await getTemplateRevision(selectedTemplateId, revisionId);
      if (requestId !== inspectionRequestRef.current) return;
      setInspectedRevision({
        id: revision.id,
        content: revision.content,
        label: getRevisionLabel(revision),
      });
    } catch (error) {
      if (requestId === inspectionRequestRef.current)
        setError(getErrorMessage(error, 'Unable to inspect revision.'));
    }
  };

  const isBusy = busy !== null || listLoading;
  const hasTemplates = templates.length > 0;

  const handleRefresh = async () => {
    if (!(await confirmDiscardDirty())) return;
    void loadTemplates(selectedTemplateId, { refreshing: true });
  };

  return (
    <section className="prompt-templates-page">
      <header className="prompt-templates-hero">
        <div>
          <span className="prompt-templates-kicker">Administration</span>
          <h1>Prompts</h1>
          <p>Inspect shipped content, activate revisions, and manage prompt history.</p>
        </div>
        <button
          type="button"
          className="prompt-templates-secondary"
          onClick={() => void handleRefresh()}
          disabled={isBusy}
        >
          {listLoading ? 'Refreshing...' : 'Refresh'}
        </button>
      </header>

      <div className="prompt-templates-layout">
        <aside className="prompt-templates-sidebar" aria-label="Assignment template controls">
          <section className="prompt-templates-panel">
            <header>
              <span className="prompt-templates-section-label">Active template</span>
              <h2>Selection</h2>
            </header>
            {hasTemplates ? (
              <label className="prompt-templates-field">
                Template
                <select
                  value={selectedTemplateId}
                  onChange={(event) => void handleSelectedTemplateChange(event)}
                  disabled={isBusy}
                >
                  {templates.map((template) => (
                    <option key={template.id} value={template.id}>
                      {template.label} ({template.id})
                      {template.id === defaultTemplateId ? ' - default' : ''}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <div className="prompt-templates-live" role="status" aria-label="Template catalog">
              {hasTemplates ? null : listLoading ? (
                <p className="prompt-templates-muted">Loading assignment templates…</p>
              ) : listFailed ? null : (
                <div className="prompt-templates-empty-small">
                  <strong>No active assignment templates</strong>
                  <span>Create one from the starter scaffold to unblock generation.</span>
                </div>
              )}
            </div>
          </section>

          <section className="prompt-templates-panel">
            <header>
              <span className="prompt-templates-section-label">New template</span>
              <h2>Create</h2>
            </header>
            <label className="prompt-templates-field">
              New template ID
              <input
                value={newTemplateId}
                onChange={(event) => setNewTemplateId(event.target.value)}
                placeholder="hw/custom-template.md"
                disabled={isBusy}
                aria-invalid={newTemplateExists || undefined}
                aria-describedby={newTemplateExists ? 'prompt-template-id-exists' : undefined}
              />
            </label>
            {newTemplateExists ? (
              <p id="prompt-template-id-exists" className="prompt-templates-field-error">
                This ID is already in use. Choose another ID; to change that template, edit it
                instead.
              </p>
            ) : null}
            <button
              type="button"
              className="prompt-templates-primary"
              onClick={() => void handleCreateTemplate()}
              disabled={isBusy || !newTemplateId.trim() || newTemplateExists}
            >
              {busy === 'creating' ? 'Creating...' : 'Create Template'}
            </button>
          </section>
        </aside>

        <div className="prompt-templates-editor-panel">
          {controlPlane ? (
            <TemplateControlPlane
              state={controlPlane}
              busy={isBusy}
              onActivate={(id) => void handleActivateRevision(id)}
              onImportAndActivate={() => void handleImportAndActivate()}
            />
          ) : null}
          <section className="prompt-templates-editor-surface">
            <header className="prompt-templates-editor-header">
              <div>
                <span className="prompt-templates-section-label">Editor</span>
                <h2>{selectedTemplateLabel || 'No template selected'}</h2>
                <p>{currentTemplate?.id ?? 'Create or select an assignment template.'}</p>
              </div>
              <div className="prompt-templates-status-stack">
                {currentTemplate?.currentRevisionId ? (
                  <span className="prompt-templates-pill">Active revision</span>
                ) : null}
                {selectedTemplateIsDefault ? (
                  <span className="prompt-templates-pill success">Default</span>
                ) : null}
                {templateDirty ? (
                  <span className="prompt-templates-pill warning">Unsaved</span>
                ) : null}
              </div>
            </header>

            <p className="prompt-templates-alert error prompt-templates-live" role="alert">
              {error}
            </p>
            <p className="prompt-templates-alert success prompt-templates-live" role="status">
              {success}
            </p>

            <details className="prompt-control-editor">
              <summary>Edit template content</summary>
              <p>
                Saving an operator edit activates that content immediately. It does not change the
                shipped asset.
              </p>
              <label className="prompt-templates-editor-field">
                Template content
                <textarea
                  value={editorText}
                  onChange={(event) => setEditorText(event.target.value)}
                  rows={22}
                  disabled={
                    !selectedTemplateId ||
                    (busy !== 'saving' && (listLoading || busy === 'loading'))
                  }
                  placeholder="Select a template to edit."
                />
              </label>

              <div className="prompt-templates-actions">
                <button
                  type="button"
                  className="prompt-templates-primary"
                  onClick={() => void handleSaveTemplate()}
                  disabled={!selectedTemplateId || isBusy || !templateDirty}
                >
                  {busy === 'saving' ? 'Saving...' : 'Save Template'}
                </button>
              </div>
            </details>
            <div className="prompt-templates-actions">
              <button
                type="button"
                className="prompt-templates-secondary danger"
                onClick={() => void handleArchiveTemplate()}
                disabled={!selectedTemplateId || isBusy || !controlPlane?.active}
              >
                {busy === 'archiving' ? 'Archiving...' : 'Archive Template'}
              </button>
              <button
                type="button"
                className="prompt-templates-secondary"
                onClick={() => void handleMakeDefaultTemplate()}
                disabled={
                  !selectedTemplateId ||
                  isBusy ||
                  selectedTemplateIsDefault ||
                  !controlPlane?.active
                }
              >
                {busy === 'defaulting' ? 'Updating default...' : 'Make Default'}
              </button>
              {currentTemplate?.updatedAt ? (
                <span className="prompt-templates-muted">
                  Updated {formatDateTime(currentTemplate.updatedAt)}
                </span>
              ) : null}
            </div>
          </section>

          <section className="prompt-templates-revisions-surface" aria-label="Template revisions">
            <header>
              <span className="prompt-templates-section-label">Version history</span>
              <h2>Versions</h2>
            </header>
            {inspectedRevision ? (
              <TemplateContentComparison
                active={controlPlane?.active?.content ?? ''}
                proposed={inspectedRevision.content}
                label={inspectedRevision.label}
              />
            ) : null}
            {revisions.length > 0 ? (
              <div className="prompt-templates-revision-list">
                {revisions.map((revision) => {
                  const label = getRevisionLabel(revision);
                  return (
                    <article key={revision.id} className="prompt-templates-revision-row">
                      <div>
                        <strong>{label}</strong>
                        <span>
                          {revision.status ?? 'unknown'} · {revision.source}
                        </span>
                        <small>
                          Created {formatDateTime(revision.createdAt)} · Activated{' '}
                          {formatDateTime(revision.activatedAt)}
                        </small>
                        <code title={revision.contentHash}>
                          {revision.contentHash.slice(0, 12)}
                        </code>
                        {revision.restoredFromRevisionId ? (
                          <small>Restored from {revision.restoredFromRevisionId}</small>
                        ) : null}
                      </div>
                      <div className="prompt-templates-revision-actions">
                        <button
                          type="button"
                          className="prompt-templates-secondary"
                          disabled={isBusy}
                          onClick={() => void handleInspectRevision(revision.id)}
                        >
                          Inspect {label}
                        </button>
                        <button
                          type="button"
                          className="prompt-templates-secondary"
                          onClick={() => void handleRestoreRevision(revision.id)}
                          disabled={isBusy || !controlPlane?.databasePresent}
                        >
                          Restore
                        </button>
                        <details className="prompt-templates-support-actions">
                          <summary>More actions</summary>
                          <button
                            type="button"
                            className="prompt-templates-secondary"
                            onClick={() => void handleActivateRevision(revision.id)}
                            disabled={isBusy}
                          >
                            Activate {label}
                          </button>
                        </details>
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : revisionTotal !== null ? (
              <p className="prompt-templates-muted">No template revisions to show.</p>
            ) : null}
            {revisionTotal !== null && revisions.length < revisionTotal ? (
              <button
                type="button"
                className="prompt-templates-secondary"
                disabled={isBusy}
                onClick={() => void handleOlderRevisions()}
              >
                Load older revisions
              </button>
            ) : null}
          </section>
        </div>
      </div>
      {decision ? <PromptDecisionDialog spec={decision} onDecide={settleDecision} /> : null}
    </section>
  );
};
