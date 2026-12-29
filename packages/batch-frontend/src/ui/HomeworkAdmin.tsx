import { ArrowUpRight, Check, FileText, RefreshCw } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import {
  HOMEWORK_MODELS,
  type HomeworkAdminOverview,
  type HomeworkGeneration,
  type HomeworkModel,
  type OrganizationQuota,
} from '@esl-pipeline/contracts';

import { useWorkspaceTimezone } from '../context/WorkspaceTimezoneContext';
import { fetchHomeworkAdmin, fetchOrganizationQuota, updateHomeworkModel } from '../utils/api';
import { formatTutorTime } from '../utils/tutor-time';
import './HomeworkAdmin.css';

const labels = {
  running: 'В работе',
  succeeded: 'Готово',
  failed: 'Ошибка',
  interrupted: 'Прервано',
  checking: 'Нет связи',
};
const names: Record<HomeworkModel, string> = {
  'gpt-6.3-astra': 'Astra 6.3',
  'gpt-6.1-sol': 'Sol 6.1',
  'gpt-5.6-luna': 'Luna 5.6',
};
const number = new Intl.NumberFormat('ru-RU');
const adminDateOptions: Intl.DateTimeFormatOptions = {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
};

function GenerationRow({ run, timezone }: { run: HomeworkGeneration; timezone: string | null }) {
  const seconds = Math.floor(run.durationMs / 1000);
  const responseId =
    run.responseId && /^resp_[a-zA-Z0-9_-]+$/.test(run.responseId) ? run.responseId : null;
  return (
    <tr>
      <td>{formatTutorTime(run.startedAt, timezone, adminDateOptions, 'ru-RU')}</td>
      <td>
        {run.actualModel ?? <span className="hw-muted">Запрошена {names[run.requestedModel]}</span>}
      </td>
      <td>{run.promptVersion}</td>
      <td>
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
      </td>
      <td>{run.tokens === null ? '—' : number.format(run.tokens)}</td>
      <td>
        <span className={`hw-status hw-${run.status}`}>
          {run.failureCode ? 'Ответ отклонён' : labels[run.status]}
        </span>
        {(run.status === 'failed' || run.status === 'interrupted') && (
          <div className="hw-muted">{run.id.slice(0, 8)}</div>
        )}
      </td>
      <td>
        {responseId ? (
          <a
            href={`https://platform.openai.com/logs/${responseId}`}
            target="_blank"
            rel="noreferrer"
          >
            Лог <ArrowUpRight size={14} aria-hidden="true" />
          </a>
        ) : (
          '—'
        )}
      </td>
    </tr>
  );
}

function Quota({
  data,
  timezone,
}: {
  data: OrganizationQuota | null | undefined;
  timezone: string | null;
}) {
  return (
    <section>
      <div className="hw-heading">
        <h2>Расход за сутки</h2>
        <a
          href="https://platform.openai.com/analytics/usage?range=today"
          target="_blank"
          rel="noreferrer"
        >
          Analytics <ArrowUpRight size={15} aria-hidden="true" />
        </a>
      </div>
      <p>Вся организация OpenAI · Data sharing incentive tier · с 00:00 UTC</p>
      <div className="hw-groups">
        {(
          [
            ['larger', 'Sol / Astra', 250000],
            ['efficient', 'Luna 5.6', 2500000],
          ] as const
        ).map(([id, title, limit]) => {
          const used = data?.[id];
          return (
            <div key={id}>
              <div className="hw-heading">
                <strong>{title}</strong>
                <span>
                  {used != null
                    ? `${number.format(used)} из ${number.format(limit)}`
                    : data === undefined
                      ? '—'
                      : 'Нет данных'}
                </span>
              </div>
              {used != null && <progress aria-label={title} value={used} max={limit} />}
              {used != null && used > limit && (
                <p className="hw-over">Лимит превышен на {number.format(used - limit)}</p>
              )}
            </div>
          );
        })}
      </div>
      <p>
        {data === undefined
          ? 'Загрузка…'
          : data === null
            ? 'Не удалось загрузить расход. Нажмите «Обновить».'
            : data.status === 'reported'
              ? `На ${formatTutorTime(data.asOf, timezone, adminDateOptions, 'ru-RU')}. Данные OpenAI могут поступать с задержкой.`
              : data.status === 'unconfigured'
                ? 'Доступ к Usage API организации не настроен.'
                : data.status === 'incomplete'
                  ? 'Нет полной разбивки по моделям и тарифам. Сверьте расход в Analytics.'
                  : 'Данные OpenAI временно недоступны.'}
      </p>
    </section>
  );
}

