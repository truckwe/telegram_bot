const http = require("http");
const TelegramBot = require("node-telegram-bot-api");
const { Pool } = require("pg");

// =========================
// ENV
// =========================

const token = process.env.BOT_TOKEN;
const groqApiKey = process.env.GROQ_API_KEY;
const databaseUrl = process.env.NEON_DATABASE_URL;
const cloudflareAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const cloudflareApiToken = process.env.CLOUDFLARE_API_TOKEN;

if (!token) {
    console.error("❌ BOT_TOKEN не найден");
    process.exit(1);
}

if (!groqApiKey) {
    console.error("❌ GROQ_API_KEY не найден");
    process.exit(1);
}

if (!databaseUrl) {
    console.error("❌ NEON_DATABASE_URL не найден");
    process.exit(1);
}

// =========================
// DATABASE
// =========================

const pool = new Pool({
    connectionString: databaseUrl,
    ssl: {
        rejectUnauthorized: false
    }
});

async function initDatabase() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
            telegram_id TEXT PRIMARY KEY,
            username TEXT,
            first_name TEXT,
            credits INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS image_generations (
            id BIGSERIAL PRIMARY KEY,
            telegram_id TEXT NOT NULL,
            username TEXT,
            prompt TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'success',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);

    console.log("✅ Neon database connected");
    console.log("✅ Image generation log ready");
    console.log("✅ Users table ready");
}

// =========================
// USERS
// =========================

async function ensureUser(user) {
    const telegramId = String(user.id);

    await pool.query(
        `
        INSERT INTO users (
            telegram_id,
            username,
            first_name
        )
        VALUES ($1, $2, $3)
        ON CONFLICT (telegram_id)
        DO UPDATE SET
            username = EXCLUDED.username,
            first_name = EXCLUDED.first_name,
            updated_at = NOW()
        `,
        [
            telegramId,
            user.username || null,
            user.first_name || null
        ]
    );
}

async function getUser(telegramId) {
    const result = await pool.query(
        `
        SELECT *
        FROM users
        WHERE telegram_id = $1
        `,
        [String(telegramId)]
    );

    return result.rows[0] || null;
}

async function getCredits(telegramId) {
    const user = await getUser(telegramId);

    if (!user) {
        return 0;
    }

    return user.credits;
}

async function addCredits(telegramId, amount) {
    await pool.query(
        `
        UPDATE users
        SET
            credits = credits + $1,
            updated_at = NOW()
        WHERE telegram_id = $2
        `,
        [
            amount,
            String(telegramId)
        ]
    );
}

async function spendCredits(telegramId, amount) {
    const result = await pool.query(
        `
        UPDATE users
        SET
            credits = credits - $1,
            updated_at = NOW()
        WHERE telegram_id = $2
          AND credits >= $1
        RETURNING credits
        `,
        [
            amount,
            String(telegramId)
        ]
    );

    if (result.rows.length === 0) {
        return false;
    }

    return true;
}

// =========================
// TELEGRAM BOT
// =========================

const bot = new TelegramBot(token, {
    polling: true
});

// =========================
// SETTINGS
// =========================

const GROQ_MODEL = "qwen/qwen3.8-27b";

const MAX_OUTPUT_TOKENS = 1000;
const TEMPERATURE = 0.7;
const REQUEST_TIMEOUT_MS = 20000;
const MAX_HISTORY_MESSAGES = 6;
const TELEGRAM_MESSAGE_LIMIT = 4000;

// Стоимость одной генерации фото
const PHOTO_GENERATION_COST = 10;
const CLOUDFLARE_IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const IMAGE_REQUEST_TIMEOUT_MS = 120000;

// =========================
// SESSIONS
// =========================

const sessions = new Map();
const imageModeChats = new Set();

function getSession(chatId) {
    const id = String(chatId);

    if (!sessions.has(id)) {
        sessions.set(id, {
            history: [],
            messageCount: 0
        });
    }

    return sessions.get(id);
}

function resetSession(chatId) {
    sessions.set(String(chatId), {
        history: [],
        messageCount: 0
    });
}

// =========================
// KEYBOARD
// =========================

function getMainKeyboard() {
    return {
        reply_markup: {
            keyboard: [
                [
                    {
                        text: "💬 Чат"
                    },
                    {
                        text: "🎨 Генератор фото"
                    }
                ],
                [
                    {
                        text: "👤 Профиль"
                    },
                    {
                        text: "ℹ️ Помощь"
                    }
                ]
            ],
            resize_keyboard: true
        }
    };
}

