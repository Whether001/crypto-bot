// Бот для управления компьютером из Telegram (Cloudflare Workers, бесплатно).
// Бот отвечает только владельцу. Программа на компьютере сама опрашивает /pc/poll
// и выполняет команды из белого списка: запуск Rust, вход на сервер, блокировка, перезагрузка, выключение.

const TG_BASE = "https://api.telegram.org";
const ONLINE_MS = 75000; // столько после последнего опроса компьютер считается «на связи»
const SEEN_SAVE_MS = 30000; // как часто записываем «был на связи» в хранилище (чтобы не тратить лимит записей)
const DEFAULT_MAX_USERS = 10; // сколько людей максимум (можно поменять в переменной PC_MAX_USERS)
const OWNER_WAIT = 8; // как часто опрашивает бота компьютер владельца, секунды
const FRIEND_WAIT = 20; // и компьютеры остальных (чтобы не упереться в бесплатный лимит запросов)
const TTL_MS = 120000; // команда, которую не забрали за 2 минуты, отменяется
const MAX_QUEUE = 3;
const ADDR_RE = /^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/;

const LABEL = {
  rust: "Rust запущен",
  join: "Подключаюсь к серверу",
  joinrun: "Подключаюсь к серверу (запуск с адресом)",
  cs2: "CS2 запущена",
  game: "Игра запущена",
  games: "Список игр",
  robrun: "ROB RUN запущена",
  lock: "Компьютер заблокирован",
  restart: "Компьютер перезагружается",
  off: "Компьютер выключается",
};

const B = {
  rust: "🎮 Запустить Rust",
  games: "📚 Мои игры",
  cs2: "🔫 Запустить CS2",
  robrun: "🏃 Запустить ROB RUN",
  lock: "🔒 Заблокировать",
  restart: "🔄 Перезагрузить",
  off: "⏻ Выключить",
  status: "📡 Статус",
};

const KEYBOARD = {
  keyboard: [[{ text: B.rust }, { text: B.games }], [{ text: B.cs2 }, { text: B.robrun }], [{ text: B.lock }, { text: B.restart }], [{ text: B.off }, { text: B.status }]],
  resize_keyboard: true,
  is_persistent: true,
};

const HELP =
  "Я управляю твоим компьютером с Windows прямо из Telegram. У каждого человека свой компьютер, чужой управлять не может.\n\n" +
  "Как начать:\n" +
  "1. Напиши /pair, я пришлю строку для программы.\n" +
  "2. Установи программу на компьютер (два файла и start.bat, их даёт тот, кто поделился ботом) и вставь строку.\n" +
  "3. Нажми «Статус»: должно быть «Компьютер на связи».\n\n" +
  "Кнопки внизу: запустить Rust, CS2 или ROB RUN, список игр из Steam, заблокировать, перезагрузить, выключить, статус.\n" +
  "Зайти на сервер Rust: /join 123.45.67.89:28015, а если не вышло, /joinrun 123.45.67.89:28015\n" +
  "Новая строка и ключ: /newkey\n\n" +
  "Компьютер должен быть включён, а программа запущена. Выключенный компьютер я включить не умею.";

async function tg(env, method, body) {
  try {
    const r = await fetch((env.TG_BASE || TG_BASE) + "/bot" + env.TELEGRAM_TOKEN + "/" + method, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { ok: r.ok, status: r.status };
  } catch (e) {
    return { ok: false, status: 0 };
  }
}

function say(env, chatId, text, markup) {
  const body = { chat_id: chatId, text: text };
  if (markup) body.reply_markup = markup;
  return tg(env, "sendMessage", body);
}

export async function webhookSecret(token) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(token)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

function ago(ts, now) {
  if (!ts) return "ещё не запускалась";
  const days = Math.floor((now / 1000 - ts) / 86400);
  if (days <= 0) return "сегодня";
  if (days === 1) return "вчера";
  if (days < 30) return days + " дн. назад";
  if (days < 365) return Math.floor(days / 30) + " мес. назад";
  return Math.floor(days / 365) + " г. назад";
}

// Список игр от программы на компьютере: проверяем каждое поле, в сообщение попадает только безопасный текст.
function cleanGames(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const g of list.slice(0, 20)) {
    if (!g || !/^\d{1,10}$/.test(String(g.id))) continue;
    const name = String(g.name || "").replace(/[\u0000-\u001f]/g, " ").slice(0, 60).trim();
    if (!name) continue;
    out.push({ id: String(g.id), name: name, last: Number(g.last) > 0 ? Number(g.last) : 0 });
  }
  return out;
}

function safeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function newKey() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class Pc {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.mem = new Map(); // id -> время последнего опроса, пока объект жив
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/pc/poll") return this.poll(request);
    if (path === "/update") {
      let update;
      try {
        update = await request.json();
      } catch (e) {
        return new Response("ok");
      }
      const origin = request.headers.get("x-public-url");
      if (origin) await this.state.storage.put("origin", origin);
      try {
        await this.handle(update);
      } catch (e) {
        console.log("update failed: " + String(e));
      }
    }
    return new Response("ok");
  }

  owner() {
    const id = String(this.env.TELEGRAM_CHAT_ID || "");
    return /^\d+$/.test(id) ? id : null;
  }

  maxUsers() {
    return Number(this.env.PC_MAX_USERS) || DEFAULT_MAX_USERS;
  }

  // Запись человека: ключ, очередь команд, время последнего опроса. Старую запись владельца переносим сюда сами.
  async user(id) {
    let rec = await this.state.storage.get("u:" + id);
    if (!rec && id === this.owner()) {
      const key = await this.state.storage.get("key");
      if (key) {
        rec = { key: key, queue: (await this.state.storage.get("queue")) || [], seq: (await this.state.storage.get("seq")) || 0, seen: (await this.state.storage.get("seen")) || 0 };
        await this.state.storage.put("u:" + id, rec);
        await this.state.storage.put("k:" + key, id);
        const users = (await this.state.storage.get("users")) || [];
        if (!users.includes(id)) users.push(id);
        await this.state.storage.put("users", users);
        for (const k of ["key", "queue", "seq", "seen"]) await this.state.storage.delete(k);
      }
    }
    return rec || null;
  }

  async saveUser(id, rec) {
    await this.state.storage.put("u:" + id, rec);
  }

  seenOf(id, rec) {
    return Math.max(this.mem.get(id) || 0, (rec && rec.seen) || 0);
  }

  async status(id) {
    const rec = await this.user(id);
    if (!rec) return "Компьютер ещё не связан с ботом. Напиши /pair, там инструкция.";
    return Date.now() - this.seenOf(id, rec) < ONLINE_MS ? "🟢 Компьютер на связи." : "🔴 Компьютер не на связи. Он выключен, спит или программа не запущена.";
  }

  async enqueue(id, name, arg) {
    const rec = await this.user(id);
    if (!rec) return "Компьютер ещё не связан с ботом. Напиши /pair, там инструкция.";
    const now = Date.now();
    if (now - this.seenOf(id, rec) >= ONLINE_MS) {
      return "🔴 Компьютер не на связи, команду не отправил. Проверь, что он включён и программа запущена.";
    }
    rec.queue = (rec.queue || []).filter((c) => now - c.at < TTL_MS);
    if (rec.queue.length >= MAX_QUEUE) return "В очереди уже есть команды. Подожди несколько секунд.";
    rec.seq = (rec.seq || 0) + 1;
    rec.queue.push({ id: rec.seq, name: name, arg: arg || "", at: now });
    await this.saveUser(id, rec);
    return "Команда отправлена, жду ответ от компьютера.";
  }

  async pair(id, fresh) {
    let rec = await this.user(id);
    if (!rec) {
      const users = (await this.state.storage.get("users")) || [];
      if (id !== this.owner() && users.length >= this.maxUsers()) return "Бот пока заполнен, новых людей не принимаю. Попробуй позже.";
      rec = { key: "", queue: [], seq: 0, seen: 0 };
      fresh = true;
      if (!users.includes(id)) users.push(id);
      await this.state.storage.put("users", users);
    }
    if (fresh) {
      if (rec.key) await this.state.storage.delete("k:" + rec.key);
      rec.key = newKey();
      rec.queue = [];
      await this.saveUser(id, rec);
      await this.state.storage.put("k:" + rec.key, id);
    }
    const origin = await this.state.storage.get("origin");
    if (!origin) return "Не удалось узнать адрес бота. Напиши /pair ещё раз через минуту.";
    return "Строка для программы на твоём компьютере. Нажми на неё и удерживай, чтобы скопировать, и никому не показывай:\n\n" + origin + " " + rec.key + "\n\nЕсли строка попала не туда, напиши /newkey. Старая перестанет работать.";
  }

  async handle(update) {
    if (update.callback_query) return this.callback(update.callback_query);
    const msg = update.message;
    if (!msg || !msg.text || !msg.chat || msg.chat.type !== "private" || (msg.from && msg.from.is_bot)) return;
    const id = String(msg.chat.id);
    const text = msg.text.trim();
    const cmd = text.startsWith("/") ? text.split(/\s+/)[0].replace(/@\w+$/, "").toLowerCase() : "";
    const arg = text.split(/\s+/).slice(1).join(" ");
    const reply = (t, m) => say(this.env, id, t, m);

    if (cmd === "/start" || cmd === "/help" || cmd === "/menu") return reply(HELP + "\n\n" + (await this.status(id)), KEYBOARD);
    if (cmd === "/pair") return reply(await this.pair(id, false));
    if (cmd === "/newkey") return reply(await this.pair(id, true));
    if (cmd === "/users" && id === this.owner()) {
      const users = (await this.state.storage.get("users")) || [];
      return reply("Людей с компьютерами: " + users.length + " из " + this.maxUsers() + ".");
    }
    if (cmd === "/join" || cmd === "/joinrun") {
      if (!ADDR_RE.test(arg)) return reply("Напиши адрес сервера так: " + cmd + " 123.45.67.89:28015");
      return reply(await this.enqueue(id, cmd === "/join" ? "join" : "joinrun", arg));
    }
    if (text === B.games || cmd === "/games") return reply(await this.enqueue(id, "games", ""));
    if (text === B.cs2 || cmd === "/cs2") return reply(await this.enqueue(id, "cs2", ""));
    if (text === B.robrun || cmd === "/robrun") return reply(await this.enqueue(id, "robrun", ""));
    if (text === B.rust || cmd === "/rust") return reply(await this.enqueue(id, "rust", ""));
    if (text === B.lock || cmd === "/lock") return reply(await this.enqueue(id, "lock", ""));
    if (text === B.status || cmd === "/status") return reply(await this.status(id));
    if (text === B.restart || text === B.off || cmd === "/restart" || cmd === "/off") {
      const off = text === B.off || cmd === "/off";
      const word = off ? "выключить" : "перезагрузить";
      return reply("Точно " + word + " компьютер?", {
        inline_keyboard: [[{ text: "Да, " + word, callback_data: off ? "offyes" : "restartyes" }, { text: "Отмена", callback_data: "no" }]],
      });
    }
    return reply("Не понял. Нажми кнопку внизу или напиши /help.", KEYBOARD);
  }

  async callback(cb) {
    await tg(this.env, "answerCallbackQuery", { callback_query_id: cb.id });
    if (!cb.message || !cb.message.chat || cb.message.chat.type !== "private") return;
    const id = String(cb.message.chat.id);
    const gm = /^g:(\d{1,10})$/.exec(cb.data || "");
    if (gm) return say(this.env, id, await this.enqueue(id, "game", gm[1]));
    let text;
    if (cb.data === "no") text = "Отменил.";
    else if (cb.data === "offyes") text = await this.enqueue(id, "off", "");
    else if (cb.data === "restartyes") text = await this.enqueue(id, "restart", "");
    else return;
    await tg(this.env, "editMessageText", { chat_id: id, message_id: cb.message.message_id, text: text });
  }

  // Сюда приходит программа с компьютера: показывает ключ, сообщает результат прошлой команды, получает следующую.
  async poll(request) {
    let body;
    try {
      body = await request.json();
    } catch (e) {
      return new Response("bad", { status: 400 });
    }
    const key = body && body.key;
    if (typeof key !== "string" || !/^[0-9a-f]{32}$/.test(key)) return new Response("no", { status: 401 });
    const id = await this.state.storage.get("k:" + key);
    const rec = id ? await this.user(id) : null;
    if (!rec || !safeEq(key, rec.key)) return new Response("no", { status: 401 });
    const now = Date.now();
    this.mem.set(id, now);
    let changed = false;
    if (now - (rec.seen || 0) >= SEEN_SAVE_MS) {
      rec.seen = now;
      changed = true;
    }
    const done = body.done && typeof body.done === "object" ? body.done : null;
    if (done && done.name === "games") {
      const games = done.ok ? cleanGames(done.games) : [];
      if (!done.ok) {
        await say(this.env, id, "⚠️ Не получилось получить список игр" + (done.note ? " (" + String(done.note).slice(0, 120) + ")" : ""));
      } else if (!games.length) {
        await say(this.env, id, "Игр Steam на компьютере не нашёл.");
      } else {
        games.sort((a, b) => b.last - a.last);
        const lines = games.map((g, i) => i + 1 + ". " + g.name + " — " + ago(g.last, now));
        const rows = [];
        for (let i = 0; i < games.length; i += 2) rows.push(games.slice(i, i + 2).map((g) => ({ text: g.name.slice(0, 28), callback_data: "g:" + g.id })));
        await say(this.env, id, "📚 Игры в Steam, сверху те, в которые играл недавно:\n\n" + lines.join("\n") + "\n\nНажми на название, чтобы запустить.", { inline_keyboard: rows });
      }
    } else if (done) {
      const label = LABEL[done.name];
      if (label) {
        const note = String(done.note || "").slice(0, 120);
        await say(this.env, id, done.ok ? "✅ " + label : "⚠️ Не получилось: " + label.toLowerCase() + (note ? " (" + note + ")" : ""));
      }
    }
    const all = rec.queue || [];
    rec.queue = all.filter((c) => now - c.at < TTL_MS);
    const next = rec.queue.shift();
    if (next || rec.queue.length !== all.length) changed = true;
    if (changed) await this.saveUser(id, rec);
    return new Response(JSON.stringify({ cmd: next ? { id: next.id, name: next.name, arg: next.arg } : null, wait: id === this.owner() ? OWNER_WAIT : FRIEND_WAIT }), { headers: { "content-type": "application/json" } });
  }
}

function pc(env) {
  return env.PC.get(env.PC.idFromName("main"));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/pc/poll") {
      const raw = await request.text();
      if (raw.length > 20000) return new Response("too big", { status: 413 });
      return pc(env).fetch("https://pc/pc/poll", { method: "POST", body: raw });
    }
    if (request.method !== "POST") return new Response("Бот работает");
    // Принимаем только сообщения, которые пришли от Telegram.
    const expected = await webhookSecret(env.TELEGRAM_TOKEN);
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== expected) return new Response("ok");
    try {
      await pc(env).fetch("https://pc/update", {
        method: "POST",
        body: await request.text(),
        headers: { "x-public-url": url.origin },
      });
    } catch (e) {
      console.log("forward failed: " + String(e));
    }
    return new Response("ok");
  },
};
