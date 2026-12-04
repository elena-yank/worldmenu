import bridge from '@vkontakte/vk-bridge';
import { MENU_ITEMS } from './data/menu';
import {
  DEFAULT_WIDGET_TYPE,
  buildWidgetCode,
  getLocationSearchParams,
  getStoredWidgetIconIdsForGroup,
} from './widget';
import type { CommunityWidgetType } from './widget';

export type Appearance = 'light' | 'dark';

export interface VkUser {
  id: number;
  first_name: string;
  last_name: string;
  photo_100?: string;
}

/**
 * Приводит схему оформления VK к теме VKUI.
 */
const schemeToAppearance = (scheme: string): Appearance => {
  if (scheme === 'bright_light' || scheme === 'client_light') {
    return 'light';
  }
  return 'dark';
};

/** Открыто ли приложение внутри клиента ВКонтакте. */
export const isVkEmbedded = (): boolean => bridge.isEmbedded();

/**
 * Инициализация мини-приложения.
 * Вне VK (в обычном браузере) вызовы отклоняются — это нормально,
 * поэтому все ошибки проглатываем и возвращаем null.
 */
export const initVk = async (): Promise<VkUser | null> => {
  try {
    await bridge.send('VKWebAppInit');
  } catch {
    return null;
  }

  try {
    const info = await bridge.send('VKWebAppGetUserInfo');
    return {
      id: info.id,
      first_name: info.first_name,
      last_name: info.last_name,
      photo_100: info.photo_100,
    };
  } catch {
    return null;
  }
};

/** Событие навигации/видимости мини-приложения. */
export type AppNavigationEvent =
  | { type: 'hide' }
  | { type: 'restore' }
  | { type: 'fragment'; location?: string };

/**
 * Подписка на события VK, которые помогают не «залипать» на ранее открытом
 * окне:
 * - `VKWebAppViewHide` / `VKWebAppViewRestore` — виджет закрыли и снова
 *   открыли (в мобильных клиентах WebView при этом не перезагружается);
 * - `VKWebAppChangeFragment` — клиент сменил фрагмент адреса без перезагрузки
 *   страницы (например, пользователь нажал другую плитку виджета).
 *
 * Возвращает функцию отписки.
 */
export const subscribeNavigation = (
  handler: (event: AppNavigationEvent) => void,
): (() => void) => {
  const listener: Parameters<typeof bridge.subscribe>[0] = (event) => {
    const detail = event.detail as {
      type?: string;
      data?: { location?: unknown };
    };

    switch (detail.type) {
      case 'VKWebAppViewHide':
        handler({ type: 'hide' });
        break;
      case 'VKWebAppViewRestore':
        handler({ type: 'restore' });
        break;
      case 'VKWebAppChangeFragment':
        handler({
          type: 'fragment',
          location:
            typeof detail.data?.location === 'string'
              ? detail.data.location
              : undefined,
        });
        break;
      default:
        break;
    }
  };

  bridge.subscribe(listener);
  return () => bridge.unsubscribe(listener);
};

/**
 * Подписка на изменение темы VK.
 * Возвращает функцию отписки.
 */
export const subscribeAppearance = (onChange: (appearance: Appearance) => void): (() => void) => {
  const handler: Parameters<typeof bridge.subscribe>[0] = (event) => {
    const detail = event.detail as { type: string; data?: { scheme?: string } };
    if (detail.type === 'VKWebAppUpdateConfig' && detail.data?.scheme) {
      onChange(schemeToAppearance(detail.data.scheme));
    }
  };

  bridge.subscribe(handler);

  // Пытаемся сразу узнать текущую тему (если поддерживается)
  void bridge
    .send('VKWebAppGetConfig')
    .then((config) => {
      if (config.scheme) {
        onChange(schemeToAppearance(config.scheme));
      }
    })
    .catch(() => undefined);

  return () => bridge.unsubscribe(handler);
};

