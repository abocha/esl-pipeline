interface TutorIncomeReport {
  scope?: 'business' | 'active_assigned_learners';
  timezone: string;
  period: { fromDate: string; toExclusiveDate: string };
  cashReceived: readonly { currency: string; amountMinor: number }[];
  dailyCashReceived: readonly {
    date: string;
    currency: string;
    amountMinor: number;
    paymentCount: number;
  }[];
  taughtValue: { currency: string; amountMinor: number | null };
  creditProjection: {
    from: string;
    toExclusive: string;
    students: readonly {
      coveredLessons: number;
      uncoveredLessons: number;
      unknownChargeLessons: number;
      existingDeficitCredits: number;
      firstUncoveredLesson: { localDate: string } | null;
    }[];
  };
}

const DAY_MS = 86_400_000;
const count = new Intl.NumberFormat('ru-RU');
const money = new Intl.NumberFormat('ru-RU', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const escapedCharacters: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

function escapeText(value: string): string {
  return value.replace(/[&<>]/g, (character) => escapedCharacters[character] ?? character);
}

// Business displays ledger amounts as hundredths with a separate currency code.
function formatAmount(amountMinor: number, currency: string): string {
  return `${money.format(amountMinor / 100)} ${escapeText(currency)}`;
}

export function renderTutorIncomeInfographic(report: TutorIncomeReport): string {
  const from = Date.parse(report.period.fromDate);
  const end = Date.parse(report.period.toExclusiveDate);
  const days = (end - from) / DAY_MS;
  const lastDate = new Date(end - DAY_MS).toISOString().slice(0, 10);
  const workspaceDay = new Intl.DateTimeFormat('ru-RU', {
    timeZone: report.timezone,
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  let covered = 0;
  let uncovered = 0;
  let unknownCharge = 0;
  let deficit = 0;
  let firstUncovered: string | null = null;
  for (const student of report.creditProjection.students) {
    covered += student.coveredLessons;
    uncovered += student.uncoveredLessons;
    unknownCharge += student.unknownChargeLessons;
    deficit += student.existingDeficitCredits;
    const date = student.firstUncoveredLesson?.localDate;
    if (date && (!firstUncovered || date < firstUncovered)) firstUncovered = date;
  }

  const cashSections = report.cashReceived
    .map(({ currency, amountMinor }) => {
      const daily = report.dailyCashReceived.filter((row) => row.currency === currency);
      if (!daily.length) {
        return `<section><h3>${formatAmount(amountMinor, currency)}</h3><p>Поступлений за этот период нет.</p></section>`;
      }
      const max = Math.max(...daily.map((row) => row.amountMinor));
      const bars = daily
        .map((row) => {
          const column = (Date.parse(row.date) - from) / DAY_MS + 1;
          return `<span style="grid-column:${column};height:${(row.amountMinor / max) * 100}%"></span>`;
        })
        .join('');
      const rows = daily
        .map(
          (row) =>
            `<tr><td>${escapeText(row.date)}</td><td>${formatAmount(
              row.amountMinor,
              currency,
            )}</td><td>${count.format(row.paymentCount)}</td></tr>`,
        )
        .join('');
      return `<section><h3>${formatAmount(amountMinor, currency)}</h3>
        <div class="chart" aria-hidden="true" style="grid-template-columns:repeat(${days},minmax(0,1fr))">${bars}</div>
        <div class="axis" aria-hidden="true"><span>${escapeText(report.period.fromDate)}</span><span>${lastDate}</span></div>
        <table><caption>Поступления по дням · ${escapeText(currency)}</caption>
        <thead><tr><th scope="col">Дата</th><th scope="col">Сумма</th><th scope="col">Платежей</th></tr></thead>
        <tbody>${rows}</tbody></table></section>`;
    })
    .join('');

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Доходы в ESL</title>
<style>
  :root { color-scheme: light dark; font: 16px/1.55 system-ui, sans-serif; }
  body { margin: 0; background: Canvas; color: CanvasText; }
  main { max-width: 56rem; padding: clamp(1rem,4vw,3rem); margin: auto; }
  h1,h2,h3 { line-height: 1.2; margin: 0 0 .55em; }
  section { margin-block: 1rem; padding: 1rem; border: 1px solid GrayText; border-radius: .65rem; }
  .chart { height: 7rem; display: grid; grid-template-rows: minmax(0,1fr); align-items: end; gap: 2px; border-bottom: 1px solid GrayText; }
  .chart span { grid-row: 1; background: #3b83a7; border-radius: 2px 2px 0 0; }
  .axis { display: flex; justify-content: space-between; gap: 1rem; }
  table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
  caption { text-align: start; font-weight: 600; }
  td,th { text-align: end; padding: .25em; border-bottom: 1px solid GrayText; }
  td:first-child,th:first-child { text-align: start; }
  dt { font-weight: 600; } dd { margin: 0 0 .6rem; }
</style>
</head>
<body><main>
<h1>Доходы в ESL</h1>
<p>${escapeText(report.period.fromDate)} — ${lastDate} · ${escapeText(report.timezone)}</p>
${report.scope === 'active_assigned_learners' ? '<p>Только активные ученики, закреплённые за этим рабочим пространством. Архивные ученики и записи без рабочего пространства исключены. Суммы могут отличаться от раздела Business.</p>' : ''}
<h2>Полученные платежи</h2>
<p>Столбцы показывают суммы за день. Для каждой валюты используется своя шкала.</p>
${cashSections}
<h2>Стоимость проведённых занятий</h2>
<p>${report.taughtValue.amountMinor === null ? 'Ставка не задана.' : formatAmount(report.taughtValue.amountMinor, report.taughtValue.currency) + ' по ставке рабочего пространства.'}</p>
<h2>Прогноз расхода кредитов</h2>
<p>С ${workspaceDay.format(new Date(report.creditProjection.from))} до ${workspaceDay.format(new Date(report.creditProjection.toExclusive))} по местному времени. Учтены занятия, доступные в расписании на момент отчёта.</p>
<dl>
  <dt>Покрыто кредитами</dt><dd>${count.format(covered)}</dd>
  <dt>Без покрытия</dt><dd>${count.format(uncovered)}</dd>
  ${unknownCharge ? `<dt>Занятия без решения о списании</dt><dd>${count.format(unknownCharge)}</dd>` : ''}
  <dt>Текущий дефицит кредитов</dt><dd>${count.format(deficit)}</dd>
  ${firstUncovered ? `<dt>Первое занятие без покрытия</dt><dd>${escapeText(firstUncovered)}</dd>` : ''}
</dl>
${unknownCharge ? '<p>Прогноз учитывает только занятия с подтверждённым списанием. Если за другие занятия спишутся кредиты, они могут закончиться раньше.</p>' : ''}
<p>Сумма и дата возможного пополнения неизвестны.</p>
</main></body>
</html>`;
}