// =========================
// GROQ
// =========================

async function groqRequest(messages) {
    const controller = new AbortController();

    const timeout = setTimeout(() => {
        controller.abort();
    }, REQUEST_TIMEOUT_MS);

    try {
        const response = await fetch(
            "https://api.groq.com/openai/v1/chat/completions",
            {
                method: "POST",

                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${groqApiKey}`
                },

                body: JSON.stringify({
                    model: GROQ_MODEL,
                    messages,
                    temperature: TEMPERATURE,
                    max_tokens: MAX_OUTPUT_TOKENS
                }),

                signal: controller.signal
            }
        );

        const data = await response.json();

        if (!response.ok) {
            console.error("Groq error:", data);

            throw new Error(
                data?.error?.message ||
                "Ошибка Groq API"
            );
        }

        return data?.choices?.[0]?.message?.content || "";
    } finally {
        clearTimeout(timeout);
    }
}

// =========================
// TEXT AI
// =========================

async function askGroq(history) {
    const messages = [
        {
            role: "system",
            content:
                "Ты дружелюбный AI-помощник deevik. " +
                "Отвечай понятно, полезно и по существу. " +
                "Отвечай на языке пользователя. " +
                "Не делай ответы unnecessarily длинными."
        },
        ...history
    ];

    return await groqRequest(messages);
}

// =========================
// IMAGE AI
// =========================

async function askGroqWithImage(
    history,
    imageUrl,
    userText
) {
    const messages = [
        {
            role: "system",
            content:
                "Ты дружелюбный AI-помощник deevik. " +
                "Ты умеешь анализировать изображения. " +
                "Отвечай понятно, точно и на языке пользователя."
        },
        ...history,

        {
            role: "user",
            content: [
                {
                    type: "text",
                    text: userText
                },
                {
                    type: "image_url",
                    image_url: {
                        url: imageUrl
                    }
                }
            ]
        }
    ];

    return await groqRequest(messages);
}

// =========================
// CLOUDFLARE IMAGE GENERATION
// =========================

async function generateCloudflareImage(prompt) {
    if (!cloudflareAccountId || !cloudflareApiToken) {
        throw new Error("Cloudflare не настроен: проверь CLOUDFLARE_ACCOUNT_ID и CLOUDFLARE_API_TOKEN в Render.");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), IMAGE_REQUEST_TIMEOUT_MS);

    try {
        const endpoint =
            `https://api.cloudflare.com/client/v4/accounts/${cloudflareAccountId}/ai/run/${CLOUDFLARE_IMAGE_MODEL}`;

        const response = await fetch(endpoint, {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${cloudflareApiToken}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                prompt: prompt.slice(0, 2000),
                steps: 4
            }),
            signal: controller.signal
        });

        const data = await response.json().catch(() => ({}));

        if (!response.ok || data.success === false) {
            const details = (data.errors || [])
                .map(item => item.message)
                .filter(Boolean)
                .join("; ");
            console.error("Cloudflare Workers AI error:", {
                status: response.status,
                errors: data.errors || data
            });
            throw new Error(
                details ||
                data?.result?.error ||
                `Cloudflare API вернул HTTP ${response.status}`
            );
        }

        const base64Image = data?.result?.image;
        if (!base64Image || typeof base64Image !== "string") {
            throw new Error("Cloudflare не вернул изображение.");
        }

        return Buffer.from(base64Image, "base64");
    } finally {
        clearTimeout(timeout);
    }
}

// =========================
// ERROR TEXT
// =========================

function getFriendlyErrorText(error) {
    if (!error) {
        return "❌ Произошла неизвестная ошибка.";
    }

    if (error.name === "AbortError") {
        return "⏱️ AI отвечает слишком долго. Попробуй ещё раз.";
    }

    const message = String(error.message || "");

    if (
        message.toLowerCase().includes("rate limit")
    ) {
        return "⏳ Слишком много запросов. Попробуй немного позже.";
    }

    if (
        message.toLowerCase().includes("api key")
    ) {
        return "❌ Ошибка API-ключа Groq.";
    }

    return "❌ Не удалось получить ответ от AI. Попробуй ещё раз.";
}

// =========================
// SEND LONG MESSAGE
// =========================