/**
 * Открывает другое мини-приложение VK по app_id.
 *
 * Если известно сообщество, передаём `group_id`: VK открывает приложение
 * в контексте сообщества — поверх его страницы, а не отдельной страницей.
 * На Web параметр игнорируется, на Android/iOS учитывается.
 *
 * Если bridge недоступен (обычный браузер) — открываем ссылку.
 */
export const openVkApp = async (appId: number, url: string): Promise<void> => {
  try {
    const launch = await getLaunchParams();
    await bridge.send('VKWebAppOpenApp', {
      app_id: appId,
      ...(launch.groupId ? { group_id: launch.groupId } : {}),
    });
  } catch {
    const opened = window.open(url, '_blank', 'noopener,noreferrer');
    if (!opened) {
      window.location.href = url;
    }
  }
};

/**
 * Открывает внешнюю ссылку (например, обсуждение сообщества) в новой вкладке.
 *
 * Отдельного метода bridge для произвольных ссылок нет. Используем временный
 * `<a target="_blank">`: внутри клиента VK ссылка откроется во встроенном
 * браузере, в обычном браузере — в новой вкладке.
 *
 * Важно: не переходим по ссылке в текущем окне. Мини-приложение живёт в iframe,
 * а vk.ru запрещает встраивание (`X-Frame-Options`), поэтому такая навигация
 * заменяла бы меню ошибкой `ERR_BLOCKED_BY_RESPONSE`. По той же причине не
 * используем `window.open(..., 'noopener')`: он всегда возвращает `null`,
 * и проверка «окно не открылось» срабатывала бы ложно.
 */
export const openVkLink = (url: string): void => {
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  link.remove();
};

/** Параметры запуска, которые нужны для установки виджета сообщества. */
export interface LaunchParams {
  /** id текущего мини-приложения */
  appId: number | null;
  /** id сообщества, из которого запущено приложение */
  groupId: number | null;
  /** Роль пользователя в сообществе: admin / editor / moder / member / none */
  groupRole: string | null;
  /** Источник запуска (vk_ref) */
  ref: string | null;
  /** Язык интерфейса пользователя ВКонтакте (vk_language), например `ru`. */
  language: string | null;
}

const EMPTY_LAUNCH_PARAMS: LaunchParams = {
  appId: null,
  groupId: null,
  groupRole: null,
  ref: null,
  language: null,
};

const toPositiveInt = (value: unknown): number | null => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const readLaunchParams = (params: Record<string, unknown>): LaunchParams => ({
  appId: toPositiveInt(params.vk_app_id),
  groupId: toPositiveInt(params.vk_group_id),
  groupRole: typeof params.vk_viewer_group_role === 'string' ? params.vk_viewer_group_role : null,
  ref: typeof params.vk_ref === 'string' ? params.vk_ref : null,
  language: typeof params.vk_language === 'string' ? params.vk_language : null,
});

const readLaunchParamsFromUrl = (): LaunchParams => {
  try {
    // На десктопе параметры в query-строке, на мобильных — во фрагменте URL.
    const params = Object.fromEntries(getLocationSearchParams().entries());
    return readLaunchParams(params);
  } catch {
    return EMPTY_LAUNCH_PARAMS;
  }
};

/** Сколько ждём быстрый ответ bridge (проверка поддержки, параметры запуска). */
const QUICK_TIMEOUT_MS = 2000;
/** Сколько ждём, пока пользователь выберет сообщество в диалоге VK. */
const DIALOG_TIMEOUT_MS = 25000;
/** Предпросмотр виджета должен открыться почти сразу. */
const PREVIEW_TIMEOUT_MS = 10000;

class BridgeTimeoutError extends Error {
  constructor() {
    super('VK Bridge timeout');
    this.name = 'BridgeTimeoutError';
  }
}

const isTimeoutError = (error: unknown): boolean => error instanceof BridgeTimeoutError;

/**
 * VK Bridge может не ответить вовсе (метод не поддерживается клиентом или
 * приложение настроено не как плагин сообщества). Ограничиваем ожидание,
 * чтобы интерфейс не «зависал» в состоянии загрузки.
 */
const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new BridgeTimeoutError()), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });

