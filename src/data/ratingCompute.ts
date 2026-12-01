/**
 * Расчёт рейтинга прямо в браузере (внутри приложения ВКонтакте).
 *
 * Зачем это нужно: ключ сообщества (community token) VK принципиально не
 * пускает к `wall.get`, `likes.getList`, `wall.getComments` и
 * `polls.getVoters` — ошибка 27 «method is unavailable with group auth».
 * Права ключа тут не помогают, это ограничение VK.
 *
 * Поэтому рейтинг можно посчитать на клиенте пользовательским токеном,
 * который VK выдаёт текущему администратору через VK Bridge. Токен живёт
 * только в памяти этой страницы: он не сохраняется на сервере и не попадает
 * в публичное API. Результат — готовый снимок — публикуется на сервер.
 *
 * Алгоритм повторяет серверный (`server/index.mjs`), чтобы цифры совпадали.
 */
import {
  callVkApiFromClient,
  getUserAccessToken,
  getVkLanguage,
} from '../vkBridge';
import type {
  RatingDateRange,
  RatingParticipant,
  RatingPeriod,
  RatingSnapshot,
  RatingWeights,
} from './ratingStore';

/** Максимум постов, которые просматриваются за один пересчёт. */
const MAX_POSTS = 100;
/** Пауза между вызовами: VK разрешает ~20 запросов/с. */
const CALL_INTERVAL_MS = 65;
/** Москва — UTC+3 круглый год. */
const MOSCOW_OFFSET_MS = 3 * 60 * 60 * 1000;
/**
 * Насколько назад смотрим посты ради комментариев.
 *
 * Комментарий под старым постом тоже активность за период, поэтому ленту
 * читаем с запасом: иначе комментарии под постами, опубликованными до начала
 * периода, в рейтинг не попадали вовсе.
 */
const COMMENT_LOOKBACK_SEC = 90 * 24 * 60 * 60;
/** Сколько веток ответов разбираем у одного поста (защита от лимитов VK). */
const MAX_THREADS_PER_POST = 50;

const PERIOD_LABELS: Record<RatingPeriod, string> = {
  week: 'за текущую неделю',
  '2weeks': 'за последние 2 недели',
  '3weeks': 'за последние 3 недели',
  month: 'за текущий месяц',
  custom: 'за выбранный период',
};

interface VkPoll {
  id: number;
  owner_id?: number;
  created?: number;
  /** Анонимный опрос: VK не раскрывает, кто голосовал (ошибки 250/253). */
  anonymous?: boolean;
  /** Варианты ответа: `polls.getVoters` требует их идентификаторы. */
  answers?: { id?: number }[];
}

interface VkAttachment {
  type?: string;
  poll?: VkPoll;
}

interface VkPost {
  id: number;
  from_id: number;
  /** Автор записи от имени сообщества (например, из «предложки»). */
  signer_id?: number;
  date: number;
  /** Закреплённый пост VK показывает первым, даже если он старый. */
  is_pinned?: number;
  attachments?: VkAttachment[];
}

interface VkComment {
  id: number;
  date: number;
  from_id: number;
  /** Ветка ответов на комментарий: VK не отдаёт их в общем списке. */
  thread?: { count?: number };
}

interface VkListResponse<T> {
  count?: number;
  items?: T[];
}