async function sendLongMessage(chatId, text) {
    if (!text) {
        text = "Пустой ответ от AI.";
    }

    while (text.length > 0) {
        const part = text.slice(
            0,
            TELEGRAM_MESSAGE_LIMIT
        );

        text = text.slice(
            TELEGRAM_MESSAGE_LIMIT
        );

        await bot.sendMessage(
            chatId,
            part
        );
    }
}

// =========================
// TEXT MESSAGE
// =========================

async function handleAiMessage(
    chatId,
    text,
    session
) {
    session.history.push({
        role: "user",
        content: text
    });

    session.messageCount++;

    if (
        session.history.length >
        MAX_HISTORY_MESSAGES
    ) {
        session.history =
            session.history.slice(
                -MAX_HISTORY_MESSAGES
            );
    }

    try {
        await bot.sendChatAction(
            chatId,
            "typing"
        );

        const answer =
            await askGroq(
                session.history
            );

        session.history.push({
            role: "assistant",
            content: answer
        });

        if (
            session.history.length >
            MAX_HISTORY_MESSAGES
        ) {
            session.history =
                session.history.slice(
                    -MAX_HISTORY_MESSAGES
                );
        }

        await sendLongMessage(
            chatId,
            answer
        );

    } catch (error) {
        console.error(error);

        await bot.sendMessage(
            chatId,
            getFriendlyErrorText(error)
        );
    }
}

// =========================
// PHOTO MESSAGE
// =========================

async function handlePhotoMessage(
    chatId,
    msg,
    session
) {
    try {
        await bot.sendChatAction(
            chatId,
            "typing"
        );

        const photo =
            msg.photo[
                msg.photo.length - 1
            ];

        const file =
            await bot.getFile(
                photo.file_id
            );

        const imageUrl =
            `https://api.telegram.org/file/bot${token}/${file.file_path}`;

        const userText =
            msg.caption?.trim() ||
            "Что изображено на этом фото? Опиши его понятно.";

        const answer =
            await askGroqWithImage(
                session.history,
                imageUrl,
                userText
            );

        session.history.push({
            role: "user",
            content: userText
        });

        session.history.push({
            role: "assistant",
            content: answer
        });

        if (
            session.history.length >
            MAX_HISTORY_MESSAGES
        ) {
            session.history =
                session.history.slice(
                    -MAX_HISTORY_MESSAGES
                );
        }

        await sendLongMessage(
            chatId,
            answer
        );

    } catch (error) {
        console.error(
            "Photo error:",
            error
        );

        await bot.sendMessage(
            chatId,
            getFriendlyErrorText(error)
        );
    }
}

// =========================
// START
// =========================

bot.onText(
    /^\/start$/,
    async (msg) => {
        const chatId = msg.chat.id;

        try {
            await ensureUser(msg.from);

            await bot.sendMessage(
                chatId,
                "👋 Привет! Я — deevik AI.\n\n" +
                "💬 Могу общаться с тобой\n" +
                "📷 Могу анализировать фотографии\n" +
                "🎨 Генератор фото уже доступен через Cloudflare Workers AI\n" +
                "💰 Для генерации будут использоваться кредиты\n\n" +
                "Выбери действие ниже 👇",
                getMainKeyboard()
            );

        } catch (error) {
            console.error(
                "/start error:",
                error
            );

            await bot.sendMessage(
                chatId,
                "❌ Не удалось подключиться к базе данных."
            );
        }
    }
);

// =========================
// =========================
// OWNER SECRET GIFT COMMAND
// =========================

const OWNER_TELEGRAM_ID = "8281143072";

bot.onText(
    /^\/gift(?:@\w+)?\s+(\d+)$/i,
    async (msg, match) => {
        try {
            if (String(msg.from.id) !== OWNER_TELEGRAM_ID) {
                await bot.sendMessage(msg.chat.id, "⛔ Эта команда доступна только владельцу.");
                return;
            }

            const amount = Number(match[1]);
            if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000000) {
                await bot.sendMessage(msg.chat.id, "❌ Укажи целое число от 1 до 1 000 000 000. Например: /gift 50");
                return;
            }

            await ensureUser(msg.from);
            await addCredits(msg.from.id, amount);
            const balance = await getCredits(msg.from.id);

            await bot.sendMessage(
                msg.chat.id,
                `🎁 Начислено ${amount} кредитов!\n💰 Текущий баланс: ${balance}`,
                getMainKeyboard()
            );
        } catch (error) {
            console.error("Owner gift command error:", error);
            await bot.sendMessage(msg.chat.id, "❌ Не удалось начислить кредиты.");
        }
    }
);