const isMethodSupported = async (
  method: 'VKWebAppAddToCommunity' | 'VKWebAppShowCommunityWidgetPreviewBox',
): Promise<boolean> => {
  try {
    return await withTimeout(bridge.supportsAsync(method), QUICK_TIMEOUT_MS);
  } catch {
    // Проверка недоступна — пробуем вызвать метод напрямую.
    return true;
  }
};

/**
 * id раздела из параметров запуска VK Bridge.
 *
 * На мобильных клиентах адрес WebView может не содержать фрагмент ссылки,
 * а bridge отдаёт его в параметре запуска `hash`. Используется как резервный
 * источник, если раздел не удалось определить по адресу страницы.
 */
export const getSectionFromVk = async (): Promise<string | null> => {
  if (!bridge.isEmbedded()) {
    return null;
  }

  try {
    const params = await withTimeout(
      bridge.send('VKWebAppGetLaunchParams'),
      QUICK_TIMEOUT_MS,
    );
    const hash = (params as { hash?: unknown }).hash;
    return typeof hash === 'string' ? hash : null;
  } catch {
    return null;
  }
};

/**
 * Возвращает параметры запуска мини-приложения.
 * Внутри VK — через bridge, вне VK — из query-строки адреса (там их нет, вернутся null).
 */
export const getLaunchParams = async (): Promise<LaunchParams> => {
  const fromUrl = readLaunchParamsFromUrl();

  // Внутри VK доверяем ответу bridge, а не query-строке: параметры в адресе
  // можно подделать (например, выставить себе роль администратора сообщества
  // и увидеть ссылку на админку). Bridge возвращает настоящие параметры
  // запуска от клиента ВКонтакте.
  if (bridge.isEmbedded()) {
    try {
      const params = await withTimeout(
        bridge.send('VKWebAppGetLaunchParams'),
        QUICK_TIMEOUT_MS,
      );
      const parsed = readLaunchParams(
        params as unknown as Record<string, unknown>,
      );
      if (parsed.appId) {
        return parsed;
      }
    } catch {
      // Bridge не ответил — используем параметры из адреса.
    }
  }

  // Вне VK bridge не отвечает на запросы — остаются параметры из адреса.
  return fromUrl;
};

/**
 * Язык интерфейса текущего пользователя ВКонтакте.
 *
 * Нужен для `users.get`: без явного `lang` VK отдаёт имена на английском
 * (особенно с сервисным ключом), и в рейтинге русские имена превращаются
 * в транслит. Берём язык из параметров запуска, затем из браузера.
 */
export const getVkLanguage = async (): Promise<string> => {
  try {
    const params = await getLaunchParams();
    if (params.language && /^[a-z]{2}$/.test(params.language)) {
      return params.language;
    }
  } catch {
    // Нет параметров запуска — определим язык по браузеру.
  }

  const browserLanguage =
    typeof navigator !== 'undefined' ? String(navigator.language || '') : '';
  const base = browserLanguage.split('-')[0].toLowerCase();
  return /^[a-z]{2}$/.test(base) ? base : 'ru';
};

export type UserTokenResult =
  | { ok: true; token: string }
  | { ok: false; reason: 'not-in-vk' | 'denied' | 'error'; message: string };

/**
 * Запрашивает у текущего пользователя доступ к статистике сообщества и
 * возвращает пользовательский токен.
 *
 * Нужен для рейтинга: ключ сообщества (community token) VK не пускает к
 * `wall.get`, `likes.getList`, `wall.getComments` и `polls.getVoters`
 * (ошибка 27). Пользовательский токен эти методы читать может.
 *
 * VK Bridge разрешает только ограниченный набор scope:
 * `friends, photos, video, stories, pages, status, notes, wall, docs, groups,
 * stats, group_messages, market`. Отдельных `polls`/`likes` в этом списке
 * нет, поэтому запрашиваем `wall`: его достаточно для чтения стены, лайков,
 * комментариев и участников опросов. Сервисный ключ, наоборот, к
 * `polls.getVoters` не пускает (ошибка 28), поэтому опросы читаются только
 * пользовательским токеном.
 *
 * Работает только внутри ВКонтакте: вне VK bridge недоступен.
 */
