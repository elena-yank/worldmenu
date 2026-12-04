import { MENU_ITEMS } from './data/menu';
import type { MenuItem } from './data/menu';
import { getTileLinkOverride } from './data/linkStore';
import widgetIconIds from './data/widgetIcons.json';

/**
 * Типы виджетов сообщества, которые умеет собирать приложение.
 *
 * VK поддерживает ещё `table`, `cover_list`, `match`, `matches`, `donation` —
 * их можно добавить сюда, когда появится подходящий контент.
 *
 * @see https://dev.vk.com/ru/reference/objects/app-widget
 */
export type CommunityWidgetType = 'list' | 'compact_list' | 'tiles';

/**
 * Тип виджета по умолчанию — плитки с картинками.
 * Именно `tiles` визуально ближе всего к сетке плиток внутри приложения:
 * VK раскладывает карточки сам, а не выводит строки-ссылки.
 */
export const DEFAULT_WIDGET_TYPE: CommunityWidgetType = 'tiles';

/** Строка виджета-списка (`list` / `compact_list`). */
export interface WidgetListRow {
  title: string;
  title_url?: string;
}

/** Плитка виджета `tiles`. */
export interface WidgetTile {
  title: string;
  descr?: string;
  /** Идентификатор картинки 160×240 (загружается в коллекцию сообщества). */
  icon_id?: string;
  url?: string;
}

export interface ListWidgetData {
  title: string;
  rows: WidgetListRow[];
  more?: string;
  more_url?: string;
}

export interface TilesWidgetData {
  title: string;
  tiles: WidgetTile[];
  more?: string;
  more_url?: string;
}

export type CommunityWidgetData = ListWidgetData | TilesWidgetData;

/** Заголовок блока в зоне виджета сообщества. */
export const WIDGET_TITLE = '► МЕНЮ';

/**
 * Ссылка внутрь мини-приложения.
 *
 * Виджеты сообществ могут содержать только внутренние ссылки на vk.com и vk.me,
 * поэтому внешние URL в виджете использовать нельзя.
 */
export const buildAppLink = (appId: number, sectionId?: string): string => {
  const base = `https://vk.com/app${appId}`;
  return sectionId ? `${base}#${sectionId}` : base;
};

/**
 * Ссылка на приложение в контексте сообщества.
 *
 * Формат `vk.ru/app<APP_ID>_-<GROUP_ID>` VK использует для запуска плагина
 * внутри сообщества: клиент открывает приложение поверх страницы сообщества,
 * а не отдельной страницей. Если приложение не добавлено в сообщество
 * плагином, VK откроет его как обычное мини-приложение.
 *
 * `sectionId` передаётся после `#`: по документации VK произвольные параметры
 * при запуске по прямой ссылке передаются только так (знак `?` не работает).
 * VK кладёт всё, что было после `#`, в параметр запуска `hash`.
 *
 * @see https://dev.vk.com/ru/development/launch/launch-params
 * @see https://dev.vk.com/ru/plugins/creating-and-settings
 */
export const buildCommunityAppLink = (
  appId: number,
  groupId: number,
  sectionId?: string,
): string => {
  const base = `https://vk.ru/app${appId}_-${groupId}`;
  return sectionId ? `${base}#${encodeURIComponent(sectionId)}` : base;
};

/**
 * Куда ведёт плитка:
 * - плитка-приложение открывает своё мини-приложение в контексте сообщества
 *   (`vk.ru/app<id>_-<group_id>`), чтобы VK показал его поверх страницы
 *   сообщества, а не отдельной страницей;
 * - плитка-раздел тоже открывается в контексте сообщества (поверх страницы
 *   сообщества) и передаёт раздел через `#` — приложение сразу показывает
 *   нужное модальное окно. Без `group_id` остаётся прямая ссылка с hash.
 */
const menuItemLink = (appId: number, item: MenuItem, groupId?: number): string => {
  // Ссылки «Распределение» и «Получить палочку» можно менять в редакторе.
  const override = getTileLinkOverride(item.id);

  if (item.kind === 'link') {
    return override?.url ?? item.url;
  }
  if (item.kind === 'app') {
    const resolvedAppId = override?.appId ?? item.appId;
    return groupId
      ? buildCommunityAppLink(resolvedAppId, groupId)
      : override?.url ?? item.url;
  }
  return groupId
    ? buildCommunityAppLink(appId, groupId, item.id)
    : buildAppLink(appId, item.id);
};