// =========================
// IMAGE GENERATION LOG
// =========================
async function logImageGeneration(user, prompt, status) {
    await pool.query(
        "INSERT INTO image_generations (telegram_id, username, prompt, status) VALUES ($1, $2, $3, $4)",
        [String(user.id), user.username || null, String(prompt).slice(0, 2000), status]
    );
}

// =========================
// OWNER ADMIN COMMANDS
// =========================

function isOwner(msg) {
    return String(msg.from?.id) === OWNER_TELEGRAM_ID;
}

async function sendOwnerOnlyMessage(msg) {
    if (!isOwner(msg)) {
        await bot.sendMessage(msg.chat.id, "⛔ Эта команда доступна только владельцу.");
        return false;
    }
    return true;
}

bot.onText(/^\/admin(?:@\w+)?$/i, async (msg) => {
    if (!(await sendOwnerOnlyMessage(msg))) return;
    await bot.sendMessage(
        msg.chat.id,
        "🔐 Панель администратора\n\n" +
        "/gift 50 — начислить себе кредиты\n" +
        "/balance — посмотреть свой баланс\n" +
        "/userinfo ID — информация о пользователе\n" +
        "/add ID 100 — начислить пользователю кредиты\n" +
        "/take ID 50 — снять кредиты у пользователя\\n" +
        "/status — статус бота и AI\\n" +
        "/apis — какие API настроены\\n" +
        "/history @username — последние генерации фото\\n" +
        "/announce текст — написать всем\\n" +
        "/error текст — сообщить всем об ошибке"
    );
});

bot.onText(/^\/balance(?:@\w+)?$/i, async (msg) => {
    if (!(await sendOwnerOnlyMessage(msg))) return;
    try {
        await ensureUser(msg.from);
        const balance = await getCredits(msg.from.id);
        await bot.sendMessage(msg.chat.id, `💰 Твой баланс: ${balance} кредитов.`);
    } catch (error) {
        console.error("/balance error:", error);
        await bot.sendMessage(msg.chat.id, "❌ Не удалось получить баланс.");
    }
});

bot.onText(/^\/userinfo(?:@\w+)?\s+(@?[a-zA-Z0-9_]{5,32}|\d{5,20})$/i, async (msg, match) => {
    if (!(await sendOwnerOnlyMessage(msg))) return;
    try {
        const target = match[1].replace(/^@/, "");
        const isId = /^\d+$/.test(target);
        const result = await pool.query(
            isId
                ? "SELECT telegram_id, username, first_name, credits, created_at FROM users WHERE telegram_id = $1"
                : "SELECT telegram_id, username, first_name, credits, created_at FROM users WHERE LOWER(username) = LOWER($1)",
            [target]
        );
        if (result.rows.length === 0) {
            await bot.sendMessage(msg.chat.id, "Пользователь не найден в базе deevik.");
            return;
        }
        const user = result.rows[0];
        await bot.sendMessage(
            msg.chat.id,
            "👤 Информация о пользователе\n\n" +
            `🆔 ID: ${user.telegram_id}\n` +
            `📛 Имя: ${user.first_name || "не указано"}\n` +
            `🔗 Username: ${user.username ? "@" + user.username : "не указан"}\n` +
            `💰 Кредиты: ${user.credits}\n` +
            `📅 Регистрация: ${new Date(user.created_at).toLocaleString("ru-RU")}`
        );
    } catch (error) {
        console.error("/userinfo error:", error);
        await bot.sendMessage(msg.chat.id, "❌ Не удалось загрузить пользователя.");
    }
});