export const getUserAccessToken = async (
  scope = 'wall',
): Promise<UserTokenResult> => {
  const launch = await getLaunchParams();

  if (!launch.appId) {
    return {
      ok: false,
      reason: 'not-in-vk',
      message:
        'Получить доступ можно только внутри ВКонтакте. Откройте админку ' +
        'в приложении ВК и повторите.',
    };
  }

  try {
    const data = await withTimeout(
      bridge.send('VKWebAppGetAuthToken', {
        app_id: launch.appId,
        scope,
      }),
      DIALOG_TIMEOUT_MS,
    );

    const token = (data as { access_token?: unknown }).access_token;
    if (typeof token !== 'string' || !token) {
      return {
        ok: false,
        reason: 'error',
        message: 'ВКонтакте не вернул токен доступа.',
      };
    }

    return { ok: true, token };
  } catch (error) {
    if (isTimeoutError(error)) {
      return {
        ok: false,
        reason: 'error',
        message: 'ВКонтакте не ответил на запрос доступа. Попробуйте ещё раз.',
      };
    }

    const reason = getErrorReason(error);
    return {
      ok: false,
      reason: /denied/i.test(reason) ? 'denied' : 'error',
      message: reason || 'Не удалось получить доступ к статистике.',
    };
  }
};

/** Достаёт текст ошибки из объекта ошибки VK Bridge. */
const getErrorReason = (error: unknown): string => {
  if (typeof error !== 'object' || error === null) {
    return '';
  }

  const data = (
    error as {
      error_data?: {
        error_reason?: string;
        error_msg?: string;
        error_description?: string | string[];
      };
    }
  ).error_data;

  if (!data) {
    return '';
  }
  if (typeof data.error_reason === 'string') {
    return data.error_reason;
  }
  if (typeof data.error_msg === 'string') {
    return data.error_msg;
  }
  if (Array.isArray(data.error_description)) {
    return data.error_description.join(', ');
  }
  return data.error_description ?? '';
};

export type CommunityWidgetInstallResult =
  | { ok: true; groupId: number; message?: string }
  | { ok: false; reason: 'not-in-vk' | 'denied' | 'error'; message: string };

export type CommunityWidgetUpdateResult =
  | { ok: true; groupId: number; message?: string }
  | { ok: false; reason: 'not-in-vk' | 'no-group' | 'denied' | 'error'; message: string };

/** Адрес и версия VK API для методов, которые вызываются из клиента. */
const VK_API_URL = 'https://api.vk.com/method';
const VK_API_VERSION = '5.199';

/**
 * Сколько ждём ответа VK API через мост: чтение стены и лайков бывает долгим.
 */
const API_CALL_TIMEOUT_MS = 30000;

/** Ошибка VK API, пришедшая через мост, с кодом для повторов и подсказок. */
export class VkBridgeApiError extends Error {
  code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = 'VkBridgeApiError';
    this.code = code;
  }
}

/**
 * Вызов метода VK API через VK Bridge (`VKWebAppCallAPIMethod`).
 *
 * Почему не `fetch` к `api.vk.com`: VK отдаёт заголовок
 * `Access-Control-Allow-Origin` только для своих доменов (`vk.com`). Для
 * мини-приложения на своём домене браузер блокирует прямой запрос, и в
 * консоли появляется `TypeError: Failed to fetch` — именно из-за этого
 * браузерный расчёт рейтинга не работал. Мост выполняет запрос на стороне
 * клиента ВКонтакте, поэтому CORS не мешает.
 *
 * Работает только внутри ВК: вне клиента моста нет.
 */