/**
 * Картинки, загруженные в коллекцию сообщества
 * (см. `scripts/upload-widget-icons.mjs`). Файл генерируется скриптом.
 */
const UPLOADED_ICON_IDS = widgetIconIds as Record<string, string>;

/**
 * Готовые идентификаторы картинок из `widgetIcons.json`, если они принадлежат
 * указанному сообществу. Формат `icon_id` — `<owner_id>_<photo_id>`, где
 * `owner_id` совпадает с `group_id`, поэтому чужие идентификаторы отбрасываем:
 * VK их не примет (ошибка «icon is not a valid id»).
 */
export const getStoredWidgetIconIdsForGroup = (
  groupId: number,
): Record<string, string> | undefined => {
  const belongs = MENU_ITEMS.every((item) =>
    UPLOADED_ICON_IDS[item.id]?.startsWith(`${groupId}_`),
  );
  return belongs ? UPLOADED_ICON_IDS : undefined;
};

/**
 * Возвращает функцию «пункт меню → icon_id».
 *
 * VK принимает картинку только как идентификатор изображения из коллекции
 * сообщества (160×240). Источник выбирается так:
 * 1. идентификаторы, загруженные только что из приложения (переданы в `iconIds`);
 * 2. готовые идентификаторы из `src/data/widgetIcons.json`, если они принадлежат
 *    этому же сообществу (совпадает `owner_id` в `icon_id`);
 * 3. `club<group_id>` — фото сообщества (VK может показать пустой квадрат,
 *    но `icon_id` для `tiles` обязателен, иначе VK отклоняет виджет);
 * 4. если не известен и `group_id` — `icon_id` не передаём.
 */
const resolveTileIconId = (
  iconIds?: Record<string, string>,
  groupId?: number,
): ((item: MenuItem) => string | undefined) => {
  const source =
    iconIds && MENU_ITEMS.every((item) => iconIds[item.id])
      ? iconIds
      : groupId
        ? getStoredWidgetIconIdsForGroup(groupId)
        : undefined;

  if (source) {
    return (item) => source[item.id];
  }

  if (groupId) {
    return () => `club${groupId}`;
  }

  return () => undefined;
};

/**
 * Собирает JSON виджета из пунктов меню.
 * Виджет обновляется только при переустановке — для динамических данных нужен
 * серверный `appWidgets.update` (см. docs/vk-guide.md).
 */
export const buildCommunityWidget = (
  appId: number,
  type: CommunityWidgetType = DEFAULT_WIDGET_TYPE,
  iconIds?: Record<string, string>,
  groupId?: number,
): CommunityWidgetData => {
  const footer = {
    more: 'Открыть меню',
    // В контексте сообщества футер открывает приложение поверх его страницы.
    more_url: groupId ? buildCommunityAppLink(appId, groupId) : buildAppLink(appId),
  };

  if (type === 'tiles') {
    const iconId = resolveTileIconId(iconIds, groupId);

    return {
      title: WIDGET_TITLE,
      tiles: MENU_ITEMS.map((item) => {
        // VK требует, чтобы `descr` был либо у всех плиток, либо ни у одной.
        // Показываем только названия пунктов — без подписей.
        const tile: WidgetTile = {
          title: item.title,
          url: menuItemLink(appId, item, groupId),
        };
        const icon = iconId(item);
        if (icon) {
          tile.icon_id = icon;
        }
        return tile;
      }),
      ...footer,
    };
  }

  return {
    title: WIDGET_TITLE,
    rows: MENU_ITEMS.map((item) => ({
      title: item.title,
      title_url: menuItemLink(appId, item, groupId),
    })),
    ...footer,
  };
};

/**
 * Код виджета на VKScript: VK выполняет его и рисует блок в зоне виджета.
 * Формат — `return { ... };`, где объект описывает виджет выбранного типа.
 */
export const buildWidgetCode = (
  appId: number,
  type: CommunityWidgetType = DEFAULT_WIDGET_TYPE,
  iconIds?: Record<string, string>,
  groupId?: number,
): string => `return ${JSON.stringify(buildCommunityWidget(appId, type, iconIds, groupId))};`;

/** id всех разделов меню — чтобы отличить раздел от служебных параметров. */
const KNOWN_SECTION_IDS = new Set(MENU_ITEMS.map((item) => item.id));