bot.onText(/^\/add(?:@\w+)?\s+(@?[a-zA-Z0-9_]{5,32}|\d{5,20})\s+(\d+)$/i, async (msg, match) => {
    if (!(await sendOwnerOnlyMessage(msg))) return;
    try {
        const amount = Number(match[2]);
        if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000000) {
            await bot.sendMessage(msg.chat.id, "Укажи сумму от 1 до 1 000 000 000. Пример: /add 123456789 100");
            return;
        }
        const identifier = match[1].replace(/^@/, "");
        const isId = /^\d+$/.test(identifier);
        let targetId;
        if (isId) {
            targetId = identifier;
            await pool.query(
                "INSERT INTO users (telegram_id, credits) VALUES ($1, 0) ON CONFLICT (telegram_id) DO NOTHING",
                [targetId]
            );
        } else {
            const found = await pool.query(
                "SELECT telegram_id FROM users WHERE LOWER(username) = LOWER($1)",
                [identifier]
            );
            if (found.rows.length === 0) {
                await bot.sendMessage(msg.chat.id, "❌ Пользователь с таким username не найден. Он должен хотя бы раз запустить бота.");
                return;
            }
            targetId = found.rows[0].telegram_id;
        }
        await addCredits(targetId, amount);
        const balance = await getCredits(targetId);
        await bot.sendMessage(msg.chat.id, `✅ Пользователю ${isId ? targetId : "@" + identifier} начислено ${amount} кредитов. Баланс: ${balance}.`);
    } catch (error) {
        console.error("/add error:", error);
        await bot.sendMessage(msg.chat.id, "❌ Не удалось начислить кредиты.");
    }
});

bot.onText(/^\/take(?:@\w+)?\s+(@?[a-zA-Z0-9_]{5,32}|\d{5,20})\s+(\d+)$/i, async (msg, match) => {
    if (!(await sendOwnerOnlyMessage(msg))) return;
    try {
        const amount = Number(match[2]);
        if (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000000) {
            await bot.sendMessage(msg.chat.id, "Укажи сумму от 1 до 1 000 000 000. Пример: /take 123456789 50");
            return;
        }
        const identifier = match[1].replace(/^@/, "");
        const isId = /^\d+$/.test(identifier);
        const found = await pool.query(
            isId
                ? "SELECT telegram_id FROM users WHERE telegram_id = $1"
                : "SELECT telegram_id FROM users WHERE LOWER(username) = LOWER($1)",
            [identifier]
        );
        if (found.rows.length === 0) {
            await bot.sendMessage(msg.chat.id, "❌ Пользователь не найден в базе deevik.");
            return;
        }
        const targetId = found.rows[0].telegram_id;
        const result = await pool.query(
            "UPDATE users SET credits = credits - $1, updated_at = NOW() WHERE telegram_id = $2 AND credits >= $1 RETURNING credits",
            [amount, targetId]
        );
        if (result.rows.length === 0) {
            await bot.sendMessage(msg.chat.id, "❌ Недостаточно кредитов. Баланс не изменён.");
            return;
        }
        await bot.sendMessage(msg.chat.id, `✅ С пользователя ${isId ? targetId : "@" + identifier} снято ${amount} кредитов. Остаток: ${result.rows[0].credits}.`);
    } catch (error) {
        console.error("/take error:", error);
        await bot.sendMessage(msg.chat.id, "❌ Не удалось снять кредиты.");
    }
});

// =========================
// OWNER STATUS, API, HISTORY AND BROADCAST
// =========================
bot.onText(/^\\/status(?:@\\w+)?$/i, async (msg) => {
    if (!(await sendOwnerOnlyMessage(msg))) return;
    try {
        await pool.query("SELECT 1");
        const me = await bot.getMe();
        await bot.sendMessage(msg.chat.id,
            "📊 Статус deevik\\n\\n" +
            "🤖 Telegram-бот: работает\\n" +
            "🗄️ Neon DB: подключена\\n" +
            `💬 Groq AI: ключ ${groqApiKey ? "настроен" : "не найден"}\\n` +
            `🎨 Cloudflare Images: ${cloudflareAccountId && cloudflareApiToken ? "ключи настроены" : "не настроен"}\\n` +
            `🆔 Бот: @${me.username}\\n\\n` +
            "Это проверка подключения и настроек, а не гарантия доступности внешних API в каждый момент."
        );
    } catch (error) {
        console.error("/status error:", error);
        await bot.sendMessage(msg.chat.id, "❌ Не удалось проверить статус базы или Telegram.");
    }
});