export const callVkApiFromClient = async <T>(
  method: string,
  params: Record<string, string | number>,
  accessToken: string,
): Promise<T> => {
  if (!bridge.isEmbedded()) {
    throw new Error(
      'Прямой вызов VK API из браузера заблокирован (CORS). ' +
        'Откройте админку внутри приложения ВКонтакте или задайте ' +
        'сервисный ключ приложения на сервере.',
    );
  }

  const stringParams: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    stringParams[key] = String(value);
  }
  stringParams.access_token = accessToken;
  stringParams.v = VK_API_VERSION;

  try {
    const data = await withTimeout(
      bridge.send('VKWebAppCallAPIMethod', {
        method,
        params: stringParams as unknown as Record<'access_token' | 'v', string> &
          Record<string, string | number>,
      }),
      API_CALL_TIMEOUT_MS,
    );

    const payload = data as {
      response?: T;
      error?: { error_code?: number; error_msg?: string };
    };

    if (payload.error) {
      throw new VkBridgeApiError(
        Number(payload.error.error_code) || 0,
        payload.error.error_msg ?? `${method}: ошибка VK API`,
      );
    }

    return payload.response as T;
  } catch (error) {
    if (error instanceof VkBridgeApiError || isTimeoutError(error)) {
      throw error;
    }

    // VK Bridge отклоняет промис объектом `{ error_data: {...} }`.
    const data = (
      error as {
        error_data?: { error_code?: number; error_msg?: string };
      }
    )?.error_data;

    if (data) {
      throw new VkBridgeApiError(
        Number(data.error_code) || 0,
        data.error_msg ?? getErrorReason(error) ?? `${method}: ошибка VK API`,
      );
    }

    throw error;
  }
};

/**
 * Вызов метода VK API ключом сообщества напрямую (`fetch`).
 *
 * Оставлен для окружений, где CORS не мешает (например, локальная отладка).
 * В мини-приложении внутри ВК для методов с ключом сообщества используйте
 * `callVkApiFromClient`.
 */
const callVkApi = async <T>(
  method: string,
  params: Record<string, string>,
  accessToken: string,
): Promise<T> => {
  const body = new URLSearchParams({
    ...params,
    access_token: accessToken,
    v: VK_API_VERSION,
  });

  const response = await fetch(`${VK_API_URL}/${method}`, { method: 'POST', body });
  const payload = (await response.json()) as {
    response?: T;
    error?: { error_msg?: string; error_code?: number };
  };

  if (payload.error) {
    throw new Error(payload.error.error_msg ?? `${method}: ошибка VK API`);
  }

  return payload.response as T;
};

/**
 * Вызов метода VK API с токеном (сообщества или пользователя).
 *
 * Внутри ВКонтакте запрос идёт через мост (`VKWebAppCallAPIMethod`): прямой
 * `fetch` к `api.vk.com` из WebView блокируется CORS, и загрузка картинок
 * виджета падала с «Failed to fetch». Вне ВК (локальная отладка) моста нет —
 * используем прямой запрос.
 */
const callVkApiWithToken = async <T>(
  method: string,
  params: Record<string, string>,
  accessToken: string,
): Promise<T> =>
  bridge.isEmbedded()
    ? callVkApiFromClient<T>(method, params, accessToken)
    : callVkApi<T>(method, params, accessToken);

/** Итоговый размер картинки плитки; VK требует загружать в тройном размере. */
const TILE_IMAGE_WIDTH = 480;
const TILE_IMAGE_HEIGHT = 720;

/**
 * Приводит картинку к 480×720 (пропорции плитки 160×240) по принципу `cover`.
 * Квадратный исходник иначе не пройдёт проверку размера на сервере VK.
 */
const renderTileImage = async (blob: Blob): Promise<Blob> => {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = TILE_IMAGE_WIDTH;
  canvas.height = TILE_IMAGE_HEIGHT;

  const context = canvas.getContext('2d');
  if (!context) {
    throw new Error('Canvas недоступен в этом клиенте');
  }

  const scale = Math.max(
    TILE_IMAGE_WIDTH / bitmap.width,
    TILE_IMAGE_HEIGHT / bitmap.height,
  );
  const width = bitmap.width * scale;
  const height = bitmap.height * scale;

  context.drawImage(
    bitmap,
    (TILE_IMAGE_WIDTH - width) / 2,
    (TILE_IMAGE_HEIGHT - height) / 2,
    width,
    height,
  );
  bitmap.close();

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) => {
        if (result) {
          resolve(result);
        } else {
          reject(new Error('Не удалось подготовить картинку плитки'));
        }
      },
      'image/png',
    );
  });
};

