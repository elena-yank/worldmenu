/**
 * Сервер мини-приложения.
 *
 * Делает две вещи:
 *  1. раздаёт собранную статику из `dist` по подпути `/worldmenu/`;
 *  2. хранит опубликованное содержимое (`content` + `links`) в PostgreSQL
 *     (если задан `DATABASE_URL`) или в JSON-файле, и отдаёт его всем
 *     клиентам (включая WebView ВКонтакте).
 *
 * Без этого правки из админки жили только в localStorage браузера
 * администратора и не попадали в приложение ВК.
 *
 * Запуск: `node server/index.mjs`.
 *
 * Переменные окружения:
 *  - PORT          — порт (по умолчанию 8080);
 *  - BASE_PATH     — подпуть приложения (по умолчанию `/worldmenu`);
 *  - STATIC_DIR    — папка со сборкой (по умолчанию `./dist`);
 *  - DATA_DIR      — папка с данными (по умолчанию `./data`);
 *  - DATABASE_URL  — строка подключения PostgreSQL, например
 *                    `postgresql://postgres:password@localhost:5432/vidget`.
 *                    Если задана — содержимое хранится в базе (и дублируется
 *                    в JSON-файл как зеркало). Если нет — только в файле;
 *  - DB_CONNECT_ATTEMPTS — сколько раз пробовать подключиться к базе
 *                    при старте (по умолчанию 10, пауза 2 с);
 *  - DB_RECONNECT_INTERVAL_MS — как часто пробовать переподключиться, пока
 *                    база недоступна (по умолчанию 60000 мс);
 *  - BACKUP_LIMIT  — сколько резервных копий хранить (по умолчанию 20);
 *  - ADMIN_PASSWORD — необязательный пароль в открытом виде; если задан,
 *                     используется вместо PBKDF2-хеша из `admin-password.json`;
 *  - MAX_BODY_BYTES — максимальный размер запроса с содержимым (по умолчанию 50 МБ).
 */
import { createServer } from 'node:http';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pbkdf2Sync, timingSafeEqual } from 'node:crypto';
import { gzipSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8080);
const BASE_PATH = (process.env.BASE_PATH ?? '/worldmenu').replace(/\/+$/, '');
const STATIC_DIR = resolve(process.env.STATIC_DIR || join(ROOT, 'dist'));
const DATA_DIR = resolve(process.env.DATA_DIR || join(ROOT, 'data'));
const DATA_FILE = join(DATA_DIR, 'content.json');
/**
 * Токен для чтения статистики сообщества (получен в админке через
 * VKWebAppGetAuthToken). Лежит отдельно от content.json и никогда не
 * отдаётся публичным API — иначе токен утёк бы всем клиентам.
 */
const RATING_TOKEN_FILE = join(DATA_DIR, 'rating-token.json');
/** id сообщества для рейтинга, сохранённый из админки. */
const RATING_CONFIG_FILE = join(DATA_DIR, 'rating-config.json');
/**
 * Авторы предложенных записей («предложка»), запомненные до публикации.
 *
 * VK не отдаёт в API, кто предложил запись, если пост опубликован от имени
 * сообщества без подписи (`signer_id` пустой). Поэтому при обновлении рейтинга
 * читаем список предложенных записей и запоминаем автора по тексту: когда
 * запись опубликуют, её автор будет известен.
 */
const RATING_SUGGESTS_FILE = join(DATA_DIR, 'rating-suggests.json');
/** Сколько секунд храним предложенные записи для сопоставления с постами. */
const RATING_SUGGEST_TTL_SEC = 60 * 24 * 60 * 60;
const BACKUP_DIR = join(DATA_DIR, 'backups');
const BACKUP_LIMIT = Number(process.env.BACKUP_LIMIT || 20);
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 50 * 1024 * 1024);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

// --- Рейтинг сообщества ---
// Сервисный ключ приложения для чтения статистики стены
// (посты, лайки, комментарии, опросы). Он не связан с ключом виджета,
// который используется скриптом `npm run widget:icons`.
//
// Ключ встроен по умолчанию, чтобы рейтинг работал без ручной настройки:
// админка больше не просит токен. Переменная окружения VK_RATING_TOKEN
// при необходимости перекрывает встроенный ключ.
const DEFAULT_RATING_TOKEN =
  'c973eab5c973eab5c973eab5efca3647bdcc973c973eab5a38b5aa5f707e5f6d3394aa2';
const VK_RATING_TOKEN = process.env.VK_RATING_TOKEN || DEFAULT_RATING_TOKEN;
/** id сообщества без минуса: `123456` (можно передать `-123456` или `club123456`). */
const VK_RATING_GROUP_ID =
  Number(String(process.env.VK_RATING_GROUP_ID || '').replace(/\D+/g, '')) || 0;
const VK_API_VERSION = '5.199';
/** Максимум постов, которые просматриваются за один пересчёт. */
const MAX_RATING_POSTS = Number(process.env.MAX_RATING_POSTS || 100);
/**
 * Насколько назад смотрим посты ради комментариев.
 *
 * Комментарий под старым постом — тоже активность за период, поэтому ленту
 * читаем с запасом: иначе комментарии под постами, опубликованными до начала
 * периода, в рейтинг не попадали.
 */
const RATING_COMMENT_LOOKBACK_SEC = 90 * 24 * 60 * 60;
/** Сколько веток ответов разбираем у одного поста (защита от лимитов VK). */
const MAX_RATING_THREADS_PER_POST = 50;
/** Языки, которые принимает `users.get` (иначе VK вернёт ошибку). */
const RATING_LANGUAGES = new Set(['ru', 'uk', 'be', 'en', 'es', 'fi', 'de', 'it']);
const DEFAULT_RATING_LANGUAGE = 'ru';

const DATABASE_URL = process.env.DATABASE_URL || '';
const DB_CONNECT_ATTEMPTS = Number(process.env.DB_CONNECT_ATTEMPTS || 10);
const DB_TABLE = 'app_content';
/** Как часто пробовать переподключиться, пока база недоступна. */
const DB_RECONNECT_INTERVAL_MS = Number(
  process.env.DB_RECONNECT_INTERVAL_MS || 60000,
);
/** Пауза между «внеплановыми» попытками при запросах к API. */
const DB_RECONNECT_COOLDOWN_MS = 5000;

/** Пул PostgreSQL. `null` — храним содержимое в JSON-файле. */
let pool = null;
/** Последняя ошибка подключения — показываем её в админке. */
let lastDbError = null;
/** Текущая попытка подключения, чтобы не открывать несколько пулов сразу. */
let connecting = null;
/** Время последней попытки подключения (для паузы между попытками). */
let lastConnectAt = 0;
/** Загруженный пакет `pg` (импортируется один раз). */
let pgModule;

/** Запущены ли мы внутри контейнера (нужно для проверки тома данных). */
const IN_DOCKER = existsSync('/.dockerenv');

/**
 * Как смонтирован каталог данных.
 *
 * Это критично для сохранности правок: если контейнер запущен без `-v`,
 * Docker создаёт АНОНИМНЫЙ том (из-за `VOLUME` в Dockerfile). При удалении
 * контейнера такой том остаётся «висячим», а новый контейнер получает
 * пустой — именно так правки админки и «сбрасываются» после пересоздания.
 *
 * Возвращает:
 *  - `named`     — именованный том (`-v vidget-data:/app/data`) — безопасно;
 *  - `bind`      — папка хоста (`-v /opt/vidget/data:/app/data`) — безопасно;
 *  - `anonymous` — анонимный том Docker — данные привязаны к контейнеру;
 *  - `none`      — том не смонтирован, пишем в слой контейнера;
 *  - `unknown`   — не удалось определить (не Linux, нет /proc).
 */
const detectDataMount = () => {
  try {
    const mountInfo = readFileSync('/proc/self/mountinfo', 'utf8');
    const line = mountInfo
      .split('\n')
      .find((entry) => entry.split(' ')[4] === DATA_DIR);
    if (!line) {
      return { kind: 'none' };
    }

    // Поле 4 (индекс 3) — корень монтирования внутри устройства.
    const root = line.split(' ')[3] ?? '';
    const anonymous = root.match(/\/volumes\/([0-9a-f]{64})\/_data$/);
    if (anonymous) {
      return { kind: 'anonymous' };
    }
    const named = root.match(/\/volumes\/([^/]+)\/_data$/);
    if (named) {
      return { kind: 'named', name: named[1] };
    }
    if (root.startsWith('/')) {
      return { kind: 'bind', path: root };
    }
  } catch {
    // Не Linux или /proc недоступен — просто не знаем.
  }
  return { kind: 'unknown' };
};

/**
 * Сведения о хранилище для API и логов. Клиент показывает их в админке,
 * чтобы администратор сразу видел, переживут ли правки пересоздание
 * контейнера.
 */
const getStorageInfo = () => {
  const mount = detectDataMount();
  return {
    storage: pool ? 'postgres' : 'file',
    databaseConfigured: Boolean(DATABASE_URL),
    // Причина, по которой база не подключилась: ECONNREFUSED, неверный
    // пароль и т. п. Админка показывает её рядом с предупреждением.
    databaseError: pool ? null : lastDbError,
    dataMount: mount.kind,
    dataVolumeName: mount.name ?? null,
    // В PostgreSQL данные живут отдельно от контейнера. Файл — только
    // на именованном томе или папке хоста. `unknown` — не Linux: считаем,
    // что данные лежат на диске хоста (локальная разработка).
    persistent:
      Boolean(pool) ||
      mount.kind === 'named' ||
      mount.kind === 'bind' ||
      mount.kind === 'unknown' ||
      (mount.kind === 'none' && !IN_DOCKER),
  };
};