bot.onText(/^\\/apis(?:@\\w+)?$/i, async (msg) => {
    if (!(await sendOwnerOnlyMessage(msg))) return;
    await bot.sendMessage(msg.chat.id,
        "🔌 Настройки API\\n\\n" +
        `💬 Groq API: ${groqApiKey ? "✅ ключ добавлен" : "❌ ключ отсутствует"}\\n` +
        `🎨 Cloudflare Account ID: ${cloudflareAccountId ? "✅ добавлен" : "❌ отсутствует"}\\n` +
        `🎨 Cloudflare API Token: ${cloudflareApiToken ? "✅ добавлен" : "❌ отсутствует"}\\n` +
        `🗄️ Neon Database: ${databaseUrl ? "✅ адрес добавлен" : "❌ отсутствует"}\\n\\n` +
        "🔒 Секретные ключи не показываются в чате."
    );
});

bot.onText(/^\\/history(?:@\\w+)?(?:\\s+(@?[a-zA-Z0-9_]{5,32}|\\d{5,20}))?$/i, async (msg, match) => {
    if (!(await sendOwnerOnlyMessage(msg))) return;
    try {
        const identifier = match[1] ? match[1].replace(/^@/, "") : null;
        const isId = identifier && /^\\d+$/.test(identifier);
        const result = await pool.query(
            !identifier
                ? "SELECT telegram_id, username, prompt, status, created_at FROM image_generations ORDER BY created_at DESC LIMIT 10"
                : isId
                    ? "SELECT telegram_id, username, prompt, status, created_at FROM image_generations WHERE telegram_id = $1 ORDER BY created_at DESC LIMIT 10"
                    : "SELECT telegram_id, username, prompt, status, created_at FROM image_generations WHERE LOWER(username) = LOWER($1) ORDER BY created_at DESC LIMIT 10",
            identifier ? [identifier] : []
        );
        if (!result.rows.length) {
            await bot.sendMessage(msg.chat.id, "Пока нет записей. История начнёт собираться после обновления бота.");
            return;
        }
        const lines = result.rows.map((item, index) =>
            `${index + 1}. ${item.username ? "@" + item.username : item.telegram_id}\\n📝 ${item.prompt.slice(0, 300)}\\n📌 ${item.status === "success" ? "успешно" : "ошибка"} · ${new Date(item.created_at).toLocaleString("ru-RU")}`
        );
        await sendLongMessage(msg.chat.id, (identifier ? "🖼 Генерации пользователя:" : "🖼 Последние генерации:") + "\\n\\n" + lines.join("\\n\\n"));
    } catch (error) {
        console.error("/history error:", error);
        await bot.sendMessage(msg.chat.id, "❌ Не удалось получить историю генераций.");
    }
});

async function broadcastToAllUsers(message, prefix) {
    const result = await pool.query("SELECT telegram_id FROM users ORDER BY created_at ASC");
    let sent = 0, failed = 0;
    for (const row of result.rows) {
        try {
            await bot.sendMessage(row.telegram_id, prefix + message);
            sent++;
        } catch (error) {
            failed++;
            console.error("Broadcast failed:", row.telegram_id, error.message);
        }
        await new Promise(resolve => setTimeout(resolve, 40));
    }
    return { total: result.rows.length, sent, failed };
}

bot.onText(/^\\/(announce|error)(?:@\\w+)?\\s+([\\s\\S]+)$/i, async (msg, match) => {
    if (!(await sendOwnerOnlyMessage(msg))) return;
    const message = match[2].trim();
    if (!message || message.length > 3500) {
        await bot.sendMessage(msg.chat.id, "Напиши текст до 3500 символов после команды.");
        return;
    }
    try {
        const isError = match[1].toLowerCase() === "error";
        await bot.sendMessage(msg.chat.id, "⏳ Начинаю рассылку всем пользователям бота...");
        const stats = await broadcastToAllUsers(
            message,
            isError ? "⚠️ Сообщение об ошибке от deevik\\n\\n" : "📢 Объявление от deevik\\n\\n"
        );
        await bot.sendMessage(msg.chat.id,
            `✅ Рассылка завершена.\\n👥 В базе: ${stats.total}\\n📨 Доставлено: ${stats.sent}\\n⚠️ Не доставлено: ${stats.failed}`
        );
    } catch (error) {
        console.error("Broadcast error:", error);
        await bot.sendMessage(msg.chat.id, "❌ Не удалось выполнить рассылку.");
    }
});

// =========================
// HELP
// =========================