/** Ошибка VK API с кодом — чтобы показать понятный текст. */
class VkApiError extends Error {
  code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** Ограничитель частоты запросов: не больше ~15 в секунду. */
let lastCallAt = 0;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Вызов метода VK API с повтором при лимите запросов (коды 6 и 10).
 *
 * Запрос идёт через VK Bridge (`VKWebAppCallAPIMethod`), а не напрямую в
 * `api.vk.com`: браузер блокирует прямой запрос из мини-приложения (CORS,
 * `Failed to fetch`). Мост выполняет вызов на стороне клиента ВКонтакте.
 */
const callVk = async <T>(
  token: string,
  method: string,
  params: Record<string, string | number>,
  attempt = 0,
): Promise<T> => {
  const pause = CALL_INTERVAL_MS - (Date.now() - lastCallAt);
  if (pause > 0) {
    await wait(pause);
  }
  lastCallAt = Date.now();

  try {
    return await callVkApiFromClient<T>(method, params, token);
  } catch (error) {
    const code = Number((error as { code?: unknown })?.code) || 0;
    if ((code === 6 || code === 10) && attempt < 3) {
      await wait(600 * (attempt + 1));
      return callVk<T>(token, method, params, attempt + 1);
    }
    throw new VkApiError(
      code,
      error instanceof Error ? error.message : `${method}: ошибка VK API`,
    );
  }
};

/** «2026-11-01» → «01.11.2026». */
const formatMoscowDate = (value: string): string => {
  const match = String(value ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : String(value ?? '');
};

/** Разбирает `YYYY-MM-DD` как полночь по Москве (в UTC-мс). */
const parseMoscowDate = (value: string): number | null => {
  const match = String(value ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return null;
  }
  const utc = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
  );
  return Number.isNaN(utc) ? null : utc - MOSCOW_OFFSET_MS;
};

/**
 * Границы периода в московском времени (Unix-секунды), как на сервере:
 * неделя считается с понедельника, месяц — с 1-го числа.
 */
export const getPeriodRange = (
  period: RatingPeriod,
  custom?: RatingDateRange,
): { since: number; until: number } => {
  if (period === 'custom') {
    const startUtc = parseMoscowDate(custom?.start ?? '');
    const endUtc = parseMoscowDate(custom?.end ?? '');
    if (startUtc === null || endUtc === null) {
      throw new Error(
        'Укажите корректные даты начала и конца периода (формат ГГГГ-ММ-ДД).',
      );
    }
    if (endUtc < startUtc) {
      throw new Error('Дата конца периода раньше даты начала.');
    }
    return {
      since: Math.floor(startUtc / 1000),
      // Конец дня включаем целиком.
      until: Math.floor((endUtc + 24 * 60 * 60 * 1000) / 1000) - 1,
    };
  }

  const now = new Date();
  const nowMoscow = new Date(now.getTime() + MOSCOW_OFFSET_MS);
  const year = nowMoscow.getUTCFullYear();
  const month = nowMoscow.getUTCMonth();
  const day = nowMoscow.getUTCDate();
  const weekday = nowMoscow.getUTCDay();
  const daysFromMonday = (weekday + 6) % 7;

  let startMoscowUtc: number;
  if (period === 'month') {
    startMoscowUtc = Date.UTC(year, month, 1);
  } else {
    const weeksBack = period === '2weeks' ? 1 : period === '3weeks' ? 2 : 0;
    startMoscowUtc = Date.UTC(
      year,
      month,
      day - daysFromMonday - weeksBack * 7,
    );
  }

  return {
    since: Math.floor((startMoscowUtc - MOSCOW_OFFSET_MS) / 1000),
    until: Math.floor(now.getTime() / 1000),
  };
};

/**
 * Посты сообщества, опубликованные не раньше `since - COMMENT_LOOKBACK_SEC`.
 *
 * Ленту читаем с запасом по времени: лайки считаем только у постов периода
 * (у лайка в VK нет даты), а комментарии — у всех прочитанных постов, но
 * только написанные внутри периода. Иначе комментарии под постами,
 * опубликованными до начала периода, в рейтинг не попадали.
 */
const fetchPosts = async (
  token: string,
  groupId: number,
  since: number,
): Promise<VkPost[]> => {
  const posts: VkPost[] = [];
  const lookbackSince = since - COMMENT_LOOKBACK_SEC;
  const count = 100;
  let offset = 0;
  let total = Infinity;

  while (offset < total && posts.length < MAX_POSTS) {
    const response = await callVk<VkListResponse<VkPost>>(token, 'wall.get', {
      owner_id: -groupId,
      count,
      offset,
      filter: 'all',
    });
    total = Number(response?.count) || 0;
    const items = Array.isArray(response?.items) ? response.items : [];
    if (items.length === 0) {
      break;
    }

    let reachedOlder = false;
    for (const post of items) {
      if (Number(post.date) < lookbackSince) {
        // Закреплённый пост VK ставит первым, даже если он старый:
        // не считаем его концом ленты.
        if (Number(post.is_pinned)) {
          continue;
        }
        reachedOlder = true;
        continue;
      }
      posts.push(post);
      if (posts.length >= MAX_POSTS) {
        break;
      }
    }

    if (reachedOlder) {
      break;
    }
    offset += count;
    if (offset >= total) {
      break;
    }
  }

  return posts;
};

/** Пользователи, поставившие лайк посту. */
const fetchPostLikes = async (
  token: string,
  groupId: number,
  postId: number,
): Promise<number[]> => {
  const users: number[] = [];
  const count = 1000;
  let offset = 0;
  let total = Infinity;

  while (offset < total) {
    const response = await callVk<VkListResponse<number>>(token, 'likes.getList', {
      type: 'post',
      owner_id: -groupId,
      item_id: postId,
      count,
      offset,
    });
    total = Number(response?.count) || 0;
    const items = Array.isArray(response?.items) ? response.items : [];
    users.push(...items.map(Number));
    if (items.length === 0) {
      break;
    }
    offset += count;
    if (offset >= total) {
      break;
    }
  }

  return users;
};

/** Попадает ли комментарий во временные границы периода. */
const isInPeriod = (date: number, since: number, until: number): boolean =>
  date >= since && date <= until;

/**
 * Авторы ответов в ветке комментария.
 *
 * `wall.getComments` отдаёт только комментарии верхнего уровня, а ответы
 * лежат отдельной веткой — без этого вызова их авторы не попадали в рейтинг.
 */
const fetchThreadAuthors = async (
  token: string,
  groupId: number,
  postId: number,
  commentId: number,
  since: number,
  until: number,
): Promise<number[]> => {
  const authors: number[] = [];
  const count = 100;
  let offset = 0;
  let total = Infinity;

  while (offset < total) {
    const response = await callVk<VkListResponse<VkComment>>(
      token,
      'wall.getComments',
      {
        owner_id: -groupId,
        post_id: postId,
        comment_id: commentId,
        count,
        offset,
        sort: 'asc',
        need_likes: 0,
      },
    );
    total = Number(response?.count) || 0;
    const items = Array.isArray(response?.items) ? response.items : [];
    for (const comment of items) {
      if (
        isInPeriod(Number(comment.date), since, until) &&
        Number(comment.from_id) > 0
      ) {
        authors.push(Number(comment.from_id));
      }
    }
    if (items.length === 0) {
      break;
    }
    offset += count;
    if (offset >= total) {
      break;
    }
  }

  return authors;
};

/** Авторы комментариев под постом, написанных внутри периода. */
const fetchPostComments = async (
  token: string,
  groupId: number,
  postId: number,
  since: number,
  until: number,
): Promise<number[]> => {
  const authors: number[] = [];
  const threadIds: number[] = [];
  const count = 100;
  let offset = 0;
  let total = Infinity;

  while (offset < total) {
    const response = await callVk<VkListResponse<VkComment>>(
      token,
      'wall.getComments',
      {
        owner_id: -groupId,
        post_id: postId,
        count,
        offset,
        sort: 'asc',
        need_likes: 0,
      },
    );
    total = Number(response?.count) || 0;
    const items = Array.isArray(response?.items) ? response.items : [];
    for (const comment of items) {
      if (
        isInPeriod(Number(comment.date), since, until) &&
        Number(comment.from_id) > 0
      ) {
        authors.push(Number(comment.from_id));
      }
      const replies = Number(comment.thread?.count) || 0;
      if (replies > 0 && threadIds.length < MAX_THREADS_PER_POST) {
        threadIds.push(Number(comment.id));
      }
    }
    if (items.length === 0) {
      break;
    }
    offset += count;
    if (offset >= total) {
      break;
    }
  }

  for (const commentId of threadIds) {
    try {
      authors.push(
        ...(await fetchThreadAuthors(
          token,
          groupId,
          postId,
          commentId,
          since,
          until,
        )),
      );
    } catch {
      // Ответы в одной ветке не критичны: остальные комментарии уже учтены.
    }
  }

  return authors;
};

/**
 * Разбирает ответ `polls.getVoters`.
 *
 * VK возвращает массив по вариантам ответа:
 *   `[{ answer_id, users: { count, items: [id, ...] } }]`
 * (при `fields` элементы `items` — объекты). Раньше код читал `items` прямо
 * у ответа/варианта, поэтому список всегда получался пустым и баллы за
 * опросы не начислялись. Дополнительно поддерживаем старый формат, где
 * `users` — массив, первый элемент которого является количеством голосов.
 */
const extractPollVoters = (
  response: unknown,
): { voters: number[]; total: number; received: number } => {
  const answers: unknown[] = Array.isArray(response)
    ? response
    : response && typeof response === 'object'
      ? Object.values(response as Record<string, unknown>)
      : [];

  const voters: number[] = [];
  let total = 0;
  let received = 0;

  for (const raw of answers) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }

    const answer = raw as { items?: unknown; users?: unknown };
    const container = answer.users ?? answer;
    let items: unknown[] = [];
    let answerCount = 0;

    if (Array.isArray(container)) {
      // Старый формат: `[count, id, id, ...]`.
      const numbers = container.map((entry) => Number(entry));
      if (numbers.length > 0 && Number.isInteger(numbers[0])) {
        answerCount = numbers[0];
        items = numbers.slice(1);
      } else {
        items = container;
      }
    } else if (container && typeof container === 'object') {
      const list = container as { count?: unknown; items?: unknown };
      answerCount = Number(list.count) || 0;
      if (Array.isArray(list.items)) {
        items = list.items;
      }
    }

    // Плоский вариант `{ answer_id, count, items }`.
    if (Array.isArray(answer.items)) {
      items = answer.items;
    }
    if (!answerCount) {
      answerCount = items.length;
    }

    total = Math.max(total, answerCount);
    received = Math.max(received, items.length);

    for (const voter of items) {
      const id = Number(
        voter && typeof voter === 'object'
          ? (voter as { id?: unknown }).id
          : voter,
      );
      if (Number.isInteger(id) && id > 0) {
        voters.push(id);
      }
    }
  }

  return { voters, total, received };
};

/** Участники опроса, прикреплённого к посту. */
const fetchPollVoters = async (
  token: string,
  groupId: number,
  poll: VkPoll,
): Promise<number[]> => {
  const answerIds = (Array.isArray(poll.answers) ? poll.answers : [])
    .map((answer) => Number(answer?.id))
    .filter((id) => Number.isInteger(id) && id > 0);
  if (answerIds.length === 0) {
    throw new Error('у опроса нет вариантов ответа');
  }

  const voters: number[] = [];
  const seen = new Set<number>();
  const count = 1000;
  let offset = 0;
  let total = Infinity;

  while (offset < total) {
    // `fields` не передаём: имена участников всё равно загружаются отдельно
    // через `users.get`, а `photo_100` в списке допустимых полей этого
    // метода нет.
    const response = await callVk<unknown>(token, 'polls.getVoters', {
      owner_id: Number(poll.owner_id) || -groupId,
      poll_id: poll.id,
      answer_ids: answerIds.join(','),
      count,
      offset,
    });

    const parsed = extractPollVoters(response);
    for (const id of parsed.voters) {
      if (!seen.has(id)) {
        seen.add(id);
        voters.push(id);
      }
    }

    total = parsed.total;
    if (parsed.received === 0 || parsed.voters.length === 0) {
      break;
    }
    offset += count;
  }

  return voters;
};