/**
 * Отправляет картинку на сервер загрузки VK.
 *
 * Сначала через сервер приложения: он пересылает файл в VK напрямую, без
 * CORS. Если сервер недоступен (статический хостинг), пробуем прямой POST —
 * он может упасть с «Failed to fetch», но это лучше, чем ничего.
 */
const uploadTileFile = async (
  uploadUrl: string,
  blob: Blob,
  name: string,
): Promise<string> => {
  const proxyPath = `${import.meta.env.BASE_URL}api/widget/upload-icon?url=${encodeURIComponent(uploadUrl)}`;

  try {
    const proxyResponse = await fetch(proxyPath, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: blob,
    });
    if (proxyResponse.ok) {
      return await proxyResponse.text();
    }
  } catch {
    // Сервер недоступен — пробуем прямой запрос к VK.
  }

  const form = new FormData();
  form.append('file', blob, name);
  const directResponse = await fetch(uploadUrl, { method: 'POST', body: form });
  const directText = await directResponse.text();
  if (!directResponse.ok) {
    throw new Error(`Загрузка картинки не удалась: ${directText.slice(0, 120)}`);
  }
  return directText;
};

/**
 * Загружает картинку в коллекцию сообщества и возвращает её `icon_id`.
 *
 * Виджет принимает изображение только так: URL, data-URI и локальный файл
 * в `code` не работают, нужен идентификатор из коллекции сообщества.
 */
const uploadWidgetIcon = async (
  accessToken: string,
  url: string,
  name: string,
): Promise<string> => {
  const imageResponse = await fetch(url);
  if (!imageResponse.ok) {
    throw new Error(`Не удалось прочитать картинку виджета (${imageResponse.status})`);
  }
  const blob = await renderTileImage(await imageResponse.blob());

  const { upload_url: uploadUrl } = await callVkApiWithToken<{ upload_url: string }>(
    'appWidgets.getGroupImageUploadServer',
    { image_type: '160x240' },
    accessToken,
  );

  const uploadText = await uploadTileFile(uploadUrl, blob, name);

  let uploadResult: unknown;
  try {
    uploadResult = JSON.parse(uploadText);
  } catch {
    throw new Error('Сервер загрузки VK вернул не JSON');
  }

  const saved = await callVkApiWithToken<{ id: string }>(
    'appWidgets.saveGroupImage',
    { image: btoa(JSON.stringify(uploadResult)) },
    accessToken,
  );

  return saved.id;
};

/** Картинки, загруженные за текущую сессию: чтобы не грузить их повторно. */
const uploadedWidgetIcons = new Map<number | 'unknown', Record<string, string>>();

type WidgetIconsResult =
  | { ok: true; ids: Record<string, string> }
  | { ok: false; message: string };

/**
 * Возвращает `icon_id` для плиток виджета.
 *
 * Сначала берём готовые идентификаторы из `widgetIcons.json`, если они
 * принадлежат этому сообществу: тогда грузить ничего не нужно. Иначе загружаем
 * картинки в коллекцию сообщества через VK API (мост) и кэшируем результат на
 * сессию по сообществу, чтобы «обновить → установить» не грузили картинки
 * повторно.
 */
const ensureWidgetIconIds = async (
  accessToken: string,
  groupId?: number,
): Promise<WidgetIconsResult> => {
  // Для этого сообщества уже есть готовые `icon_id` — используем их.
  if (groupId) {
    const stored = getStoredWidgetIconIdsForGroup(groupId);
    if (stored) {
      return { ok: true, ids: stored };
    }
  }

  const cacheKey: number | 'unknown' = groupId ?? 'unknown';
  const cached = uploadedWidgetIcons.get(cacheKey);
  if (cached) {
    return { ok: true, ids: cached };
  }

  try {
    const iconIds: Record<string, string> = {};
    for (const item of MENU_ITEMS) {
      iconIds[item.id] = await uploadWidgetIcon(
        accessToken,
        item.widgetImage,
        `${item.id}.png`,
      );
    }
    uploadedWidgetIcons.set(cacheKey, iconIds);
    return { ok: true, ids: iconIds };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'неизвестная ошибка';
    console.warn('[vkBridge] не удалось загрузить картинки виджета', error);
    return { ok: false, message };
  }
};

