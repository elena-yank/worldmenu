import { useEffect, useState } from 'react';
import {
  RATING_PERIOD_OPTIONS,
  getRatingSnapshot,
  normalizeWeights,
  useRating,
} from '../data/ratingStore';
import type { RatingPeriod, RatingWeights } from '../data/ratingStore';
import { computeRatingInBrowser } from '../data/ratingCompute';
import {
  publishRatingSnapshot,
  refreshRating,
  saveRatingSettings,
} from '../data/remoteContent';
import { getLaunchParams, getUserAccessToken, isVkEmbedded } from '../vkBridge';
import { Field, TextInput } from './AdminFields';

type Status = { kind: 'ok' | 'error'; text: string };

/**
 * Похоже ли сообщение сервера на проблему с доступом к стене
 * (ключ сообщества, ошибка 27). Тогда рейтинг считаем в браузере.
 */
const isTokenAccessError = (message: string): boolean =>
  /wall\.get|group auth|ключ сообщества|community token|ошибка 27|не подходит для чтения стены/i.test(
    message,
  );

/**
 * Объясняет сетевые ошибки браузера. Прямой `fetch` к api.vk.com из
 * мини-приложения блокируется CORS, и в тексте остаётся только
 * «Failed to fetch» — без подсказки это выглядит как поломка приложения.
 */
const explainBrowserError = (message: string): string =>
  /failed to fetch|networkerror|load failed|network request failed/i.test(message)
    ? `${message}. Браузер заблокировал прямой запрос к VK API (CORS). ` +
      'Откройте админку внутри приложения ВКонтакте.'
    : message;

type WeightsDraft = Record<keyof RatingWeights, string>;

const toDraft = (weights: RatingWeights): WeightsDraft => ({
  like: String(weights.like),
  comment: String(weights.comment),
  poll: String(weights.poll),
  post: String(weights.post),
});

const fromDraft = (draft: WeightsDraft): RatingWeights =>
  normalizeWeights({
    like: draft.like,
    comment: draft.comment,
    poll: draft.poll,
    post: draft.post,
  });

const profileUrl = (userId: number): string => `https://vk.com/id${userId}`;

const formatDateTime = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }
  return date.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

const pad = (value: number): string => String(value).padStart(2, '0');

/** Дата для `<input type="date">` в локальном часовом поясе. */
const toInputDate = (date: Date): string =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/** Начало текущего месяца — значение по умолчанию для своего периода. */
const defaultStartDate = (): string => {
  const now = new Date();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
};

const defaultEndDate = (): string => toInputDate(new Date());

/**
 * Страница «Настройки рейтинга» в админке.
 *
 * Здесь администратор:
 *  - пересчитывает рейтинг за нужный период кнопкой «Обновить виджет»;
 *  - задаёт, сколько баллов даёт каждая активность.
 *
 * Токен доступа и id сообщества не запрашиваются: сервер использует
 * встроенный сервисный ключ приложения, а id сообщества берётся автоматически
 * из параметров запуска — это сообщество, в которое добавлено приложение.
 */