/**
 * Имена и аватары участников: users.get пачками по 1000.
 *
 * `lang` передаём явно: без него VK отдаёт имена на английском (особенно
 * с сервисным ключом), и русские имена превращаются в транслит.
 */
const fetchUsers = async (
  token: string,
  ids: number[],
  lang: string,
): Promise<Map<number, { name: string; photo: string | null }>> => {
  const result = new Map<number, { name: string; photo: string | null }>();
  const unique = [...new Set(ids)].filter((id) => id > 0);

  for (let index = 0; index < unique.length; index += 1000) {
    const chunk = unique.slice(index, index + 1000);
    const response = await callVk<
      Array<{ id: number; first_name?: string; last_name?: string; photo_100?: string }>
    >(token, 'users.get', {
      user_ids: chunk.join(','),
      fields: 'photo_100',
      lang,
    });

    for (const user of Array.isArray(response) ? response : []) {
      const name = [user.first_name, user.last_name]
        .filter((part) => part && part !== 'DELETED')
        .join(' ')
        .trim();
      result.set(Number(user.id), {
        name: name || `Пользователь #${user.id}`,
        photo: typeof user.photo_100 === 'string' ? user.photo_100 : null,
      });
    }
  }

  return result;
};

export interface BrowserRatingOptions {
  /** id сообщества без минуса. */
  groupId: number;
  period: RatingPeriod;
  weights: RatingWeights;
  /** Даты для периода `custom`. */
  custom?: RatingDateRange;
  /** Готовый пользовательский токен (если уже получен). */
  token?: string;
  /** Язык имён участников (по умолчанию — язык пользователя ВК). */
  lang?: string;
  /** Текстовый прогресс: «читаю лайки, 3 из 12 постов». */
  onProgress?: (text: string) => void;
}