/**
 * Обновляет уже установленный виджет сообщества, не открывая экран установки.
 *
 * VK хранит `code` виджета с момента установки, поэтому изменения в приложении
 * сами по себе не попадают в сообщество. Метод `appWidgets.update` заменяет
 * `type` и `code` установленного блока.
 *
 * Нужен ключ сообщества с правом `app_widget` — его выдаёт администратору
 * `VKWebAppGetCommunityToken`.
 *
 * @see https://dev.vk.com/ru/method/appWidgets.update
 */
export const updateCommunityWidget = async (
  type: CommunityWidgetType = DEFAULT_WIDGET_TYPE,
): Promise<CommunityWidgetUpdateResult> => {
  const launch = await getLaunchParams();

  if (!launch.appId) {
    return {
      ok: false,
      reason: 'not-in-vk',
      message: 'Обновить виджет можно только внутри ВКонтакте.',
    };
  }

  if (!launch.groupId) {
    return {
      ok: false,
      reason: 'no-group',
      message: 'Приложение открыто не из сообщества.',
    };
  }

  try {
    const tokenData = await withTimeout(
      bridge.send('VKWebAppGetCommunityToken', {
        app_id: launch.appId,
        group_id: launch.groupId,
        scope: 'app_widget',
      }),
      DIALOG_TIMEOUT_MS,
    );

    const accessToken = tokenData.access_token;
    if (!accessToken) {
      return { ok: false, reason: 'error', message: 'Ключ сообщества не получен.' };
    }

    const icons = await ensureWidgetIconIds(accessToken, launch.groupId);

    await callVkApiWithToken<number>(
      'appWidgets.update',
      {
        type,
        code: buildWidgetCode(
          launch.appId,
          type,
          icons.ok ? icons.ids : undefined,
          launch.groupId,
        ),
      },
      accessToken,
    );

    return {
      ok: true,
      groupId: launch.groupId,
      ...(icons.ok
        ? {}
        : {
            message:
              `Виджет обновлён, но картинки загрузить не удалось (${icons.message}). ` +
              'Показано фото сообщества.',
          }),
    };
  } catch (error) {
    if (isTimeoutError(error)) {
      return {
        ok: false,
        reason: 'error',
        message: 'VK не ответил на запрос ключа сообщества. Попробуйте переустановить виджет.',
      };
    }

    const reason =
      error instanceof VkBridgeApiError
        ? error.message
        : getErrorReason(error) || (error instanceof Error ? error.message : '');
    return {
      ok: false,
      reason: /access|denied|permission/i.test(reason) ? 'denied' : 'error',
      message: reason || 'Не удалось обновить виджет.',
    };
  }
};

/**
 * Устанавливает виджет сообщества (блок в верхней части страницы сообщества).
 *
 * Шаги по документации VK:
 * 1. `VKWebAppAddToCommunity` — добавить плагин в сообщество (если приложение
 *    запущено не из сообщества и мы не знаем group_id);
 * 2. `VKWebAppShowCommunityWidgetPreviewBox` — показать админу предпросмотр
 *    виджета, из которого он его устанавливает.
 *
 * @see https://dev.vk.com/ru/api/community-apps-widgets/getting-started
 */