/**
 * Параметры запуска из адреса страницы.
 *
 * На десктопе VK кладёт их в query-строку (`?...`), а в мобильных клиентах —
 * во фрагмент (`#vk_app_id=...&hash=info`). Поэтому читаем оба источника:
 * иначе на телефоне раздел не находится и открывается просто меню.
 */
export const getLocationSearchParams = (): URLSearchParams => {
  const params = new URLSearchParams(window.location.search);
  const rawHash = window.location.hash.replace(/^#/, '');

  if (rawHash) {
    const hashParams = new URLSearchParams(rawHash);
    hashParams.forEach((value, key) => {
      if (!params.has(key)) {
        params.set(key, value);
      }
    });
  }

  return params;
};

/**
 * Приводит значение к id раздела.
 *
 * Поддерживает `info`, `#info`, `/#info`, `%23info`, а также строку
 * параметров запуска (`vk_app_id=1&hash=info`), из которой достаёт `hash`,
 * `section`, `ref` или `vk_ref`.
 */
export const normalizeSectionId = (raw: string | null | undefined): string | null => {
  if (!raw) {
    return null;
  }

  let value = raw.trim();
  try {
    value = decodeURIComponent(value);
  } catch {
    // Некорректное кодирование — работаем со строкой как есть.
  }

  value = value.replace(/^#?\/?/, '').trim();
  if (!value) {
    return null;
  }

  if (value.includes('=') || value.includes('&')) {
    const params = new URLSearchParams(value);
    for (const key of ['hash', 'section', 'ref', 'vk_ref']) {
      const nested = normalizeSectionId(params.get(key));
      if (nested) {
        return nested;
      }
    }
    return null;
  }

  const segment = value.split(/[&?/#]/)[0];
  return segment || null;
};

/**
 * Достаёт id раздела из адреса страницы.
 *
 * Виджет ведёт на `vk.ru/app<id>_-<group>#<section>`. VK передаёт всё, что было
 * после `#`, в параметре запуска `hash` (query-строка iframe), поэтому сначала
 * читаем его. Дополнительно поддерживаем `window.location.hash`, `vk_ref`/`ref`
 * и `?section=` — это удобно при локальной проверке и в прямой ссылке.
 *
 * @see https://dev.vk.com/ru/development/launch/launch-params
 */
export const getSectionFromLocation = (): string | null => {
  const params = getLocationSearchParams();

  const candidates = [
    // Фрагмент целиком идёт первым: VK может оставить в query-строке
    // параметр запуска `hash` от предыдущего запуска, а актуальный раздел
    // положить в `#...`. На мобильных во фрагменте лежат параметры запуска —
    // `normalizeSectionId` достанет `hash` и оттуда.
    window.location.hash,
    params.get('hash'),
    params.get('section'),
    params.get('vk_ref'),
    params.get('ref'),
  ];

  for (const candidate of candidates) {
    const section = normalizeSectionId(candidate);
    if (section && KNOWN_SECTION_IDS.has(section)) {
      return section;
    }
  }

  // Ничего из известных разделов — вернём первое осмысленное значение,
  // решение о поддержке раздела принимает вызывающий код.
  for (const candidate of candidates) {
    const section = normalizeSectionId(candidate);
    if (section) {
      return section;
    }
  }

  return null;
};

/**
 * Достаёт id раздела из произвольного адреса.
 *
 * Нужен для события `VKWebAppChangeFragment`: VK присылает новый `location`
 * (полный URL, путь или просто `#раздел`) без перезагрузки страницы.
 * Поддерживает и полный адрес, и строку параметров запуска.
 */
export const getSectionFromUrl = (
  rawLocation: string | null | undefined,
): string | null => {
  if (!rawLocation) {
    return null;
  }

  const direct = normalizeSectionId(rawLocation);
  if (direct && KNOWN_SECTION_IDS.has(direct)) {
    return direct;
  }

  try {
    const url = new URL(rawLocation, window.location.href);
    const candidates = [
      // Явный фрагмент важнее параметра запуска `hash`: последний может
      // относиться к предыдущему запуску приложения.
      url.hash,
      url.searchParams.get('hash'),
      url.searchParams.get('section'),
      url.searchParams.get('vk_ref'),
      url.searchParams.get('ref'),
    ];

    for (const candidate of candidates) {
      const section = normalizeSectionId(candidate);
      if (section && KNOWN_SECTION_IDS.has(section)) {
        return section;
      }
    }
  } catch {
    // Некорректный адрес — остаётся только прямое значение выше.
  }

  return direct;
};