export const RatingEditor = ({ adminPassword }: { adminPassword: string }) => {
  const published = useRating();
  const [draft, setDraft] = useState<WeightsDraft>(() =>
    toDraft(published.weights),
  );
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [periodOpen, setPeriodOpen] = useState(false);
  const [period, setPeriod] = useState<RatingPeriod>('week');
  const [customStart, setCustomStart] = useState<string>(defaultStartDate);
  const [customEnd, setCustomEnd] = useState<string>(defaultEndDate);
  const [status, setStatus] = useState<Status | null>(null);

  // Сервер прислал новые настройки (например, с другого устройства),
  // а локальных правок нет — подхватываем их.
  useEffect(() => {
    if (!dirty) {
      setDraft(toDraft(published.weights));
    }
  }, [published.weights, dirty]);

  const updateWeight = (key: keyof RatingWeights, value: string) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setDirty(true);
  };

  const handleSave = async () => {
    if (saving) {
      return;
    }
    setSaving(true);
    const result = await saveRatingSettings(fromDraft(draft), adminPassword);
    setSaving(false);

    if (result.ok) {
      setDirty(false);
      setStatus({ kind: 'ok', text: 'Настройки баллов сохранены.' });
      return;
    }
    setStatus({ kind: 'error', text: result.error });
  };

  /**
   * Считает рейтинг прямо в браузере пользовательским токеном ВК.
   *
   * Это резервный путь для случая, когда на сервере сохранён ключ сообщества:
   * VK запрещает ему читать стену (ошибка 27). Токен живёт только в памяти
   * страницы, результат публикуется готовым снимком.
   */
  const refreshInBrowser = async (
    options: { quiet?: boolean } = {},
  ): Promise<boolean> => {
    // `quiet` — резервный пересчёт после успешного серверного: если он не
    // удался, не затираем сообщение об успешном обновлении ошибкой.
    const reportFailure = (text: string) => {
      if (!options.quiet) {
        setStatus({ kind: 'error', text });
      }
    };

    const launch = await getLaunchParams();
    const groupId = launch.groupId ?? 0;

    if (!groupId) {
      reportFailure(
        'Не удалось определить ID сообщества. Откройте админку внутри ' +
          'приложения ВКонтакте — ID берётся автоматически из сообщества, ' +
          'в которое добавлено приложение.',
      );
      return false;
    }

    const access = await getUserAccessToken('wall');
    if (!access.ok) {
      reportFailure(
        `Не удалось получить доступ через ВКонтакте: ${access.message} ` +
          'Расчёт в браузере работает только внутри приложения ВК.',
      );
      return false;
    }

    setStatus({
      kind: 'ok',
      text: 'Считаю рейтинг через ВКонтакте в этом браузере…',
    });

    try {
      const weights = fromDraft(draft);
      const snapshot = await computeRatingInBrowser({
        groupId,
        period,
        weights,
        custom:
          period === 'custom'
            ? { start: customStart, end: customEnd }
            : undefined,
        token: access.token,
        onProgress: (text) => setStatus({ kind: 'ok', text }),
      });

      const publishedResult = await publishRatingSnapshot(
        snapshot,
        weights,
        adminPassword,
      );
      if (!publishedResult.ok) {
        reportFailure(publishedResult.error);
        return false;
      }

      setDirty(false);
      setPeriodOpen(false);
      setStatus({
        kind: 'ok',
        text:
          `Рейтинг рассчитан через ВКонтакте и опубликован ` +
          `(постов: ${snapshot.totalPosts ?? 0}, ` +
          `участников: ${snapshot.participants.length}).`,
      });
      return true;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'неизвестная ошибка';
      reportFailure(
        `Не удалось рассчитать рейтинг в браузере: ${explainBrowserError(message)}`,
      );
      return false;
    }
  };

  const handleRefresh = async () => {
    if (refreshing) {
      return;
    }

    if (period === 'custom') {
      if (!customStart || !customEnd) {
        setStatus({
          kind: 'error',
          text: 'Укажите даты начала и конца периода.',
        });
        return;
      }
      if (customEnd < customStart) {
        setStatus({
          kind: 'error',
          text: 'Дата конца периода раньше даты начала.',
        });
        return;
      }
    }

    setRefreshing(true);
    setStatus(null);

    // id сообщества берём автоматически из параметров запуска приложения:
    // это сообщество, в которое добавлено приложение.
    const launch = await getLaunchParams();
    const groupId = launch.groupId ?? undefined;

    const result = await refreshRating(
      period,
      fromDraft(draft),
      adminPassword,
      period === 'custom'
        ? { start: customStart, end: customEnd }
        : undefined,
      groupId,
    );

    if (result.ok) {
      setDirty(false);
      setPeriodOpen(false);

      const successText =
        'Рейтинг пересчитан и опубликован. Данные обновятся в меню, ' +
        'на сайте и в приложении ВКонтакте автоматически.';

      // Сервисный ключ не видит участников опросов (ошибка 28). Внутри ВК
      // пересчитываем рейтинг пользовательским токеном, чтобы учесть опросы.
      // Кнопку до конца пересчёта держим заблокированной.
      const pollsSkipped = getRatingSnapshot().snapshot?.pollsSkipped ?? 0;
      if (pollsSkipped > 0 && isVkEmbedded()) {
        const recalculated = await refreshInBrowser({ quiet: true });
        setRefreshing(false);
        if (recalculated) {
          return;
        }
      }

      setRefreshing(false);
      setStatus({
        kind: 'ok',
        text:
          pollsSkipped > 0
            ? `${successText} Участие в опросах (${pollsSkipped}) не учтено: ` +
              'сервисный ключ не видит участников опросов. Откройте админку ' +
              'внутри ВКонтакте, чтобы учесть их автоматически.'
            : successText,
      });
      return;
    }

    // Сервер не смог прочитать стену — считаем в браузере через ВКонтакте.
    if (isTokenAccessError(result.error)) {
      await refreshInBrowser();
      setRefreshing(false);
      return;
    }

    setRefreshing(false);
    setStatus({ kind: 'error', text: result.error });
  };

  const snapshot = published.snapshot;

  return (
    <>
      <section className="admin-panel">
        <h2 className="admin-panel__title">Обновление рейтинга</h2>

        <div className="admin-rating-refresh">
          <button
            type="button"
            className="admin-btn admin-btn--primary"
            onClick={() => setPeriodOpen((value) => !value)}
            disabled={refreshing}
          >
            {refreshing ? 'Обновляем…' : 'Обновить виджет'}
          </button>
          {snapshot ? (
            <span className="admin-rating-refresh__meta">
              Последнее обновление: {formatDateTime(snapshot.updatedAt)} ·{' '}
              {snapshot.periodLabel} · участников: {snapshot.participants.length}
            </span>
          ) : (
            <span className="admin-rating-refresh__meta">
              Рейтинг ещё не рассчитывался.
            </span>
          )}
        </div>

        {periodOpen ? (
          <div className="admin-rating-period">
            <span className="admin-field__label">Период расчёта</span>
            <div className="admin-rating-period__options">
              {RATING_PERIOD_OPTIONS.map((option) => (
                <label
                  key={option.id}
                  className={
                    period === option.id
                      ? 'admin-rating-period__option admin-rating-period__option--active'
                      : 'admin-rating-period__option'
                  }
                >
                  <input
                    type="radio"
                    name="rating-period"
                    value={option.id}
                    checked={period === option.id}
                    onChange={() => setPeriod(option.id)}
                  />
                  {option.label}
                </label>
              ))}
            </div>

            {period === 'custom' ? (
              <div className="admin-rating-dates">
                <Field label="Дата начала">
                  <TextInput
                    type="date"
                    value={customStart}
                    onChange={setCustomStart}
                  />
                </Field>
                <Field label="Дата конца">
                  <TextInput
                    type="date"
                    value={customEnd}
                    onChange={setCustomEnd}
                  />
                </Field>
              </div>
            ) : null}

            <div className="admin-rating-period__actions">
              <button
                type="button"
                className="admin-btn admin-btn--primary"
                onClick={() => void handleRefresh()}
                disabled={refreshing}
              >
                {refreshing ? 'Считаем…' : 'Подтвердить обновление'}
              </button>
              <button
                type="button"
                className="admin-btn admin-btn--ghost"
                onClick={() => setPeriodOpen(false)}
                disabled={refreshing}
              >
                Отмена
              </button>
            </div>
            <p className="admin-hint">
              Пересчёт может занять до минуты: посты, лайки, комментарии и
              опросы читаются через VK API последовательно.
            </p>
          </div>
        ) : null}

        {snapshot?.warnings && snapshot.warnings.length > 0 ? (
          <details className="admin-rating-warnings">
            <summary>
              Часть данных получить не удалось ({snapshot.warnings.length})
            </summary>
            <ul>
              {snapshot.warnings.map((warning, index) => (
                <li key={index}>{warning}</li>
              ))}
            </ul>
          </details>
        ) : null}
      </section>

      <section className="admin-panel">
        <h2 className="admin-panel__title">Баллы за активность</h2>
        <div className="admin-panel__grid admin-rating-weights">
          <Field label="Баллов за лайк у поста">
            <TextInput
              type="number"
              min={0}
              value={draft.like}
              onChange={(value) => updateWeight('like', value)}
              placeholder="1"
            />
          </Field>
          <Field label="Баллов за комментарий под постом">
            <TextInput
              type="number"
              min={0}
              value={draft.comment}
              onChange={(value) => updateWeight('comment', value)}
              placeholder="2"
            />
          </Field>
          <Field label="Баллов за участие в опросе">
            <TextInput
              type="number"
              min={0}
              value={draft.poll}
              onChange={(value) => updateWeight('poll', value)}
              placeholder="3"
            />
          </Field>
          <Field label="Баллов автору опубликованного поста">
            <TextInput
              type="number"
              min={0}
              value={draft.post}
              onChange={(value) => updateWeight('post', value)}
              placeholder="5"
            />
          </Field>
        </div>

        <p className="admin-hint">
          Участников опросов ВКонтакте отдаёт только пользовательскому токену.
          При обновлении внутри приложения ВК рейтинг пересчитывается с учётом
          опросов автоматически; при обновлении из обычного браузера опросы не
          учитываются.
        </p>

        <div className="admin-rating-save">
          <button
            type="button"
            className="admin-btn admin-btn--primary"
            onClick={() => void handleSave()}
            disabled={!dirty || saving}
          >
            {saving ? 'Сохраняем…' : dirty ? 'Сохранить настройки *' : 'Сохранить настройки'}
          </button>
          <span className="admin-hint">
            Баллы можно сохранить отдельно или сразу вместе с обновлением
            рейтинга.
          </span>
        </div>
      </section>

      <section className="admin-panel">
        <h2 className="admin-panel__title">Текущий рейтинг</h2>
        {snapshot && snapshot.participants.length > 0 ? (
          <div className="admin-rating-table-wrap">
            <table className="admin-rating-table">
              <thead>
                <tr>
                  <th>Участники</th>
                  <th>Место</th>
                  <th title="Лайки под постами сообщества">❤️</th>
                  <th title="Комментарии под постами сообщества">💬</th>
                  <th>Баллы</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.participants.slice(0, 10).map((participant) => (
                  <tr key={participant.userId}>
                    <td>
                      <a
                        className="admin-rating-table__link"
                        href={profileUrl(participant.userId)}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Открыть страницу ВКонтакте"
                      >
                        {participant.name}
                      </a>
                    </td>
                    <td>{participant.place}</td>
                    <td>{participant.likes}</td>
                    <td>{participant.comments}</td>
                    <td>{participant.points}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {snapshot.participants.length > 10 ? (
              <p className="admin-hint">
                Показаны первые 10 из {snapshot.participants.length} участников.
              </p>
            ) : null}
          </div>
        ) : (
          <p className="admin-hint">
            Нажмите «Обновить виджет», чтобы рассчитать рейтинг.
          </p>
        )}
      </section>

      {status ? (
        <div className={`admin__status admin__status--${status.kind}`}>
          <span>{status.text}</span>
          <button
            type="button"
            className="admin__status-close"
            onClick={() => setStatus(null)}
            aria-label="Закрыть уведомление"
          >
            ✕
          </button>
        </div>
      ) : null}
    </>
  );
};