/**
 * Считает рейтинг в браузере и возвращает готовый снимок для публикации.
 * Токен нужен пользовательский: с ключом сообщества VK вернёт ошибку 27.
 */
export const computeRatingInBrowser = async ({
  groupId,
  period,
  weights,
  custom,
  token: presetToken,
  lang,
  onProgress,
}: BrowserRatingOptions): Promise<RatingSnapshot> => {
  let token = presetToken ?? '';
  if (!token) {
    const access = await getUserAccessToken('wall');
    if (!access.ok) {
      throw new Error(access.message);
    }
    token = access.token;
  }

  const language = lang ?? (await getVkLanguage());

  const { since, until } = getPeriodRange(period, custom);

  onProgress?.('Читаю посты сообщества…');
  const posts = await fetchPosts(token, groupId, since);

  const likesByUser = new Map<number, number>();
  const commentsByUser = new Map<number, number>();
  const pollsByUser = new Map<number, number>();
  const postsByUser = new Map<number, number>();
  const warnings: string[] = [];
  const warn = (message: string) => {
    if (!warnings.includes(message)) {
      warnings.push(message);
    }
  };
  const bump = (map: Map<number, number>, userId: number, amount = 1) => {
    if (!userId || userId <= 0) {
      return;
    }
    map.set(userId, (map.get(userId) ?? 0) + amount);
  };

  let periodPosts = 0;
  /**
   * Сколько опросов не удалось прочитать из-за ограничения токена (ошибка 28
   * «method is unavailable with service token»). Пользовательский токен
   * опросы читает, поэтому счётчик нужен лишь как страховка.
   */
  let pollsSkipped = 0;
  let pollsUnavailable = false;

  for (let index = 0; index < posts.length; index += 1) {
    const post = posts[index];
    onProgress?.(`Читаю лайки и комментарии: пост ${index + 1} из ${posts.length}…`);

    const postDate = Number(post.date);
    // Пост опубликован внутри периода: учитываем автора, лайки и опросы.
    const postInPeriod = postDate >= since && postDate <= until;
    if (postInPeriod) {
      periodPosts += 1;
      // Автор поста. Если запись опубликована от имени сообщества (например,
      // из «предложки» — предложенных записей), from_id — это само сообщество
      // (отрицательный id), а реальный автор лежит в signer_id.
      const fromId = Number(post.from_id);
      const authorId = fromId > 0 ? fromId : Number(post.signer_id);
      if (authorId > 0) {
        bump(postsByUser, authorId);
      }

      try {
        const likers = await fetchPostLikes(token, groupId, post.id);
        for (const userId of likers) {
          bump(likesByUser, Number(userId));
        }
      } catch (error) {
        warn(
          `Не удалось получить лайки поста ${post.id}: ${
            error instanceof Error ? error.message : 'неизвестная ошибка'
          }`,
        );
      }
    }

    // Комментарии считаем у всех прочитанных постов: важен день написания
    // комментария, а не день публикации поста.
    try {
      const authors = await fetchPostComments(
        token,
        groupId,
        post.id,
        since,
        until,
      );
      for (const userId of authors) {
        bump(commentsByUser, userId);
      }
    } catch (error) {
      warn(
        `Не удалось получить комментарии поста ${post.id}: ${
          error instanceof Error ? error.message : 'неизвестная ошибка'
        }`,
      );
    }

    if (!postInPeriod) {
      continue;
    }

    const attachments = Array.isArray(post.attachments) ? post.attachments : [];
    for (const attachment of attachments) {
      const poll = attachment?.type === 'poll' ? attachment.poll : null;
      if (!poll) {
        continue;
      }
      const pollCreated = Number(poll.created);
      if (pollCreated && (pollCreated < since || pollCreated > until)) {
        continue;
      }
      if (pollsUnavailable) {
        pollsSkipped += 1;
        continue;
      }

      // Анонимные опросы VK не отдаёт никому (ошибки 250/253), поэтому
      // баллы за них начислить нельзя — сообщаем об этом прямо.
      if (poll.anonymous) {
        warn(
          `Опрос ${poll.id} анонимный: VK не раскрывает, кто голосовал, ` +
            'поэтому баллы за него не начисляются.',
        );
        continue;
      }

      try {
        const voters = await fetchPollVoters(token, groupId, poll);
        for (const userId of voters) {
          bump(pollsByUser, userId);
        }
      } catch (error) {
        // Ошибка 28 — ограничение сервисного ключа, а не сбой: остальные
        // данные рейтинга уже получены, поэтому не пугаем администратора.
        const code = Number((error as { code?: unknown })?.code) || 0;
        const message = error instanceof Error ? error.message : '';
        if (code === 28 || /service token/i.test(message)) {
          pollsUnavailable = true;
          pollsSkipped += 1;
          continue;
        }
        const hint =
          code === 250 || code === 253
            ? ' (анонимный опрос или голосование недоступно)'
            : '';
        warn(
          `Не удалось получить опрос ${poll.id}: ` +
            `${message || 'неизвестная ошибка'}${hint}`,
        );
      }
    }
  }

  const userIds = new Set<number>([
    ...likesByUser.keys(),
    ...commentsByUser.keys(),
    ...pollsByUser.keys(),
    ...postsByUser.keys(),
  ]);

  let profiles = new Map<number, { name: string; photo: string | null }>();
  if (userIds.size > 0) {
    onProgress?.('Загружаю имена участников…');
    try {
      profiles = await fetchUsers(token, [...userIds], language);
    } catch (error) {
      warn(
        `Не удалось получить имена участников: ${
          error instanceof Error ? error.message : 'неизвестная ошибка'
        }`,
      );
    }
  }

  const participants: RatingParticipant[] = [...userIds]
    .map((userId) => {
      const likes = likesByUser.get(userId) ?? 0;
      const comments = commentsByUser.get(userId) ?? 0;
      const polls = pollsByUser.get(userId) ?? 0;
      const postsCount = postsByUser.get(userId) ?? 0;
      const points =
        likes * weights.like +
        comments * weights.comment +
        polls * weights.poll +
        postsCount * weights.post;
      const profile = profiles.get(userId);
      return {
        userId,
        name: profile?.name ?? `Пользователь #${userId}`,
        photo: profile?.photo ?? null,
        place: 0,
        likes,
        comments,
        polls,
        posts: postsCount,
        points: Math.round(points * 100) / 100,
      };
    })
    .filter((participant) => participant.points > 0)
    .sort(
      (a, b) =>
        b.points - a.points ||
        b.likes + b.comments - (a.likes + a.comments) ||
        a.name.localeCompare(b.name, 'ru'),
    );

  participants.forEach((participant, index) => {
    participant.place = index + 1;
  });

  return {
    period,
    periodLabel:
      period === 'custom' && custom
        ? `с ${formatMoscowDate(custom.start)} по ${formatMoscowDate(custom.end)}`
        : PERIOD_LABELS[period],
    periodStart: new Date(since * 1000).toISOString(),
    periodEnd: new Date(until * 1000).toISOString(),
    updatedAt: new Date().toISOString(),
    participants,
    warnings,
    totalPosts: periodPosts,
    pollsSkipped,
  };
};
