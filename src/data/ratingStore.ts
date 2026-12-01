import { useSyncExternalStore } from 'react';

/**
 * Период, за который считается рейтинг. Значение приходит из админки и
 * передаётся серверу, который сам вычисляет границы периода.
 */
export type RatingPeriod = 'week' | '2weeks' | '3weeks' | 'month' | 'custom';

/** Конкретные даты периода в формате `YYYY-MM-DD` (для `custom`). */
export interface RatingDateRange {
  start: string;
  end: string;
}

/** Сколько баллов даёт единица каждой активности. */
export interface RatingWeights {
  /** Баллов за один лайк под постом сообщества. */
  like: number;
  /** Баллов за один комментарий под постом на стене сообщества. */
  comment: number;
  /** Баллов за участие в одном опросе сообщества. */
  poll: number;
  /** Баллов автору одного опубликованного поста в сообществе. */
  post: number;
}

/** Строка рейтинга: один участник сообщества. */
export interface RatingParticipant {
  userId: number;
  name: string;
  photo?: string | null;
  place: number;
  /** Лайки под постами сообщества. */
  likes: number;
  /** Комментарии под постами на стене сообщества. */
  comments: number;
  /** Участия в опросах (в таблице не показываются, нужны для баллов). */
  polls: number;
  /** Опубликованные автором посты (в таблице не показываются). */
  posts: number;
  /** Итоговое количество баллов. */
  points: number;
}

/** Рассчитанный снимок рейтинга. */
export interface RatingSnapshot {
  period: RatingPeriod;
  /** Человекочитаемое название периода, например «за текущую неделю». */
  periodLabel: string;
  periodStart: string;
  periodEnd: string;
  /** Когда рейтинг был рассчитан (ISO). */
  updatedAt: string;
  participants: RatingParticipant[];
  warnings?: string[];
  totalPosts?: number;
  /**
   * Сколько опросов не удалось прочитать из-за ограничения сервисного ключа
   * (VK отдаёт `polls.getVoters` только пользовательскому токену). Если
   * значение больше нуля, рейтинг внутри ВК стоит пересчитать в браузере.
   */
  pollsSkipped?: number;
}

/** Всё состояние рейтинга: настройки баллов + последний снимок. */
export interface RatingState {
  weights: RatingWeights;
  snapshot: RatingSnapshot | null;
}

/** Значения по умолчанию — их можно изменить в админке. */
export const DEFAULT_RATING_WEIGHTS: RatingWeights = {
  like: 1,
  comment: 2,
  poll: 3,
  post: 5,
};

/** Варианты периода для кнопки «Обновить виджет». */
export const RATING_PERIOD_OPTIONS: { id: RatingPeriod; label: string }[] = [
  { id: 'week', label: 'За текущую неделю' },
  { id: '2weeks', label: 'За последние 2 недели' },
  { id: '3weeks', label: 'За последние 3 недели' },
  { id: 'month', label: 'За текущий месяц' },
  { id: 'custom', label: 'Свой период (даты начала и конца)' },
];

const RATING_PERIODS: RatingPeriod[] = [
  'week',
  '2weeks',
  '3weeks',
  'month',
  'custom',
];

export const isRatingPeriod = (value: unknown): value is RatingPeriod =>
  typeof value === 'string' && (RATING_PERIODS as string[]).includes(value);

/** Ключ в localStorage, под которым лежит последний снимок рейтинга. */
const STORAGE_KEY = 'worldmenu:rating:v1';

const toNumber = (value: unknown, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const toCount = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : 0;
};

const toText = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback;

/** Приводит произвольные настройки баллов к RatingWeights. */
export const normalizeWeights = (raw: unknown): RatingWeights => {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_RATING_WEIGHTS };
  }
  const source = raw as Record<string, unknown>;
  return {
    like: toNumber(source.like, DEFAULT_RATING_WEIGHTS.like),
    comment: toNumber(source.comment, DEFAULT_RATING_WEIGHTS.comment),
    poll: toNumber(source.poll, DEFAULT_RATING_WEIGHTS.poll),
    post: toNumber(source.post, DEFAULT_RATING_WEIGHTS.post),
  };
};

/** Приводит одну строку рейтинга к RatingParticipant. */
const normalizeParticipant = (
  raw: unknown,
  index: number,
): RatingParticipant | null => {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const source = raw as Record<string, unknown>;
  const userId = toCount(source.userId);
  if (userId <= 0) {
    return null;
  }
  return {
    userId,
    name: toText(source.name, `Пользователь #${userId}`),
    photo: typeof source.photo === 'string' ? source.photo : null,
    place: toCount(source.place) || index + 1,
    likes: toCount(source.likes),
    comments: toCount(source.comments),
    polls: toCount(source.polls),
    posts: toCount(source.posts),
    points: toCount(source.points),
  };
};

/** Приводит произвольный снимок рейтинга к RatingSnapshot. */
export const normalizeSnapshot = (raw: unknown): RatingSnapshot | null => {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const source = raw as Record<string, unknown>;
  if (!Array.isArray(source.participants)) {
    return null;
  }
  const participants = source.participants
    .map((entry, index) => normalizeParticipant(entry, index))
    .filter((entry): entry is RatingParticipant => entry !== null)
    .sort((a, b) => a.place - b.place || b.points - a.points);

  return {
    period: isRatingPeriod(source.period) ? source.period : 'week',
    periodLabel: toText(source.periodLabel, 'за текущую неделю'),
    periodStart: toText(source.periodStart),
    periodEnd: toText(source.periodEnd),
    updatedAt: toText(source.updatedAt),
    participants,
    warnings: Array.isArray(source.warnings)
      ? source.warnings.filter((entry): entry is string => typeof entry === 'string')
      : [],
    totalPosts: toCount(source.totalPosts),
    pollsSkipped: toCount(source.pollsSkipped),
  };
};

/** Приводит произвольные данные (из сервера или кеша) к RatingState. */
export const normalizeRating = (raw: unknown): RatingState => {
  if (!raw || typeof raw !== 'object') {
    return { weights: { ...DEFAULT_RATING_WEIGHTS }, snapshot: null };
  }
  const source = raw as Record<string, unknown>;
  return {
    weights: normalizeWeights(source.weights),
    snapshot: normalizeSnapshot(source.snapshot),
  };
};

const readStorage = (): RatingState => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return { weights: { ...DEFAULT_RATING_WEIGHTS }, snapshot: null };
    }
    return normalizeRating(JSON.parse(raw));
  } catch {
    return { weights: { ...DEFAULT_RATING_WEIGHTS }, snapshot: null };
  }
};

let current: RatingState = readStorage();
const listeners = new Set<() => void>();

const emit = () => {
  listeners.forEach((listener) => listener());
};

export const subscribeRating = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Текущее состояние рейтинга (стабильная ссылка до обновления). */
export const getRatingSnapshot = (): RatingState => current;

/**
 * Применяет состояние рейтинга, полученное с сервера: обновляет память и
 * локальный кеш, чтобы данные были видны без сети при следующем запуске.
 */
export const applyRating = (raw: unknown): RatingState => {
  const normalized = normalizeRating(raw);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Кеш не критичен — продолжаем с данными в памяти.
  }
  current = normalized;
  emit();
  return current;
};

/** Хук для React-компонентов: всегда отдаёт актуальное состояние рейтинга. */
export const useRating = (): RatingState =>
  useSyncExternalStore(subscribeRating, getRatingSnapshot, getRatingSnapshot);