bot.onText(
    /^\/help$/,
    async (msg) => {
        await bot.sendMessage(
            msg.chat.id,

            "ℹ️ Помощь\n\n" +
            "💬 Чат — общение с AI\n" +
            "📷 Отправь фотографию — AI её проанализирует\n" +
            "🎨 Генератор фото — платная генерация изображений\n" +
            "👤 Профиль — твой баланс кредитов\n" +
            "🤖 Новый чат — очистить историю разговора",

            getMainKeyboard()
        );
    }
);

// =========================
// PROFILE COMMAND
// =========================

bot.onText(
    /^\/profile$/,
    async (msg) => {
        try {
            await ensureUser(msg.from);

            const credits =
                await getCredits(
                    msg.from.id
                );

            await bot.sendMessage(
                msg.chat.id,

                "👤 Профиль\n\n" +
                `🆔 ID: ${msg.from.id}\n` +
                `💰 Кредиты: ${credits}\n\n` +
                `🎨 Генерация фото: ${PHOTO_GENERATION_COST} кредитов за изображение`,

                getMainKeyboard()
            );

        } catch (error) {
            console.error(
                "Profile error:",
                error
            );

            await bot.sendMessage(
                msg.chat.id,
                "❌ Не удалось загрузить профиль."
            );
        }
    }
);

// =========================
// NEW CHAT
// =========================

bot.onText(
    /^\/new$/,
    async (msg) => {
        resetSession(msg.chat.id);

        await bot.sendMessage(
            msg.chat.id,
            "🆕 Новый чат создан!",
            getMainKeyboard()
        );
    }
);

// =========================
// MAIN MESSAGE HANDLER
// =========================