export default function HomeworkAdmin() {
  const timezone = useWorkspaceTimezone();
  const [data, setData] = useState<HomeworkAdminOverview>();
  const [quota, setQuota] = useState<OrganizationQuota | null>();
  const requestId = React.useRef(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pendingModel, setPendingModel] = useState<HomeworkModel | null>(null);
  const switchOpener = React.useRef<HTMLButtonElement | null>(null);
  const cancelSwitchButton = React.useRef<HTMLButtonElement>(null);
  const refresh = React.useCallback(() => {
    const id = ++requestId.current;
    setError('');
    setNotice('');
    setPendingModel(null);
    setBusy(true);
    setQuota(undefined);
    void fetchOrganizationQuota().then(
      (value) => {
        if (requestId.current === id) setQuota(value);
      },
      () => {
        if (requestId.current === id) setQuota(null);
      },
    );
    void fetchHomeworkAdmin()
      .then(
        (value) => {
          if (requestId.current === id) setData(value);
        },
        () => {
          if (requestId.current === id)
            setError('Не удалось загрузить настройки. Повторите попытку.');
        },
      )
      .finally(() => {
        if (requestId.current === id) setBusy(false);
      });
  }, []);
  useEffect(() => {
    refresh();
    return () => {
      requestId.current++;
    };
  }, [refresh]);
  const refocusSwitchOpener = React.useRef(false);
  useEffect(() => {
    if (pendingModel) cancelSwitchButton.current?.focus();
  }, [pendingModel]);
  useEffect(() => {
    // The confirmation closes under the keyboard; return focus once the model buttons re-enable.
    if (busy || !refocusSwitchOpener.current) return;
    refocusSwitchOpener.current = false;
    switchOpener.current?.focus();
  }, [busy]);
  function closeSwitch() {
    setPendingModel(null);
    switchOpener.current?.focus();
  }
  // The model applies to every user's next generation, so a switch is a two-step decision.
  async function changeModel(model: HomeworkModel) {
    if (!data || busy || data.model === model) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await updateHomeworkModel(model);
      setData({ ...data, model });
      setNotice(`Новые генерации будут использовать ${names[model]}.`);
    } catch {
      // The request may have been applied before its response was lost; show the saved model.
      try {
        const saved = await fetchHomeworkAdmin();
        setData(saved);
        setError('Не удалось подтвердить смену модели. Показана модель, сохранённая на сервере.');
      } catch {
        setError('Не удалось подтвердить смену модели. Обновите данные.');
      }
    } finally {
      setBusy(false);
      setPendingModel(null);
    }
  }
  return (
    <div className="hw-admin" lang="ru">
      <div className="hw-heading">
        <h1>Домашние задания</h1>
        <button type="button" disabled={busy} onClick={refresh}>
          <RefreshCw size={16} aria-hidden="true" />
          Обновить
        </button>
      </div>
      {error && <div role="alert">{error}</div>}
      <section>
        <div className="hw-heading">
          <h2>Модель генерации</h2>
          <Link to="/admin/prompts">
            <FileText size={16} aria-hidden="true" />
            Редактор промптов
          </Link>
        </div>
        <p>Действует на новые генерации всех пользователей.</p>
        <div className="hw-models">
          {HOMEWORK_MODELS.map((model) => (
            <button
              key={model}
              type="button"
              disabled={busy || !data}
              aria-pressed={data?.model === model}
              onClick={(event) => {
                if (!data) return;
                if (data.model === model) {
                  setPendingModel(null);
                  return;
                }
                switchOpener.current = event.currentTarget;
                setNotice('');
                setPendingModel(model);
              }}
            >
              {data?.model === model && <Check aria-hidden="true" size={16} />}
              {names[model]}
            </button>
          ))}
        </div>
        {pendingModel && data && (
          <div
            className="hw-confirm"
            role="group"
            aria-label="Подтверждение смены модели"
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !busy) {
                event.preventDefault();
                closeSwitch();
              }
            }}
          >
            <p>
              Переключить новые генерации всех пользователей на {names[pendingModel]}? Уже начатые
              генерации не изменятся.
            </p>
            <div className="hw-models">
              <button ref={cancelSwitchButton} type="button" disabled={busy} onClick={closeSwitch}>
                Отмена
              </button>
              <button
                type="button"
                className="hw-primary"
                disabled={busy}
                onClick={() => {
                  refocusSwitchOpener.current = true;
                  void changeModel(pendingModel);
                }}
              >
                Переключить на {names[pendingModel]}
              </button>
            </div>
          </div>
        )}
        <p className="hw-notice" role="status">
          {notice}
        </p>
      </section>
      <Quota data={quota} timezone={timezone} />
      <section>
        <h2>Последние генерации</h2>
        {data?.recent.length ? (
          <div className="hw-scroll">
            <table>
              <thead>
                <tr>
                  {['Начало', 'Модель', 'Промпт', 'Время', 'Токены', 'Статус', 'OpenAI'].map(
                    (col) => (
                      <th key={col}>{col}</th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {data.recent.map((run) => (
                  <GenerationRow key={run.id} run={run} timezone={timezone} />
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>{busy ? 'Загрузка…' : data ? 'Генераций пока нет.' : 'Данные недоступны.'}</p>
        )}
      </section>
    </div>
  );
}