/** Громко предупреждает о конфигурации, в которой правки можно потерять. */
const warnAboutStorage = () => {
  const info = getStorageInfo();

  if (info.storage === 'file' && info.databaseConfigured) {
    console.error(
      '[server] ВНИМАНИЕ: DATABASE_URL задан, но PostgreSQL недоступен — ' +
        'данные пишутся в JSON-файл. Проверьте, что база запущена и строка ' +
        'подключения верна.' +
        (lastDbError ? ` Последняя ошибка: ${lastDbError}` : ''),
    );
  }

  if (info.storage === 'file' && info.dataMount === 'anonymous') {
    console.error(
      '[server] ВНИМАНИЕ: /app/data — АНОНИМНЫЙ том Docker. Он привязан к ' +
        'текущему контейнеру: после `docker rm` новый контейнер получит пустой ' +
        'том, и правки админки пропадут. Запускайте с ' +
        '`-v vidget-data:/app/data`.',
    );
  }

  if (info.storage === 'file' && info.dataMount === 'none' && IN_DOCKER) {
    console.warn(
      '[server] ВНИМАНИЕ: /app/data не смонтирован постоянным томом — при ' +
        'пересоздании контейнера правки пропадут. Добавьте ' +
        '`-v vidget-data:/app/data`.',
    );
  }
};

const PASSWORD_CONFIG = JSON.parse(
  readFileSync(join(ROOT, 'admin-password.json'), 'utf8'),
);

/** Проверка пароля администратора: либо env-пароль, либо PBKDF2-хеш. */
const verifyPassword = (password) => {
  if (!password) {
    return false;
  }

  if (ADMIN_PASSWORD) {
    const provided = Buffer.from(password);
    const expected = Buffer.from(ADMIN_PASSWORD);
    return (
      provided.length === expected.length && timingSafeEqual(provided, expected)
    );
  }

  try {
    const salt = Buffer.from(PASSWORD_CONFIG.salt, 'base64');
    const expected = Buffer.from(PASSWORD_CONFIG.hash, 'base64');
    const actual = pbkdf2Sync(
      password,
      salt,
      PASSWORD_CONFIG.iterations,
      expected.length,
      'sha256',
    );
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const COMPRESSIBLE = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.svg',
  '.txt',
  '.map',
]);

const sendJson = (res, status, payload) => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
};

const readRequestBody = (req, limit) =>
  new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const error = new Error('Слишком большой запрос');
        error.code = 'TOO_LARGE';
        rejectBody(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });

/** Снимок из JSON-файла: используется как зеркало и как резервный вариант. */
const readFileSnapshot = async () => {
  try {
    const raw = await readFile(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      content: parsed?.content ?? null,
      links: parsed?.links ?? null,
      rating: parsed?.rating ?? null,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn('[server] не удалось прочитать данные из файла:', error.message);
    }
    return { content: null, links: null, rating: null, updatedAt: null };
  }
};

/** Преобразует строку таблицы PostgreSQL в снимок для API. */
const rowToSnapshot = (row) => {
  if (!row) {
    return null;
  }

  const updated = row.updated_at;
  return {
    content: row.content ?? null,
    links: row.links ?? null,
    rating: row.rating ?? null,
    updatedAt:
      updated instanceof Date
        ? updated.toISOString()
        : typeof updated === 'string'
          ? new Date(updated).toISOString()
          : null,
  };
};

/** Атомарно сохраняет содержимое в JSON-файл: временный файл + rename. */
const writeFileSnapshot = async (snapshot) => {
  await mkdir(DATA_DIR, { recursive: true });
  const tmpFile = `${DATA_FILE}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpFile, JSON.stringify(snapshot, null, 2), 'utf8');
  await rename(tmpFile, DATA_FILE);
};

/** Удаляет старые резервные копии, оставляя последние BACKUP_LIMIT. */
const pruneBackups = async () => {
  try {
    const entries = await readdir(BACKUP_DIR);
    const files = entries
      .filter((name) => /^content-.*\.json$/.test(name))
      .sort();
    const extra = files.length - BACKUP_LIMIT;
    for (let index = 0; index < extra; index += 1) {
      await unlink(join(BACKUP_DIR, files[index]));
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn('[server] не удалось почистить резервные копии:', error.message);
    }
  }
};

/**
 * Резервная копия предыдущей версии. Пишется при каждом сохранении и не
 * зависит от основного хранилища — страховка от случайной перезаписи.
 */
const backupSnapshot = async (snapshot) => {
  if (!snapshot || (!snapshot.content && !snapshot.links)) {
    return;
  }

  try {
    await mkdir(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await writeFile(
      join(BACKUP_DIR, `content-${stamp}.json`),
      JSON.stringify(snapshot, null, 2),
      'utf8',
    );
    await pruneBackups();
  } catch (error) {
    console.warn('[server] не удалось создать резервную копию:', error.message);
  }
};

/** Читает содержимое: PostgreSQL → JSON-файл → пустой снимок. */
const readSnapshot = async () => {
  // База могла быть недоступна при старте и подняться позже — пробуем снова.
  await ensurePostgres();
  if (pool) {
    try {
      const { rows } = await pool.query(
        `SELECT content, links, rating, updated_at FROM ${DB_TABLE} WHERE id = 1`,
      );
      const snapshot = rowToSnapshot(rows[0]);
      if (snapshot && (snapshot.content || snapshot.links || snapshot.rating)) {
        return snapshot;
      }
    } catch (error) {
      console.warn(
        '[server] PostgreSQL: не удалось прочитать данные:',
        error.message,
      );
    }
  }

  return readFileSnapshot();
};

/**
 * Сохраняет снимок. Если подключён PostgreSQL — пишет в таблицу и дублирует
 * в JSON-файл; если база недоступна — остаётся файл, чтобы ничего не потерять.
 */
const writeSnapshot = async (snapshot) => {
  // Перед сохранением тоже пробуем восстановить соединение с базой.
  await ensurePostgres();
  if (pool) {
    try {
      const { rows } = await pool.query(
        `INSERT INTO ${DB_TABLE} (id, content, links, rating, updated_at)
         VALUES (1, $1::jsonb, $2::jsonb, $3::jsonb, now())
         ON CONFLICT (id) DO UPDATE
           SET content = EXCLUDED.content,
               links = EXCLUDED.links,
               rating = EXCLUDED.rating,
               updated_at = now()
         RETURNING content, links, rating, updated_at`,
        [
          JSON.stringify(snapshot.content),
          JSON.stringify(snapshot.links),
          JSON.stringify(snapshot.rating ?? null),
        ],
      );
      const saved = rowToSnapshot(rows[0]) ?? snapshot;
      // Зеркало в файл: быстрый откат и работа без базы.
      await writeFileSnapshot(saved).catch((error) =>
        console.warn('[server] не удалось записать зеркало:', error.message),
      );
      return saved;
    } catch (error) {
      console.error(
        '[server] PostgreSQL: не удалось сохранить, пишу в JSON-файл:',
        error.message,
      );
    }
  }

  await writeFileSnapshot(snapshot);
  return snapshot;
};

/** Загружает пакет `pg` один раз. */
const loadPg = async () => {
  if (pgModule) {
    return pgModule;
  }
  try {
    pgModule = await import('pg');
    return pgModule;
  } catch {
    lastDbError = 'пакет "pg" не установлен';
    console.error(
      '[server] DATABASE_URL задан, но пакет "pg" не установлен — ' +
        'работаю с JSON-файлом. Выполните `npm install`.',
    );
    return null;
  }
};

/** Ошибка «база данных не существует» (PostgreSQL код 3D000). */
const isMissingDatabaseError = (error) => {
  if (!error) {
    return false;
  }
  if (error.code === '3D000') {
    return true;
  }
  return /database .* does not exist/i.test(String(error.message || ''));
};

/**
 * Создаёт базу из `DATABASE_URL`, если её ещё нет. Пробует один раз за
 * процесс: подключается к служебной базе `postgres` теми же учётными данными
 * и выполняет `CREATE DATABASE`. Если прав нет — возвращает `false`,
 * сервер продолжит работать с JSON-файлом.
 */
let dbCreateAttempted = false;
const createDatabaseIfMissing = async (pg) => {
  if (dbCreateAttempted) {
    return false;
  }
  dbCreateAttempted = true;

  let parsed;
  try {
    parsed = new URL(DATABASE_URL);
  } catch {
    return false;
  }

  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!dbName || dbName === 'postgres') {
    return false;
  }

  const adminUrl = new URL(DATABASE_URL);
  adminUrl.pathname = '/postgres';
  const admin = new pg.default.Client({
    connectionString: adminUrl.toString(),
    connectionTimeoutMillis: 5000,
  });

  try {
    await admin.connect();
    // Имя базы может содержать кавычки — экранируем их удвоением.
    const escaped = dbName.replace(/"/g, '""');
    await admin.query(`CREATE DATABASE "${escaped}"`);
    console.log(`[server] база данных "${dbName}" создана автоматически`);
    return true;
  } catch (error) {
    console.warn(
      `[server] не удалось создать базу "${dbName}" автоматически: ${error.message}. ` +
        'Создайте её вручную (CREATE DATABASE) или проверьте права пользователя.',
    );
    return false;
  } finally {
    await admin.end().catch(() => {});
  }
};

/** Создаёт таблицу и применяет миграции к уже существующей. */
const initSchema = async (client) => {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${DB_TABLE} (
      id smallint PRIMARY KEY DEFAULT 1,
      content jsonb,
      links jsonb,
      rating jsonb,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ${DB_TABLE}_single_row CHECK (id = 1)
    )
  `);
  // Миграция старых таблиц: колонка рейтинга появилась позже.
  await client.query(
    `ALTER TABLE ${DB_TABLE} ADD COLUMN IF NOT EXISTS rating jsonb`,
  );
};

/**
 * Подключается к PostgreSQL. Повторяет попытки `attempts` раз с паузой 2 с:
 * база может стартовать позже приложения. Возвращает `true`, если пул готов.
 */