bot.on(
    "message",
    async (msg) => {
        if (!msg.chat) {
            return;
        }

        const chatId = msg.chat.id;

        try {
            await ensureUser(msg.from);

            // Фото
            if (
                msg.photo &&
                msg.photo.length > 0
            ) {
                const session =
                    getSession(chatId);

                await handlePhotoMessage(
                    chatId,
                    msg,
                    session
                );

                return;
            }

            // Только текст
            if (!msg.text) {
                return;
            }

            const text =
                msg.text.trim();

            // Команды обрабатываются отдельными bot.onText-обработчиками
            if (text.startsWith("/")) {
                return;
            }

            // Кнопка Чат
            if (text === "💬 Чат") {
                imageModeChats.delete(String(chatId));
                await bot.sendMessage(
                    chatId,
                    "💬 Режим чата включён.\n\nНапиши сообщение, и я отвечу 🤖",
                    getMainKeyboard()
                );

                return;
            }

            // Кнопка генератора
            if (
                text === "🎨 Генератор фото"
            ) {
                imageModeChats.add(String(chatId));
                const credits =
                    await getCredits(
                        msg.from.id
                    );

                await bot.sendMessage(
                    chatId,

                    "🎨 Генератор фото\n\n" +
                    `💰 Твой баланс: ${credits} кредитов\n` +
                    `🖼️ Одна генерация: ${PHOTO_GENERATION_COST} кредитов\n\n` +
                    "Отправь текстовое описание изображения. Например: кот-космонавт на Луне, кинематографичный стиль.\n\n" +
                    "Для выхода нажми «💬 Чат».",

                    getMainKeyboard()
                );

                return;
            }

            // Профиль
            if (text === "👤 Профиль") {
                imageModeChats.delete(String(chatId));
                const credits =
                    await getCredits(
                        msg.from.id
                    );

                await bot.sendMessage(
                    chatId,

                    "👤 Профиль\n\n" +
                    `🆔 ID: ${msg.from.id}\n` +
                    `💰 Кредиты: ${credits}\n\n` +
                    `🎨 Генерация фото: ${PHOTO_GENERATION_COST} кредитов`,

                    getMainKeyboard()
                );

                return;
            }

            // Помощь
            if (text === "ℹ️ Помощь") {
                imageModeChats.delete(String(chatId));
                await bot.sendMessage(
                    chatId,

                    "ℹ️ Помощь\n\n" +
                    "💬 Чат — общение с AI\n" +
                    "📷 Фото — анализ изображения\n" +
                    "🎨 Генератор фото — создание изображений через Cloudflare\n" +
                    "👤 Профиль — баланс кредитов\n\n" +
                    "🤖 /new — новый чат",

                    getMainKeyboard()
                );

                return;
            }

            // Новый чат
            if (
                text === "🤖 Новый чат"
            ) {
                imageModeChats.delete(String(chatId));
                resetSession(chatId);

                await bot.sendMessage(
                    chatId,
                    "🆕 История очищена. Начинаем новый чат!",
                    getMainKeyboard()
                );

                return;
            }

            // Запрос на генерацию изображения
            if (imageModeChats.has(String(chatId))) {
                const credits = await getCredits(msg.from.id);

                if (credits < PHOTO_GENERATION_COST) {
                    await bot.sendMessage(
                        chatId,
                        `Недостаточно кредитов. Нужно ${PHOTO_GENERATION_COST}, у тебя ${credits}. Кредиты не списаны.`,
                        getMainKeyboard()
                    );
                    return;
                }

                await bot.sendChatAction(chatId, "upload_photo");

                let imageBuffer;
                try {
                    imageBuffer = await generateCloudflareImage(text);
                } catch (imageError) {
                    console.error("Image generation failed:", imageError);
                    try { await logImageGeneration(msg.from, text, "failed"); }
                    catch (logError) { console.error("Image log failed:", logError); }
                    const errorText = String(imageError.message || "").toLowerCase();
                    if (
                        errorText.includes("quota") ||
                        errorText.includes("limit") ||
                        errorText.includes("billing") ||
                        errorText.includes("exceeded")
                    ) {
                        await bot.sendMessage(
                            chatId,
                            "⚠️ Бесплатная квота Cloudflare сейчас исчерпана или ограничена. Резервный генератор пока не подключён. Кредиты не списаны.",
                            getMainKeyboard()
                        );
                    } else {
                        await bot.sendMessage(
                            chatId,
                            "❌ Не удалось создать изображение. Попробуй позже. Кредиты не списаны.",
                            getMainKeyboard()
                        );
                    }
                    return;
                }

                const charged = await spendCredits(
                    msg.from.id,
                    PHOTO_GENERATION_COST
                );

                if (!charged) {
                    await bot.sendMessage(
                        chatId,
                        "❌ Не удалось списать кредиты: проверь баланс и повтори запрос. Кредиты не списаны.",
                        getMainKeyboard()
                    );
                    return;
                }

                try {
                    await bot.sendPhoto(
                        chatId,
                        imageBuffer,
                        {
                            caption: `✨ Готово! Списано ${PHOTO_GENERATION_COST} кредитов.`
                        },
                        {
                            filename: "deevik-generated.jpg",
                            contentType: "image/jpeg"
                        }
                    );
                    await logImageGeneration(msg.from, text, "success");
                } catch (sendError) {
                    await addCredits(msg.from.id, PHOTO_GENERATION_COST);
                    console.error("Telegram image delivery failed; credits refunded:", sendError);
                    await bot.sendMessage(
                        chatId,
                        "❌ Изображение создалось, но Telegram не смог его отправить. Кредиты возвращены.",
                        getMainKeyboard()
                    );
                }

                return;
            }

            // Обычный AI-запрос
            const session =
                getSession(chatId);

            await handleAiMessage(
                chatId,
                text,
                session
            );

        } catch (error) {
            console.error(
                "Message handler error:",
                error
            );

            try {
                await bot.sendMessage(
                    chatId,
                    "❌ Произошла ошибка. Попробуй ещё раз."
                );
            } catch {}
        }
    }
);

// =========================
// TELEGRAM ERRORS
// =========================

bot.on(
    "polling_error",
    (error) => {
        console.error(
            "Polling error:",
            error.message
        );
    }
);

bot.on(
    "error",
    (error) => {
        console.error(
            "Bot error:",
            error.message
        );
    }
);

// =========================
// RENDER HTTP SERVER
// =========================

const PORT =
    process.env.PORT || 3000;

const server =
    http.createServer(
        (req, res) => {
            res.writeHead(
                200,
                {
                    "Content-Type":
                        "text/plain; charset=utf-8"
                }
            );

            res.end(
                "deevik bot is running 🚀"
            );
        }
    );

// =========================
// START
// =========================

async function start() {
    try {
        await initDatabase();

        server.listen(
            PORT,
            "0.0.0.0",
            () => {
                console.log(
                    `🌐 HTTP server running on port ${PORT}`
                );
            }
        );

        const me =
            await bot.getMe();

        console.log(
            `🤖 Bot started: @${me.username}`
        );

    } catch (error) {
        console.error(
            "❌ Startup error:",
            error
        );

        process.exit(1);
    }
}

start();