export const installCommunityWidget = async (
  type: CommunityWidgetType = DEFAULT_WIDGET_TYPE,
): Promise<CommunityWidgetInstallResult> => {
  const launch = await getLaunchParams();

  if (!launch.appId) {
    return {
      ok: false,
      reason: 'not-in-vk',
      message: 'Установить виджет можно только внутри ВКонтакте.',
    };
  }

  let groupId = launch.groupId;

  if (!groupId) {
    if (!(await isMethodSupported('VKWebAppAddToCommunity'))) {
      return {
        ok: false,
        reason: 'error',
        message:
          'Этот клиент VK не поддерживает добавление приложения в сообщество. Попробуйте открыть приложение в другом клиенте ВКонтакте.',
      };
    }

    try {
      const data = await withTimeout(bridge.send('VKWebAppAddToCommunity'), DIALOG_TIMEOUT_MS);
      groupId = toPositiveInt(data.group_id);
    } catch (error) {
      if (isTimeoutError(error)) {
        console.warn('[vkBridge] VKWebAppAddToCommunity не ответил за отведённое время');
        return {
          ok: false,
          reason: 'error',
          message:
            'Окно выбора сообщества не открылось. Проверьте, что приложение добавлено как плагин для сообществ и в его настройках включён «Запуск приложения из сообщества».',
        };
      }

      const reason = getErrorReason(error);
      return {
        ok: false,
        reason: /denied/i.test(reason) ? 'denied' : 'error',
        message: reason || 'Не удалось добавить приложение в сообщество.',
      };
    }
  }

  if (!groupId) {
    return { ok: false, reason: 'error', message: 'Сообщество не выбрано.' };
  }

  if (!(await isMethodSupported('VKWebAppShowCommunityWidgetPreviewBox'))) {
    return {
      ok: false,
      reason: 'error',
      message:
        'Этот клиент VK не поддерживает установку виджетов сообщества. Попробуйте открыть приложение в другом клиенте ВКонтакте.',
    };
  }

  // Картинки для плиток: VK принимает только `icon_id`, поэтому перед показом
  // предпросмотра всегда загружаем их в коллекцию сообщества ключом сообщества.
  // Идентификаторы из `widgetIcons.json` принадлежат конкретному сообществу и
  // для другого недействительны, поэтому не переиспользуем их — грузим заново.
  let iconIds: Record<string, string> | undefined;
  let iconWarning: string | undefined;
  try {
    const tokenData = await withTimeout(
      bridge.send('VKWebAppGetCommunityToken', {
        app_id: launch.appId,
        group_id: groupId,
        scope: 'app_widget',
      }),
      DIALOG_TIMEOUT_MS,
    );
    if (tokenData.access_token) {
      const icons = await ensureWidgetIconIds(tokenData.access_token, groupId);
      if (icons.ok) {
        iconIds = icons.ids;
      } else {
        iconWarning = icons.message;
      }
    } else {
      iconWarning = 'ключ сообщества не получен';
    }
  } catch (error) {
    iconWarning = error instanceof Error ? error.message : 'неизвестная ошибка';
    console.warn('[vkBridge] картинки виджета не загружены', error);
  }

  try {
    const data = await withTimeout(
      bridge.send('VKWebAppShowCommunityWidgetPreviewBox', {
        group_id: groupId,
        type,
        code: buildWidgetCode(launch.appId, type, iconIds, groupId),
      }),
      PREVIEW_TIMEOUT_MS,
    );

    if (data.result) {
      return {
        ok: true,
        groupId,
        ...(iconWarning
          ? {
              message:
                `Виджет установлен, но картинки загрузить не удалось (${iconWarning}). ` +
                'Показано фото сообщества.',
            }
          : {}),
      };
    }
    return { ok: false, reason: 'error', message: 'Экран установки виджета не открылся.' };
  } catch (error) {
    if (isTimeoutError(error)) {
      console.warn('[vkBridge] VKWebAppShowCommunityWidgetPreviewBox не ответил за отведённое время');
      return {
        ok: false,
        reason: 'error',
        message:
          'Экран установки виджета не открылся. Проверьте, что приложение настроено как плагин для сообществ, а вы — администратор этого сообщества.',
      };
    }

    const reason = getErrorReason(error);
    return {
      ok: false,
      reason: /denied/i.test(reason) ? 'denied' : 'error',
      message: reason || 'Не удалось открыть установку виджета.',
    };
  }
};