const connectPostgres = async (attempts = 1) => {
  if (!DATABASE_URL || pool) {
    return Boolean(pool);
  }
  if (connecting) {
    return connecting;
  }

  lastConnectAt = Date.now();
  connecting = (async () => {
    const pg = await loadPg();
    if (!pg) {
      return false;
    }

    const candidate = new pg.default.Pool({
      connectionString: DATABASE_URL,
      max: 5,
      connectionTimeoutMillis: 5000,
    });
    candidate.on('error', (error) => {
      lastDbError = error.message;
      console.error('[server] ошибка соединения PostgreSQL:', error.message);
    });

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        await initSchema(candidate);
        pool = candidate;
        lastDbError = null;
        console.log('[server] PostgreSQL подключён');
        return true;
      } catch (error) {
        let failure = error;

        // Базы ещё нет — создаём её и сразу повторяем, не расходуя попытку.
        if (isMissingDatabaseError(failure) && !dbCreateAttempted) {
          const created = await createDatabaseIfMissing(pg);
          if (created) {
            try {
              await initSchema(candidate);
              pool = candidate;
              lastDbError = null;
              console.log('[server] PostgreSQL подключён (база создана)');
              return true;
            } catch (retryError) {
              failure = retryError;
            }
          }
        }

        // При переподключении по таймеру не засоряем лог одной и той же
        // ошибкой каждую минуту — пишем только когда текст изменился.
        const changed = lastDbError !== failure.message;
        lastDbError = failure.message;
        if (changed || attempts > 1) {
          console.warn(
            `[server] PostgreSQL недоступен (попытка ${attempt}/${attempts}): ${failure.message}`,
          );
        }
        if (attempt < attempts) {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 2000));
        }
      }
    }

    await candidate.end().catch(() => {});
    return false;
  })().finally(() => {
    connecting = null;
  });

  return connecting;
};

/**
 * Пробует подключиться, если база настроена, но пула ещё нет. Вызывается
 * перед чтением/записью и по таймеру: если PostgreSQL поднялся позже
 * приложения, сервер подключится сам, без перезапуска контейнера.
 */
const ensurePostgres = async () => {
  if (!DATABASE_URL || pool) {
    return Boolean(pool);
  }
  if (connecting) {
    return connecting;
  }
  if (Date.now() - lastConnectAt < DB_RECONNECT_COOLDOWN_MS) {
    return false;
  }
  return connectPostgres(1);
};

/**
 * Фоновые попытки переподключения. Раньше после неудачи при старте пул
 * оставался `null` навсегда: сервер писал в файл до ручного перезапуска,
 * даже если база уже поднялась. Теперь он «догоняет» базу сам.
 */
const startDbWatchdog = () => {
  if (!DATABASE_URL) {
    return;
  }
  const timer = setInterval(() => {
    if (!pool) {
      void ensurePostgres();
    }
  }, DB_RECONNECT_INTERVAL_MS);
  // Таймер не должен удерживать процесс при остановке контейнера.
  timer.unref?.();
};

/**
 * Готовит хранилище к работе: подключает PostgreSQL и переносит туда данные
 * из старого JSON-файла, если таблица ещё пуста.
 */
const prepareStorage = async () => {
  if (DATABASE_URL) {
    await connectPostgres(DB_CONNECT_ATTEMPTS);
  }

  if (pool) {
    try {
      const { rows } = await pool.query(
        `SELECT content, links, rating, updated_at FROM ${DB_TABLE} WHERE id = 1`,
      );
      const existing = rowToSnapshot(rows[0]);

      if (existing && (existing.content || existing.links || existing.rating)) {
        // Держим файловое зеркало свежим на случай проблем с базой.
        await writeFileSnapshot(existing).catch(() => {});
        console.log('[server] хранилище: PostgreSQL (данные загружены)');
        return;
      }

      const legacy = await readFileSnapshot();
      if (legacy.content || legacy.links || legacy.rating) {
        await writeSnapshot(legacy);
        console.log(
          '[server] хранилище: PostgreSQL (данные перенесены из JSON-файла)',
        );
        return;
      }

      console.log('[server] хранилище: PostgreSQL (пусто — ждём публикацию)');
      return;
    } catch (error) {
      console.warn(
        '[server] PostgreSQL: ошибка инициализации хранилища:',
        error.message,
      );
    }
  }

  console.log(`[server] хранилище: JSON-файл ${DATA_FILE}`);
};

const getAuthPassword = (req) => {
  const header = req.headers['x-admin-password'];
  if (typeof header === 'string' && header) {
    return header;
  }

  const authorization = req.headers.authorization;
  if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
    return authorization.slice('Bearer '.length).trim();
  }

  return '';
};

// ---------------------------------------------------------------------------
// Вход администратора
// ---------------------------------------------------------------------------

/** Окно и лимит попыток входа с одного IP. */
const ADMIN_LOGIN_WINDOW_MS = 5 * 60 * 1000;
const ADMIN_LOGIN_MAX_ATTEMPTS = 20;
/** ip → { count, resetAt }. */
const adminLoginAttempts = new Map();

const getClientIp = (req) => {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress ?? 'unknown';
};

/** Учитывает попытку входа. `false` — лимит исчерпан. */
const registerAdminLoginAttempt = (req) => {
  const ip = getClientIp(req);
  const now = Date.now();
  const entry = adminLoginAttempts.get(ip);

  if (!entry || entry.resetAt <= now) {
    adminLoginAttempts.set(ip, {
      count: 1,
      resetAt: now + ADMIN_LOGIN_WINDOW_MS,
    });
    return true;
  }

  entry.count += 1;
  return entry.count <= ADMIN_LOGIN_MAX_ATTEMPTS;
};

const clearAdminLoginAttempts = (req) => {
  adminLoginAttempts.delete(getClientIp(req));
};

/**
 * Проверка пароля администратора.
 *
 * Хеш пароля больше не попадает в клиентскую сборку: браузер присылает
 * пароль сюда, сервер сверяет его с `admin-password.json`. Плюс ограничение
 * числа попыток, чтобы пароль нельзя было перебирать.
 */
const handleAdminVerify = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    sendJson(res, 405, { error: 'Метод не поддерживается.' });
    return;
  }

  if (!registerAdminLoginAttempt(req)) {
    sendJson(res, 429, {
      error: 'Слишком много попыток входа. Попробуйте через несколько минут.',
    });
    return;
  }

  let parsed;
  try {
    const raw = await readRequestBody(req, 16 * 1024);
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    sendJson(res, 400, { error: 'Тело запроса — не JSON.' });
    return;
  }

  const password =
    parsed && typeof parsed.password === 'string' ? parsed.password : '';

  if (!verifyPassword(password)) {
    sendJson(res, 401, { error: 'Неверный пароль администратора.' });
    return;
  }

  clearAdminLoginAttempts(req);
  sendJson(res, 200, { ok: true });
};

// ---------------------------------------------------------------------------
// Рейтинг сообщества
// ---------------------------------------------------------------------------

const DEFAULT_RATING_WEIGHTS = { like: 1, comment: 2, poll: 3, post: 5 };

const RATING_PERIOD_LABELS = {
  week: 'за текущую неделю',
  '2weeks': 'за последние 2 недели',
  '3weeks': 'за последние 3 недели',
  month: 'за текущий месяц',
  custom: 'за выбранный период',
};

/** Москва — UTC+3 круглый год, поэтому смещение фиксированное. */
const MOSCOW_OFFSET_MS = 3 * 60 * 60 * 1000;

/** Приводит id сообщества к положительному числу (`-123`, `club123` → `123`). */
const normalizeGroupId = (raw) => {
  const digits = String(raw ?? '').replace(/\D+/g, '');
  const id = Number(digits);
  return Number.isInteger(id) && id > 0 ? id : 0;
};

/** Приводит баллы за активности к безопасным неотрицательным числам. */
const normalizeWeights = (raw) => {
  const source = raw && typeof raw === 'object' ? raw : {};
  const pick = (key) => {
    const value = Number(source[key]);
    return Number.isFinite(value) && value >= 0
      ? value
      : DEFAULT_RATING_WEIGHTS[key];
  };
  return {
    like: pick('like'),
    comment: pick('comment'),
    poll: pick('poll'),
    post: pick('post'),
  };
};

/** Состояние рейтинга: настройки баллов + последний снимок. */
const normalizeRatingState = (raw) => {
  if (!raw || typeof raw !== 'object') {
    return { weights: { ...DEFAULT_RATING_WEIGHTS }, snapshot: null };
  }
  return {
    weights: normalizeWeights(raw.weights),
    snapshot:
      raw.snapshot && typeof raw.snapshot === 'object' ? raw.snapshot : null,
  };
};

/** Разбирает дату `YYYY-MM-DD` как полночь по Москве (в UTC-мс). */
const parseMoscowDate = (value) => {
  const match = String(value ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = Date.UTC(year, month - 1, day);
  if (Number.isNaN(utc)) {
    return null;
  }
  return utc - MOSCOW_OFFSET_MS;
};

/** «2026-11-01» → «01.11.2026». */
const formatMoscowDate = (value) => {
  const match = String(value ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : String(value ?? '');
};

/**
 * Границы периода в московском времени.
 *  - week    — с понедельника текущей недели;
 *  - 2weeks  — с понедельника прошлой недели;
 *  - 3weeks  — с понедельника позапрошлой недели;
 *  - month   — с 1-го числа текущего месяца;
 *  - custom  — конкретные даты `start`/`end` (включительно).
 * Возвращает Unix-время в секундах (как в VK API).
 */
const getRatingPeriodRange = (period, custom) => {
  if (period === 'custom') {
    const startUtc = parseMoscowDate(custom?.start);
    const endUtc = parseMoscowDate(custom?.end);
    if (startUtc === null || endUtc === null) {
      const error = new Error(
        'Укажите корректные даты начала и конца периода (формат ГГГГ-ММ-ДД).',
      );
      error.status = 400;
      throw error;
    }
    if (endUtc < startUtc) {
      const error = new Error('Дата конца периода раньше даты начала.');
      error.status = 400;
      throw error;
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
  const weekday = nowMoscow.getUTCDay(); // 0 — воскресенье, 1 — понедельник
  const daysFromMonday = (weekday + 6) % 7;

  let startMoscowUtc;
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
 * Токен для чтения статистики.
 *
 * Приоритет: токен, сохранённый из админки (файл в томе данных), затем
 * переменная окружения VK_RATING_TOKEN. Файл важнее: администратор может
 * заменить неудачный ключ из окружения, не перезапуская контейнер.
 */
let ratingTokenValue = '';
/** Откуда взят токен: 'file' (из админки) или 'env' (переменная окружения). */
let ratingTokenSource = null;
let ratingTokenLoaded = false;

const ensureRatingToken = async () => {
  if (ratingTokenLoaded) {
    return ratingTokenValue;
  }
  ratingTokenLoaded = true;

  try {
    const raw = await readFile(RATING_TOKEN_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.token === 'string' && parsed.token) {
      ratingTokenValue = parsed.token;
      ratingTokenSource = 'file';
      return ratingTokenValue;
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn(
        '[server] не удалось прочитать токен рейтинга:',
        error.message,
      );
    }
  }

  if (VK_RATING_TOKEN) {
    ratingTokenValue = VK_RATING_TOKEN;
    ratingTokenSource = 'env';
  }

  return ratingTokenValue;
};

/** id сообщества: сначала сохранённый из админки, затем VK_RATING_GROUP_ID. */
let ratingGroupIdValue = 0;
let ratingGroupIdSource = null;
let ratingGroupIdLoaded = false;

const ensureRatingGroupId = async () => {
  if (ratingGroupIdLoaded) {
    return ratingGroupIdValue;
  }
  ratingGroupIdLoaded = true;

  try {
    const raw = await readFile(RATING_CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const id = Number(parsed?.groupId);
    if (Number.isInteger(id) && id > 0) {
      ratingGroupIdValue = id;
      ratingGroupIdSource = 'file';
      return id;
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn(
        '[server] не удалось прочитать id сообщества для рейтинга:',
        error.message,
      );
    }
  }

  if (VK_RATING_GROUP_ID) {
    ratingGroupIdValue = VK_RATING_GROUP_ID;
    ratingGroupIdSource = 'env';
  }

  return ratingGroupIdValue;
};

/** Сохраняет id сообщества из админки. */
const saveRatingGroupId = async (groupId) => {
  await mkdir(DATA_DIR, { recursive: true });
  const tmpFile = `${RATING_CONFIG_FILE}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpFile, JSON.stringify({ groupId }, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  await rename(tmpFile, RATING_CONFIG_FILE);
  ratingGroupIdValue = groupId;
  ratingGroupIdSource = 'file';
  ratingGroupIdLoaded = true;
};

/**
 * Нормализует текст записи, чтобы сопоставить предложенную запись с уже
 * опубликованным постом (VK при публикации может изменить только оформление).
 */
const normalizeSuggestionText = (text) =>
  String(text ?? '')
    .replace(/^[\s►•·—–-]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 200);

/** Запомненные авторы предложенных записей: `{ userId, key, date, savedAt }`. */
let ratingSuggestionItems = null;
let ratingSuggestionWarned = false;

const loadRatingSuggestions = async () => {
  if (ratingSuggestionItems) {
    return ratingSuggestionItems;
  }
  try {
    const raw = await readFile(RATING_SUGGESTS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    ratingSuggestionItems = Array.isArray(parsed?.items) ? parsed.items : [];
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn(
        '[server] не удалось прочитать предложенные записи:',
        error.message,
      );
    }
    ratingSuggestionItems = [];
  }
  return ratingSuggestionItems;
};

const saveRatingSuggestions = async () => {
  await mkdir(DATA_DIR, { recursive: true });
  const tmpFile = `${RATING_SUGGESTS_FILE}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(
    tmpFile,
    JSON.stringify({ items: ratingSuggestionItems ?? [] }, null, 2),
    { encoding: 'utf8', mode: 0o600 },
  );
  await rename(tmpFile, RATING_SUGGESTS_FILE);
};

/**
 * Читает список предложенных записей и запоминает их авторов.
 *
 * Нужно для постов из «предложки»: после публикации VK отдаёт их от имени
 * сообщества, а `signer_id` у них пустой. Пока запись ещё в предложке,
 * `from_id` — это её автор, поэтому запоминаем связку «текст → автор» и
 * используем при расчёте рейтинга.
 */
const pollRatingSuggestions = async () => {
  try {
    const token = await ensureRatingToken();
    const groupId = await ensureRatingGroupId();
    if (!token || !groupId) {
      return;
    }

    const response = await callVk('wall.get', {
      owner_id: -groupId,
      count: 100,
      filter: 'suggests',
    });
    const items = Array.isArray(response?.items) ? response.items : [];
    const list = await loadRatingSuggestions();
    const now = Math.floor(Date.now() / 1000);
    const known = new Set(list.map((item) => item.key));
    let changed = false;

    for (const item of items) {
      const userId = Number(item?.from_id);
      const key = normalizeSuggestionText(item?.text);
      if (!(userId > 0) || !key || known.has(key)) {
        continue;
      }
      list.push({ userId, key, date: Number(item.date) || now, savedAt: now });
      known.add(key);
      changed = true;
    }

    const cutoff = now - RATING_SUGGEST_TTL_SEC;
    const fresh = list.filter((item) => (Number(item.savedAt) || 0) >= cutoff);
    if (fresh.length !== list.length) {
      changed = true;
    }
    ratingSuggestionItems = fresh;

    if (changed) {
      await saveRatingSuggestions();
    }
  } catch (error) {
    // Не критично: без этого авторы «предложки» без подписи просто не
    // получат баллы, остальной рейтинг считается как обычно.
    if (!ratingSuggestionWarned) {
      ratingSuggestionWarned = true;
      console.warn(
        '[server] не удалось прочитать предложенные записи:',
        error.message,
      );
    }
  }
};

/** Автор предложенной записи по тексту опубликованного поста. */
const findSuggestionAuthor = async (text) => {
  const key = normalizeSuggestionText(text);
  if (!key) {
    return 0;
  }
  const list = await loadRatingSuggestions();
  const match = list.find((item) => item.key === key);
  return match ? Number(match.userId) || 0 : 0;
};

/** Сохраняет токен из админки отдельным файлом (не попадает в API). */
const saveRatingToken = async (token) => {
  await mkdir(DATA_DIR, { recursive: true });
  const tmpFile = `${RATING_TOKEN_FILE}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(
    tmpFile,
    JSON.stringify({ token, updatedAt: new Date().toISOString() }, null, 2),
    { encoding: 'utf8', mode: 0o600 },
  );
  await rename(tmpFile, RATING_TOKEN_FILE);
  ratingTokenValue = token;
  ratingTokenSource = 'file';
  ratingTokenLoaded = true;
};

/** Удаляет токен из админки; если задан env-токен, возвращается к нему. */
const clearRatingToken = async () => {
  try {
    await unlink(RATING_TOKEN_FILE);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
  }
  ratingTokenValue = VK_RATING_TOKEN || '';
  ratingTokenSource = VK_RATING_TOKEN ? 'env' : null;
  ratingTokenLoaded = true;
  return ratingTokenValue;
};

/**
 * Код ошибки VK «метод недоступен сервисному ключу» (28).
 *
 * `polls.getVoters` VK отдаёт только пользовательскому токену, поэтому со
 * встроенным сервисным ключом это ожидаемое ограничение, а не сбой: лайки,
 * комментарии и посты читаются, а участников опросов сервисный ключ не видит.
 */
const VK_SERVICE_TOKEN_ERROR = 28;

/** Ошибка «метод недоступен сервисному ключу». */
const isServiceTokenUnavailable = (error) =>
  error?.code === VK_SERVICE_TOKEN_ERROR ||
  /service token/i.test(String(error?.message ?? ''));

/** Ключ сообщества: VK разрешает ~20 запросов/с, держим небольшой зазор. */
let lastVkCallAt = 0;
const vkThrottle = async () => {
  const wait = 65 - (Date.now() - lastVkCallAt);
  if (wait > 0) {
    await new Promise((resolveWait) => setTimeout(resolveWait, wait));
  }
  lastVkCallAt = Date.now();
};

/**
 * Вызов метода VK API конкретным токеном с повтором при лимите запросов.
 * Токен передаётся явно: это нужно, чтобы проверить новый ключ до сохранения.
 */
const callVkWithToken = async (token, method, params, attempt = 0) => {
  await vkThrottle();

  const body = new URLSearchParams({
    ...params,
    access_token: token,
    v: VK_API_VERSION,
  });

  const response = await fetch(`https://api.vk.com/method/${method}`, {
    method: 'POST',
    body,
  });
  const payload = await response.json();

  if (payload.error) {
    // 6 — too many requests, 10 — internal server error: пробуем ещё раз.
    if ((payload.error.error_code === 6 || payload.error.error_code === 10) && attempt < 3) {
      await new Promise((resolveWait) =>
        setTimeout(resolveWait, 600 * (attempt + 1)),
      );
      return callVkWithToken(token, method, params, attempt + 1);
    }
    const error = new Error(
      payload.error.error_msg ?? `${method}: ошибка VK API`,
    );
    error.code = payload.error.error_code;
    error.method = method;
    throw error;
  }

  return payload.response;
};

/** Вызов метода VK API токеном для чтения статистики. */
const callVk = async (method, params) => {
  const token = await ensureRatingToken();
  if (!token) {
    const error = new Error(
      'Не задан токен для чтения статистики. Получите доступ в админке ' +
        'или задайте VK_RATING_TOKEN.',
    );
    error.status = 400;
    throw error;
  }

  return callVkWithToken(token, method, params);
};

/**
 * Понятная подсказка к коду ошибки VK API.
 *
 * Главная причина проблем с рейтингом — ключ сообщества: VK не разрешает
 * `wall.get`, `likes.getList`, `wall.getComments` и `polls.getVoters` с
 * авторизацией сообщества (ошибка 27), сколько бы прав ни было у ключа.
 * Правами это не лечится — нужен пользовательский токен или сервисный ключ.
 */
const vkAccessHint = (error) => {
  switch (error?.code) {
    case 5:
      return (
        ' Токен недействителен или истёк — получите доступ заново в админке ' +
        'или вставьте новый сервисный ключ.'
      );
    case 27:
      return (
        ' Это ключ сообщества (community token): VK принципиально запрещает ' +
        'wall.get с авторизацией сообщества, права «стена» тут не помогают. ' +
        'Нужен пользовательский токен — кнопка «Получить доступ через ' +
        'ВКонтакте» в админке, открытой внутри ВК, — либо сервисный ключ ' +
        'приложения (dev.vk.com → «Настройки» → «Сервисный ключ доступа»).'
      );
    case 15:
      return (
        ' Нет доступа к стене: сообщество закрытое либо у токена нет прав. ' +
        'Нужен пользовательский токен администратора или участника сообщества.'
      );
    case 7:
      return ' Нет прав на это действие — проверьте права токена.';
    case 28:
      return (
        ' Сервисный ключ не видит участников опросов: VK отдаёт ' +
        'polls.getVoters только пользовательскому токену. Остальные данные ' +
        'рейтинга при этом считаются.'
      );
    case 100:
      return ' Неверные параметры запроса — проверьте ID сообщества.';
    default:
      return '';
  }
};

/**
 * Тип токена по его реальным возможностям.
 *
 * `wall.get` умеют и сервисный, и пользовательский токен, а ключ сообщества
 * VK к нему не пускает вовсе. Поэтому «читает стену» ещё не значит «подходит
 * для рейтинга»: рейтингу нужны `likes.getList` и `wall.getComments`, которые
 * доступны только пользовательскому и сервисному ключу. Проверяем именно их.
 */
const detectTokenKind = async (groupId, postId) => {
  if (!groupId || !postId) {
    return 'unknown';
  }

  try {
    await callVk('likes.getList', {
      type: 'post',
      owner_id: -groupId,
      item_id: postId,
      count: 1,
    });
  } catch (error) {
    if (error?.code === 27) {
      return 'community';
    }
    if (error?.code === 5) {
      return 'invalid';
    }
    if (error?.code === 15) {
      return 'no-access';
    }
    return 'unknown';
  }

  // Лайки читаются. Отличить пользовательский токен от сервисного можно
  // по `users.get` без параметров: он отвечает только пользовательскому.
  try {
    const me = await callVk('users.get', {});
    if (Array.isArray(me) && me.length > 0) {
      return 'user';
    }
  } catch {
    // сервисный ключ — это нормально
  }

  return 'service';
};

/**
 * Посты сообщества, опубликованные не раньше `since - RATING_COMMENT_LOOKBACK_SEC`.
 *
 * Лайки считаем только у постов периода (у лайка в VK нет даты), а
 * комментарии — у всех прочитанных постов, но только написанные внутри
 * периода. Иначе комментарии под старыми постами терялись.
 */
const fetchVkPosts = async (groupId, since) => {
  const posts = [];
  const lookbackSince = since - RATING_COMMENT_LOOKBACK_SEC;
  const count = 100;
  let offset = 0;
  let total = Infinity;

  while (offset < total && posts.length < MAX_RATING_POSTS) {
    const response = await callVk('wall.get', {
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
      if (posts.length >= MAX_RATING_POSTS) {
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
const fetchPostLikes = async (groupId, postId) => {
  const users = [];
  const count = 1000;
  let offset = 0;
  let total = Infinity;

  while (offset < total) {
    const response = await callVk('likes.getList', {
      type: 'post',
      owner_id: -groupId,
      item_id: postId,
      count,
      offset,
    });
    total = Number(response?.count) || 0;
    const items = Array.isArray(response?.items) ? response.items : [];
    users.push(...items);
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
const isRatingDateInPeriod = (date, since, until) =>
  date >= since && date <= until;

/**
 * Авторы ответов в ветке комментария.
 *
 * `wall.getComments` отдаёт только комментарии верхнего уровня, ответы лежат
 * отдельной веткой — без этого вызова их авторы не попадали в рейтинг.
 */
const fetchCommentThreadAuthors = async (
  groupId,
  postId,
  commentId,
  since,
  until,
) => {
  const authors = [];
  const count = 100;
  let offset = 0;
  let total = Infinity;

  while (offset < total) {
    const response = await callVk('wall.getComments', {
      owner_id: -groupId,
      post_id: postId,
      comment_id: commentId,
      count,
      offset,
      sort: 'asc',
      need_likes: 0,
    });
    total = Number(response?.count) || 0;
    const items = Array.isArray(response?.items) ? response.items : [];
    for (const comment of items) {
      if (
        isRatingDateInPeriod(Number(comment.date), since, until) &&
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
const fetchPostComments = async (groupId, postId, since, until) => {
  const comments = [];
  const threadIds = [];
  const count = 100;
  let offset = 0;
  let total = Infinity;

  while (offset < total) {
    const response = await callVk('wall.getComments', {
      owner_id: -groupId,
      post_id: postId,
      count,
      offset,
      sort: 'asc',
      need_likes: 0,
    });
    total = Number(response?.count) || 0;
    const items = Array.isArray(response?.items) ? response.items : [];
    for (const comment of items) {
      if (
        isRatingDateInPeriod(Number(comment.date), since, until) &&
        Number(comment.from_id) > 0
      ) {
        comments.push(Number(comment.from_id));
      }
      const replies = Number(comment.thread?.count) || 0;
      if (replies > 0 && threadIds.length < MAX_RATING_THREADS_PER_POST) {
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
      comments.push(
        ...(await fetchCommentThreadAuthors(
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

  return comments;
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
 *
 * Возвращает собранные id, максимальное количество голосов по вариантам и
 * размер текущей страницы (для пагинации).
 */
const extractPollVoters = (response) => {
  const answers = Array.isArray(response)
    ? response
    : response && typeof response === 'object'
      ? Object.values(response)
      : [];

  const voters = [];
  let total = 0;
  let received = 0;

  for (const answer of answers) {
    if (!answer || typeof answer !== 'object') {
      continue;
    }

    const container = answer.users ?? answer;
    let items = [];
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
      answerCount = Number(container.count) || 0;
      if (Array.isArray(container.items)) {
        items = container.items;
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
        voter && typeof voter === 'object' ? voter.id : voter,
      );
      if (Number.isInteger(id) && id > 0) {
        voters.push(id);
      }
    }
  }

  return { voters, total, received };
};

/** Участники опроса, прикреплённого к посту. */
const fetchPollVoters = async (groupId, poll) => {
  // `answer_ids` — обязательный параметр `polls.getVoters`; без него VK
  // возвращает ошибку 100. Варианты ответа приходят вместе с постом.
  const answerIds = (Array.isArray(poll.answers) ? poll.answers : [])
    .map((answer) => Number(answer?.id))
    .filter((id) => Number.isInteger(id) && id > 0);
  if (answerIds.length === 0) {
    throw new Error('у опроса нет вариантов ответа');
  }

  const voters = [];
  const seen = new Set();
  const count = 1000;
  let offset = 0;
  let total = Infinity;

  while (offset < total) {
    // `fields` не передаём: имена участников всё равно загружаются отдельно
    // через `users.get`, а `photo_100` в списке допустимых полей этого
    // метода нет.
    const response = await callVk('polls.getVoters', {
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
const fetchVkUsers = async (ids, lang) => {
  const result = new Map();
  const unique = [...new Set(ids)].filter((id) => id > 0);

  for (let index = 0; index < unique.length; index += 1000) {
    const chunk = unique.slice(index, index + 1000);
    const response = await callVk('users.get', {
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

/**
 * Считает рейтинг участников сообщества за указанный период.
 *
 * `lang` — язык имён в `users.get`: без него VK отдаёт транслит.
 */
const computeRating = async (
  period,
  weights,
  custom,
  lang = DEFAULT_RATING_LANGUAGE,
  groupIdOverride = 0,
) => {
  const token = await ensureRatingToken();
  if (!token) {
    const error = new Error(
      'Нет доступа к статистике сообщества. Задайте сервисный ключ ' +
        'приложения в переменной VK_RATING_TOKEN.',
    );
    error.status = 400;
    throw error;
  }
  // id сообщества приходит из параметров запуска приложения ВКонтакте —
  // сообщество, в которое добавлено приложение. Сохранённый id и переменная
  // VK_RATING_GROUP_ID остаются резервным вариантом.
  const groupId = groupIdOverride || (await ensureRatingGroupId());
  if (!groupId) {
    const error = new Error(
      'Не удалось определить id сообщества. Откройте админку внутри приложения ' +
        'ВКонтакте или задайте VK_RATING_GROUP_ID.',
    );
    error.status = 400;
    throw error;
  }

  // Подтягиваем текущие предложенные записи: их авторов нужно запомнить
  // до публикации, потому что у опубликованного поста VK автора не отдаёт.
  await pollRatingSuggestions();

  const { since, until } = getRatingPeriodRange(period, custom);
  const warnings = [];
  const warn = (message) => {
    if (!warnings.includes(message)) {
      warnings.push(message);
    }
  };

  let posts;
  try {
    posts = await fetchVkPosts(groupId, since);
  } catch (error) {
    const hint = vkAccessHint(error);
    const reason = String(error.message ?? '').replace(/[.\s]+$/, '');
    const wrapped = new Error(
      `Не удалось прочитать посты сообщества: ${reason}.${hint}`,
    );
    // Ошибка ключа сообщества — это ошибка настройки, а не сбой VK.
    wrapped.status = error?.code === 27 || error?.code === 5 ? 400 : 502;
    throw wrapped;
  }

  const likesByUser = new Map();
  const commentsByUser = new Map();
  const pollsByUser = new Map();
  const postsByUser = new Map();

  const bump = (map, userId, amount = 1) => {
    if (!userId || userId <= 0) {
      return;
    }
    map.set(userId, (map.get(userId) ?? 0) + amount);
  };

  let periodPosts = 0;
  /**
   * Сколько опросов не удалось прочитать из-за ограничения сервисного ключа.
   * Клиент по этому счётчику понимает, что внутри ВК стоит пересчитать
   * рейтинг пользовательским токеном (он видит участников опросов).
   */
  let pollsSkipped = 0;
  /** После первой ошибки 28 остальные опросы даже не запрашиваем. */
  let pollsUnavailable = false;

  for (const post of posts) {
    const postDate = Number(post.date);
    // Пост опубликован внутри периода: учитываем автора, лайки и опросы.
    const postInPeriod = postDate >= since && postDate <= until;
    if (postInPeriod) {
      periodPosts += 1;
      // Автор поста. Если запись опубликована от имени сообщества (например,
      // из «предложки»), from_id — это само сообщество (отрицательный id),
      // а автор может быть в signer_id. Если подписи нет, ищем автора среди
      // запомненных предложенных записей по тексту.
      const fromId = Number(post.from_id);
      let authorId = fromId > 0 ? fromId : Number(post.signer_id);
      if (!(authorId > 0) && fromId <= 0) {
        authorId = await findSuggestionAuthor(post.text);
      }
      if (authorId > 0) {
        bump(postsByUser, authorId);
      }

      try {
        const likers = await fetchPostLikes(groupId, post.id);
        for (const userId of likers) {
          bump(likesByUser, Number(userId));
        }
      } catch (error) {
        warn(`Не удалось получить лайки поста ${post.id}: ${error.message}`);
      }
    }

    // Комментарии считаем у всех прочитанных постов: важен день написания
    // комментария, а не день публикации поста.
    try {
      const commenters = await fetchPostComments(
        groupId,
        post.id,
        since,
        until,
      );
      for (const userId of commenters) {
        bump(commentsByUser, userId);
      }
    } catch (error) {
      warn(`Не удалось получить комментарии поста ${post.id}: ${error.message}`);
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

      // Анонимные опросы VK не отдаёт никому: `polls.getVoters` возвращает
      // ошибку 250/253. Баллы за них начислить нельзя, поэтому честно
      // предупреждаем, а не молчим.
      if (poll.anonymous) {
        warn(
          `Опрос ${poll.id} анонимный: VK не раскрывает, кто голосовал, ` +
            'поэтому баллы за него не начисляются.',
        );
        continue;
      }

      try {
        const voters = await fetchPollVoters(groupId, poll);
        for (const userId of voters) {
          bump(pollsByUser, userId);
        }
      } catch (error) {
        // `polls.getVoters` не поддерживает сервисный ключ (ошибка 28).
        // Это не сбой, а ограничение VK: остальной рейтинг считается, а
        // клиент внутри ВК пересчитает опросы пользовательским токеном.
        if (isServiceTokenUnavailable(error)) {
          pollsUnavailable = true;
          pollsSkipped += 1;
          continue;
        }
        const hint =
          error?.code === 250 || error?.code === 253
            ? ' (анонимный опрос или голосование недоступно)'
            : error?.code === 27 || error?.code === 15 || error?.code === 5
              ? ' (опросы VK отдаёт только по пользовательскому токену)'
              : '';
        warn(`Не удалось получить опрос ${poll.id}: ${error.message}${hint}`);
      }
    }
  }

  const userIds = new Set([
    ...likesByUser.keys(),
    ...commentsByUser.keys(),
    ...pollsByUser.keys(),
    ...postsByUser.keys(),
  ]);

  let profiles = new Map();
  try {
    profiles = await fetchVkUsers([...userIds], lang);
  } catch (error) {
    warn(`Не удалось получить имена участников: ${error.message}`);
  }

  const participants = [...userIds]
    .map((userId) => {
      const likes = likesByUser.get(userId) ?? 0;
      const comments = commentsByUser.get(userId) ?? 0;
      const polls = pollsByUser.get(userId) ?? 0;
      const posts = postsByUser.get(userId) ?? 0;
      const points =
        likes * weights.like +
        comments * weights.comment +
        polls * weights.poll +
        posts * weights.post;
      const profile = profiles.get(userId);
      return {
        userId,
        name: profile?.name ?? `Пользователь #${userId}`,
        photo: profile?.photo ?? null,
        place: 0,
        likes,
        comments,
        polls,
        posts,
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
      period === 'custom'
        ? `с ${formatMoscowDate(custom?.start)} по ${formatMoscowDate(custom?.end)}`
        : RATING_PERIOD_LABELS[period],
    periodStart: new Date(since * 1000).toISOString(),
    periodEnd: new Date(until * 1000).toISOString(),
    updatedAt: new Date().toISOString(),
    participants,
    warnings,
    totalPosts: periodPosts,
    pollsSkipped,
  };
};

/** Читает состояние рейтинга из общего снимка. */
const readRatingState = async () => {
  const snapshot = await readSnapshot();
  return normalizeRatingState(snapshot.rating);
};

/** Сохраняет состояние рейтинга, не трогая содержимое и ссылки. */
const saveRatingState = async (rating) => {
  const previous = await readSnapshot();
  const snapshot = {
    content: previous.content ?? null,
    links: previous.links ?? null,
    rating,
    updatedAt: new Date().toISOString(),
  };
  const saved = await writeSnapshot(snapshot);
  await backupSnapshot(previous);
  return saved;
};

/**
 * Язык имён участников: из тела запроса, из `Accept-Language` или `ru`.
 * Язык нужен, чтобы `users.get` не вернул транслит вместо русских имён.
 */
const normalizeRatingLanguage = (req, parsed) => {
  const fromBody =
    typeof parsed?.lang === 'string' ? parsed.lang.toLowerCase() : '';
  if (RATING_LANGUAGES.has(fromBody)) {
    return fromBody;
  }

  const header = String(req.headers?.['accept-language'] || '');
  for (const part of header.split(',')) {
    const base = part.trim().split(';')[0].split('-')[0].toLowerCase();
    if (RATING_LANGUAGES.has(base)) {
      return base;
    }
  }

  return DEFAULT_RATING_LANGUAGE;
};

/** API настроек и пересчёта рейтинга. */
const handleRatingApi = async (req, res) => {
  if (req.method === 'GET' || req.method === 'HEAD') {
    const rating = await readRatingState();
    sendJson(res, 200, { rating, ...getStorageInfo() });
    return;
  }

  if (req.method !== 'PUT' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, HEAD, PUT, POST, OPTIONS');
    sendJson(res, 405, { error: 'Метод не поддерживается.' });
    return;
  }

  if (!verifyPassword(getAuthPassword(req))) {
    sendJson(res, 401, { error: 'Неверный пароль администратора.' });
    return;
  }

  let parsed;
  try {
    const raw = await readRequestBody(req, MAX_BODY_BYTES);
    parsed = raw ? JSON.parse(raw) : {};
  } catch (error) {
    if (error?.code === 'TOO_LARGE') {
      sendJson(res, 413, {
        error: `Слишком большой запрос (максимум ${Math.round(MAX_BODY_BYTES / 1024 / 1024)} МБ).`,
      });
      return;
    }
    sendJson(res, 400, { error: 'Тело запроса — не JSON.' });
    return;
  }

  if (!parsed || typeof parsed !== 'object') {
    sendJson(res, 400, { error: 'Ожидается объект настроек рейтинга.' });
    return;
  }

  const weights = normalizeWeights(parsed.weights);

  try {
    if (req.method === 'PUT') {
      // Сохраняем только баллы, последний снимок оставляем как есть.
      const current = await readRatingState();
      const saved = await saveRatingState({
        weights,
        snapshot: current.snapshot,
      });
      sendJson(res, 200, { ...saved, ...getStorageInfo() });
      return;
    }

    // POST — пересчёт за выбранный период.
    if (!Object.prototype.hasOwnProperty.call(RATING_PERIOD_LABELS, parsed.period)) {
      sendJson(res, 400, { error: 'Неизвестный период рейтинга.' });
      return;
    }

    const custom =
      parsed.period === 'custom'
        ? { start: parsed.start, end: parsed.end }
        : null;

    // id сообщества берётся из параметров запуска приложения ВКонтакте:
    // это сообщество, в которое добавлено приложение. Сохраняем его, чтобы
    // последующие обновления из обычного браузера тоже работали.
    const groupId = normalizeGroupId(parsed?.groupId);
    if (groupId) {
      await saveRatingGroupId(groupId);
    }

    const lang = normalizeRatingLanguage(req, parsed);
    const snapshot = await computeRating(
      parsed.period,
      weights,
      custom,
      lang,
      groupId,
    );
    const saved = await saveRatingState({ weights, snapshot });
    sendJson(res, 200, { ...saved, ...getStorageInfo() });
  } catch (error) {
    console.error('[server] рейтинг:', error);
    const status =
      error?.status === 400 ? 400 : error?.status === 502 ? 502 : 500;
    sendJson(res, status, {
      error: error.message || 'Не удалось рассчитать рейтинг.',
    });
  }
};

/**
 * Публикация снимка рейтинга, рассчитанного в браузере администратора.
 *
 * Зачем: ключ сообщества VK не пускает к `wall.get` (ошибка 27), а
 * пользовательский токен есть только в браузере администратора внутри ВК.
 * Клиент считает рейтинг сам и присылает готовый результат — сервер только
 * сохраняет его, не обращаясь к VK.
 */
const handleRatingSnapshotApi = async (req, res) => {
  if (req.method !== 'POST' && req.method !== 'PUT') {
    res.setHeader('Allow', 'POST, PUT, OPTIONS');
    sendJson(res, 405, { error: 'Метод не поддерживается.' });
    return;
  }

  if (!verifyPassword(getAuthPassword(req))) {
    sendJson(res, 401, { error: 'Неверный пароль администратора.' });
    return;
  }

  let parsed;
  try {
    const raw = await readRequestBody(req, MAX_BODY_BYTES);
    parsed = raw ? JSON.parse(raw) : {};
  } catch (error) {
    if (error?.code === 'TOO_LARGE') {
      sendJson(res, 413, { error: 'Слишком большой запрос.' });
      return;
    }
    sendJson(res, 400, { error: 'Тело запроса — не JSON.' });
    return;
  }

  const snapshot = parsed?.snapshot;
  if (
    !snapshot ||
    typeof snapshot !== 'object' ||
    !Array.isArray(snapshot.participants)
  ) {
    sendJson(res, 400, {
      error: 'Ожидается снимок рейтинга с массивом participants.',
    });
    return;
  }
  if (!Object.prototype.hasOwnProperty.call(RATING_PERIOD_LABELS, snapshot.period)) {
    sendJson(res, 400, { error: 'Неизвестный период рейтинга.' });
    return;
  }
  if (snapshot.participants.length > 5000) {
    sendJson(res, 400, { error: 'Слишком много участников в снимке.' });
    return;
  }

  try {
    const weights = normalizeWeights(parsed.weights);
    const saved = await saveRatingState({
      weights,
      snapshot: { ...snapshot, updatedAt: new Date().toISOString() },
    });
    sendJson(res, 200, { ...saved, ...getStorageInfo() });
  } catch (error) {
    console.error('[server] рейтинг (снимок из браузера):', error);
    sendJson(res, 500, { error: 'Не удалось сохранить рейтинг.' });
  }
};

/** API токена для чтения статистики: доступен только администратору. */
const handleRatingTokenApi = async (req, res) => {
  if (!verifyPassword(getAuthPassword(req))) {
    sendJson(res, 401, { error: 'Неверный пароль администратора.' });
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    const token = await ensureRatingToken();
    sendJson(res, 200, {
      configured: Boolean(token),
      source: ratingTokenSource,
    });
    return;
  }

  if (req.method === 'PUT') {
    let parsed;
    try {
      const raw = await readRequestBody(req, MAX_BODY_BYTES);
      parsed = raw ? JSON.parse(raw) : {};
    } catch (error) {
      if (error?.code === 'TOO_LARGE') {
        sendJson(res, 413, { error: 'Слишком большой запрос.' });
        return;
      }
      sendJson(res, 400, { error: 'Тело запроса — не JSON.' });
      return;
    }

    const token =
      parsed && typeof parsed.token === 'string' ? parsed.token.trim() : '';
    if (!token || token.length < 20) {
      sendJson(res, 400, { error: 'Токен пустой или слишком короткий.' });
      return;
    }

    // Вместе с токеном можно сразу сохранить id сообщества (при получении
    // доступа через ВК он известен из параметров запуска).
    const groupId = normalizeGroupId(parsed?.groupId);

    // Проверяем токен ДО сохранения. Ключ сообщества VK не пускает к стене
    // (ошибка 27), и лучше сказать об этом сразу, чем после «Обновить виджет».
    const checkGroupId = groupId || (await ensureRatingGroupId());
    if (checkGroupId) {
      try {
        await callVkWithToken(token, 'wall.get', {
          owner_id: -checkGroupId,
          count: 1,
          filter: 'all',
        });
      } catch (error) {
        // 27 — ключ сообщества, 5 — токен недействителен, 15 — нет доступа
        // к стене. Это окончательные причины, сохранение не поможет.
        if (error?.code === 27 || error?.code === 5 || error?.code === 15) {
          const tokenKind =
            error.code === 27
              ? 'community'
              : error.code === 5
                ? 'invalid'
                : 'no-access';
          const reason = String(error.message ?? '').replace(/[.\s]+$/, '');
          sendJson(res, 400, {
            error: `Токен не подходит для чтения стены: ${reason}.` +
              vkAccessHint(error),
            tokenKind,
          });
          return;
        }
        // Сетевые сбои, лимиты и прочие ошибки не мешают сохранить токен:
        // настоящую проверку администратор увидит в «Проверить доступ».
      }
    }

    try {
      await saveRatingToken(token);
      if (groupId) {
        await saveRatingGroupId(groupId);
      }
      sendJson(res, 200, {
        configured: true,
        source: 'file',
        groupId: groupId || null,
      });
    } catch (error) {
      console.error('[server] не удалось сохранить токен рейтинга:', error);
      sendJson(res, 500, { error: 'Не удалось сохранить токен на сервере.' });
    }
    return;
  }

  if (req.method === 'DELETE') {
    try {
      const token = await clearRatingToken();
      sendJson(res, 200, {
        configured: Boolean(token),
        source: ratingTokenSource,
      });
    } catch (error) {
      console.error('[server] не удалось удалить токен рейтинга:', error);
      sendJson(res, 500, { error: 'Не удалось удалить токен на сервере.' });
    }
    return;
  }

  res.setHeader('Allow', 'GET, HEAD, PUT, DELETE, OPTIONS');
  sendJson(res, 405, { error: 'Метод не поддерживается.' });
};

/** API id сообщества для рейтинга (только для администратора). */
const handleRatingConfigApi = async (req, res) => {
  if (!verifyPassword(getAuthPassword(req))) {
    sendJson(res, 401, { error: 'Неверный пароль администратора.' });
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    const groupId = await ensureRatingGroupId();
    sendJson(res, 200, {
      groupId: groupId || null,
      source: ratingGroupIdSource,
    });
    return;
  }

  if (req.method === 'PUT') {
    let parsed;
    try {
      const raw = await readRequestBody(req, MAX_BODY_BYTES);
      parsed = raw ? JSON.parse(raw) : {};
    } catch (error) {
      if (error?.code === 'TOO_LARGE') {
        sendJson(res, 413, { error: 'Слишком большой запрос.' });
        return;
      }
      sendJson(res, 400, { error: 'Тело запроса — не JSON.' });
      return;
    }

    const groupId = normalizeGroupId(parsed?.groupId);
    if (!groupId) {
      sendJson(res, 400, {
        error: 'Укажите числовой id сообщества, например 243292810.',
      });
      return;
    }

    try {
      await saveRatingGroupId(groupId);
      sendJson(res, 200, { groupId, source: 'file' });
    } catch (error) {
      console.error('[server] не удалось сохранить id сообщества:', error);
      sendJson(res, 500, {
        error: 'Не удалось сохранить id сообщества на сервере.',
      });
    }
    return;
  }

  res.setHeader('Allow', 'GET, HEAD, PUT, OPTIONS');
  sendJson(res, 405, { error: 'Метод не поддерживается.' });
};

/** Диагностика доступа к статистике: что видит сервер и что отвечает VK. */
const handleRatingCheckApi = async (req, res) => {
  if (!verifyPassword(getAuthPassword(req))) {
    sendJson(res, 401, { error: 'Неверный пароль администратора.' });
    return;
  }

  const token = await ensureRatingToken();
  const groupId = await ensureRatingGroupId();

  const result = {
    tokenConfigured: Boolean(token),
    tokenSource: ratingTokenSource,
    // 'user' | 'service' | 'community' | 'invalid' | 'no-access' | 'unknown'
    tokenKind: null,
    groupId: groupId || null,
    groupIdSource: ratingGroupIdSource,
    groupName: null,
    wallCount: null,
    error: null,
    hint: null,
  };

  if (!token) {
    result.error = 'Токен не задан на сервере.';
    sendJson(res, 200, result);
    return;
  }
  if (!groupId) {
    result.error = 'ID сообщества не задан на сервере.';
    sendJson(res, 200, result);
    return;
  }

  try {
    const groups = await callVk('groups.getById', {
      group_ids: groupId,
      fields: 'name',
    });
    const info = Array.isArray(groups)
      ? groups[0]
      : groups?.groups?.[0] ?? groups?.[0];
    result.groupName = info?.name ?? null;
  } catch (error) {
    result.error = `groups.getById: ${error.message}`;
    result.hint = vkAccessHint(error) || null;
    if (error?.code === 5) {
      result.tokenKind = 'invalid';
    }
    sendJson(res, 200, result);
    return;
  }

  try {
    const wall = await callVk('wall.get', {
      owner_id: -groupId,
      count: 1,
      filter: 'all',
    });
    result.wallCount = Number(wall?.count) || 0;
    // Стена читается: проверяем то, что реально нужно рейтингу, — лайки.
    const firstPostId = Array.isArray(wall?.items) ? wall.items[0]?.id : null;
    result.tokenKind = await detectTokenKind(groupId, firstPostId);
  } catch (error) {
    result.error = `wall.get: ${error.message}`;
    result.hint = vkAccessHint(error) || null;
    result.tokenKind =
      error?.code === 27
        ? 'community'
        : error?.code === 5
          ? 'invalid'
          : error?.code === 15
            ? 'no-access'
            : 'unknown';
  }

  sendJson(res, 200, result);
};

const handleApi = async (req, res) => {
  if (req.method === 'GET' || req.method === 'HEAD') {
    const snapshot = await readSnapshot();
    // storage/dataMount/persistent — чтобы админка показала, переживут ли
    // правки пересоздание контейнера.
    sendJson(res, 200, { ...snapshot, ...getStorageInfo() });
    return;
  }

  if (req.method !== 'PUT' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, HEAD, PUT, POST, OPTIONS');
    sendJson(res, 405, { error: 'Метод не поддерживается.' });
    return;
  }

  if (!verifyPassword(getAuthPassword(req))) {
    sendJson(res, 401, { error: 'Неверный пароль администратора.' });
    return;
  }

  let raw;
  try {
    raw = await readRequestBody(req, MAX_BODY_BYTES);
  } catch (error) {
    if (error?.code === 'TOO_LARGE') {
      sendJson(res, 413, {
        error: `Слишком большой запрос (максимум ${Math.round(MAX_BODY_BYTES / 1024 / 1024)} МБ).`,
      });
      return;
    }
    sendJson(res, 400, { error: 'Не удалось прочитать запрос.' });
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    sendJson(res, 400, { error: 'Тело запроса — не JSON.' });
    return;
  }

  if (!parsed || typeof parsed !== 'object') {
    sendJson(res, 400, { error: 'Ожидается объект { content, links }.' });
    return;
  }

  // Защита от случайной публикации пустого снимка (например, из-за сбоя
  // клиента): пустая публикация не должна затирать уже сохранённые данные.
  if (parsed.content == null && parsed.links == null) {
    sendJson(res, 400, {
      error: 'Пустой снимок: нечего сохранять.',
    });
    return;
  }

  try {
    // Предыдущая версия уходит в резервные копии перед перезаписью.
    const previous = await readSnapshot();
    const snapshot = {
      content: parsed.content ?? null,
      links: parsed.links ?? null,
      // Рейтинг обновляется отдельным запросом: публикация содержимого
      // не должна стирать уже рассчитанный снимок.
      rating: previous.rating ?? null,
      updatedAt: new Date().toISOString(),
    };
    const saved = await writeSnapshot(snapshot);
    await backupSnapshot(previous);
    sendJson(res, 200, { ...saved, ...getStorageInfo() });
  } catch (error) {
    console.error('[server] не удалось сохранить содержимое:', error);
    sendJson(res, 500, { error: 'Не удалось сохранить содержимое на сервере.' });
    return;
  }
};

const serveStatic = async (req, res, relativePath) => {
  const safeRelative = relativePath.replace(/^\/+/, '');
  const filePath = resolve(STATIC_DIR, safeRelative);

  // Защита от выхода за пределы STATIC_DIR.
  if (filePath !== STATIC_DIR && !filePath.startsWith(STATIC_DIR + sep)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  let target = filePath;
  try {
    const info = await stat(target);
    if (info.isDirectory()) {
      target = join(target, 'index.html');
    }
  } catch {
    // Нет такого файла: для «страничных» путей отдаём index.html (SPA),
    // для файлов с расширением — честный 404.
    if (extname(safeRelative)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    target = join(STATIC_DIR, 'index.html');
  }

  let fileInfo;
  try {
    fileInfo = await stat(target);
  } catch {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  const ext = extname(target).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const isIndex = target === join(STATIC_DIR, 'index.html');
  const isAsset = safeRelative.startsWith('assets/');

  const headers = {
    'Content-Type': contentType,
    'Cache-Control': isAsset
      ? 'public, max-age=31536000, immutable'
      : isIndex
        ? 'no-cache'
        : 'public, max-age=3600',
    Vary: 'Accept-Encoding',
  };

  if (req.method === 'HEAD') {
    headers['Content-Length'] = fileInfo.size;
    res.writeHead(200, headers);
    res.end();
    return;
  }

  const acceptsGzip =
    COMPRESSIBLE.has(ext) &&
    typeof req.headers['accept-encoding'] === 'string' &&
    req.headers['accept-encoding'].includes('gzip');

  if (acceptsGzip) {
    const buffer = await readFile(target);
    const compressed = gzipSync(buffer);
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = compressed.length;
    res.writeHead(200, headers);
    res.end(compressed);
    return;
  }

  headers['Content-Length'] = fileInfo.size;
  res.writeHead(200, headers);
  createReadStream(target).pipe(res);
};

// ---------------------------------------------------------------------------
// Прокси загрузки картинок виджета
// ---------------------------------------------------------------------------

/** Читает тело запроса как бинарный буфер (для картинок). */
const readRawBody = (req, limit) =>
  new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const error = new Error('Слишком большой запрос');
        error.code = 'TOO_LARGE';
        rejectBody(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', rejectBody);
  });

/** Разрешённые хосты сервера загрузки VK (защита от SSRF). */
const isAllowedVkUploadHost = (host) =>
  /(^|\.)(vk\.com|vk\.ru|userapi\.com)$/i.test(host);

/**
 * Прокси загрузки картинки плитки в VK.
 *
 * Клиент (WebView ВКонтакте) не может POST-ить файл напрямую на сервер
 * загрузки VK: браузер блокирует запрос по CORS («Failed to fetch»).
 * Приложение отправляет файл на свой сервер, а он пересылает его в VK —
 * серверный запрос CORS не подчиняется. `upload_url` подписан и живёт
 * недолго, поэтому проверяем только хост: иначе получился бы SSRF.
 */
const handleWidgetUpload = async (req, res, url) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    sendJson(res, 405, { error: 'Метод не поддерживается.' });
    return;
  }

  const uploadUrl = url.searchParams.get('url') || '';
  let parsedUpload;
  try {
    parsedUpload = new URL(uploadUrl);
  } catch {
    sendJson(res, 400, { error: 'Некорректный url загрузки.' });
    return;
  }
  if (
    parsedUpload.protocol !== 'https:' ||
    !isAllowedVkUploadHost(parsedUpload.hostname)
  ) {
    sendJson(res, 400, { error: 'Недопустимый url загрузки.' });
    return;
  }

  let buffer;
  try {
    buffer = await readRawBody(req, 10 * 1024 * 1024);
  } catch (error) {
    sendJson(res, error?.code === 'TOO_LARGE' ? 413 : 400, {
      error: 'Не удалось прочитать файл.',
    });
    return;
  }
  if (!buffer || buffer.length === 0) {
    sendJson(res, 400, { error: 'Пустой файл.' });
    return;
  }

  try {
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: 'image/png' }), 'icon.png');
    const vkResponse = await fetch(uploadUrl, { method: 'POST', body: form });
    const text = await vkResponse.text();
    if (!vkResponse.ok) {
      sendJson(res, 502, {
        error: `VK отклонил загрузку: ${text.slice(0, 200)}`,
      });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store',
    });
    res.end(text);
  } catch (error) {
    sendJson(res, 502, {
      error: `Не удалось загрузить картинку: ${error.message}`,
    });
  }
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        Allow: 'GET, HEAD, PUT, POST, OPTIONS',
        'Access-Control-Allow-Methods': 'GET, HEAD, PUT, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Password, Authorization',
      });
      res.end();
      return;
    }

    if (pathname === '/healthz' || pathname === `${BASE_PATH}/healthz`) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('ok\n');
      return;
    }

    if (pathname === `${BASE_PATH}/api/admin/verify`) {
      await handleAdminVerify(req, res);
      return;
    }

    if (pathname === `${BASE_PATH}/api/content`) {
      await handleApi(req, res);
      return;
    }

    if (pathname === `${BASE_PATH}/api/widget/upload-icon`) {
      await handleWidgetUpload(req, res, url);
      return;
    }

    if (pathname === `${BASE_PATH}/api/rating/token`) {
      await handleRatingTokenApi(req, res);
      return;
    }

    if (pathname === `${BASE_PATH}/api/rating/config`) {
      await handleRatingConfigApi(req, res);
      return;
    }

    if (pathname === `${BASE_PATH}/api/rating/check`) {
      await handleRatingCheckApi(req, res);
      return;
    }

    if (pathname === `${BASE_PATH}/api/rating/snapshot`) {
      await handleRatingSnapshotApi(req, res);
      return;
    }

    if (pathname === `${BASE_PATH}/api/rating`) {
      await handleRatingApi(req, res);
      return;
    }

    if (pathname === BASE_PATH) {
      res.writeHead(301, { Location: `${BASE_PATH}/` });
      res.end();
      return;
    }

    if (!pathname.startsWith(`${BASE_PATH}/`)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    const relativePath = pathname.slice(BASE_PATH.length + 1) || 'index.html';
    await serveStatic(req, res, relativePath);
  } catch (error) {
    console.error('[server] необработанная ошибка:', error);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Внутренняя ошибка сервера.' });
    } else {
      res.end();
    }
  }
});

/** Корректно закрывает пул соединений при остановке контейнера. */
const shutdown = async () => {
  if (pool) {
    await pool.end().catch(() => {});
  }
  process.exit(0);
};

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

const start = async () => {
  await prepareStorage();
  warnAboutStorage();
  console.log(
    `[server] рейтинг: ${
      VK_RATING_TOKEN ? 'ключ сообщества задан' : 'VK_RATING_TOKEN НЕ задан'
    }, VK_RATING_GROUP_ID=${VK_RATING_GROUP_ID || 'не задан'}`,
  );
  startDbWatchdog();
  server.listen(PORT, () => {
    const info = getStorageInfo();
    const mountLabel =
      info.dataMount === 'named'
        ? `том ${info.dataVolumeName ?? ''}`.trim()
        : info.dataMount;
    console.log(
      `[server] http://0.0.0.0:${PORT}${BASE_PATH}/ — статика: ${STATIC_DIR}, ` +
        `данные: ${pool ? 'PostgreSQL' : DATA_FILE}, ` +
        `каталог данных: ${mountLabel}`,
    );
  });
};

start().catch((error) => {
  console.error('[server] не удалось запустить сервер:', error);
  process.exit(1);
});
