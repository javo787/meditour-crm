#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
evolution-guard — сторож и инструменты обслуживания Evolution API 2.3.x (Baileys)
на отдельной машине. Только стандартная библиотека, Python 3.8+.

Команды:
  status         что сейчас крутится: живое состояние, дубли номера, вебхук, тишина, память
  check          один тик сторожа (его запускает systemd-таймер): связь, вебхук, тишина → рестарт
  heal           рестарт контейнера + ожидание + пере-установка вебхука (вручную)
  webhook        проверить и при необходимости починить вебхук рабочего инстанса
  purge ИМЯ      удалить инстанс, в том числе «неудаляемый» (--restart-ok разрешает рестарт контейнера)
  rebuild        пересоздать рабочий инстанс с тем же именем и токеном + код привязки по номеру

Общие флаги: --dry-run (ничего не менять), --env-file ПУТЬ.
Настройки: /etc/evolution-guard.env (пример — guard.env.example).

Что сверено с исходниками Evolution API v2.3.7 (поведение, на котором всё построено):
  * DELETE /instance/delete/{имя}: для инстанса в состоянии open/connecting СНАЧАЛА делает logout;
    если logout упал (мёртвый сокет → «Error: [object Object]»), удаление прерывается.
  * POST /instance/create принимает token и вебхук (webhook: {url, events, byEvents, base64});
    имя занято → 403, поэтому для того же имени старый инстанс должен быть удалён.
  * В теле вебхука поле apikey = токен инстанса (если AUTHENTICATION_EXPOSE_IN_FETCH_INSTANCES=true).
  * POST /chat/findMessages: фильтр key.fromMe=false игнорируется (проверка на truthy) —
    входящие отбираются на нашей стороне.
"""

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

DEFAULT_ENV_FILE = "/etc/evolution-guard.env"
PERSONAL_SUFFIXES = ("@s.whatsapp.net", "@lid")  # личные чаты; группы, статусы, рассылки не считаем

# Ожидания (итерации × пауза): считаем итерациями, а не по часам — так проще тестировать.
API_WAIT_TRIES, API_WAIT_SLEEP = 40, 3          # до 2 мин ждём, пока API поднимется
STATE_WAIT_TRIES, STATE_WAIT_SLEEP = 40, 3      # до 2 мин ждём состояние open
DELETE_TRIES, DELETE_SLEEP = 24, 5              # до 2 мин повторяем удаление после рестарта
GONE_TRIES, GONE_SLEEP = 15, 2                  # запись из БД удаляется уже после ответа API
CONNECT_TRIES, CONNECT_SLEEP = 60, 5            # до 5 мин ждём ввода кода привязки


def now():
    return time.time()


def sleep(seconds):
    time.sleep(seconds)


def log(msg, *args):
    if args:
        msg = msg % args
    print("%s  %s" % (datetime.now().strftime("%Y-%m-%d %H:%M:%S"), msg), flush=True)


# ───────────────────────────── конфигурация ─────────────────────────────

def load_env_file(path):
    env = {}
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
                    value = value[1:-1]
                env[key.strip()] = value
    except FileNotFoundError:
        pass
    return env


def digits(value):
    return "".join(ch for ch in str(value or "") if ch.isdigit())


def jid_number(jid):
    if not jid:
        return ""
    return digits(str(jid).split("@")[0].split(":")[0])


def truthy(value, default):
    if value is None or value == "":
        return default
    return str(value).strip().lower() in ("1", "true", "on", "yes")


KNOWN_KEYS = (
    "EVO_URL", "EVO_APIKEY", "EVO_INSTANCE", "EVO_INSTANCE_TOKEN", "EVO_CONTAINER", "EVO_NUMBER",
    "EVO_GROUPS_IGNORE", "WEBHOOK_URL", "WEBHOOK_EVENTS", "STALE_HOURS", "WORK_HOURS", "TZ_OFFSET_HOURS",
    "COOLDOWN_HOURS", "CLOSED_CHECKS", "AUTO_RESTART", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID",
    "TELEGRAM_API_BASE", "STATE_FILE",
)


class Config:
    def __init__(self, env):
        g = env.get
        self.url = (g("EVO_URL") or "http://127.0.0.1:8080").rstrip("/")
        self.apikey = g("EVO_APIKEY") or ""
        self.instance = g("EVO_INSTANCE") or "Meditur"
        self.instance_token = g("EVO_INSTANCE_TOKEN") or ""
        self.container = g("EVO_CONTAINER") or "evolution_api"
        self.number = digits(g("EVO_NUMBER"))
        self.webhook_url = g("WEBHOOK_URL") or ""
        events = (g("WEBHOOK_EVENTS") or "MESSAGES_UPSERT").split(",")
        self.webhook_events = [e.strip().upper() for e in events if e.strip()]
        self.groups_ignore = truthy(g("EVO_GROUPS_IGNORE"), True)
        self.stale_hours = float(g("STALE_HOURS") or 4)
        start, _, end = (g("WORK_HOURS") or "10-22").partition("-")
        self.work_start, self.work_end = int(start), int(end)
        self.tz_offset = float(g("TZ_OFFSET_HOURS") or 5)
        self.cooldown_hours = float(g("COOLDOWN_HOURS") or 6)
        self.closed_checks = int(g("CLOSED_CHECKS") or 2)
        self.auto_restart = truthy(g("AUTO_RESTART"), True)
        self.tg_token = g("TELEGRAM_BOT_TOKEN") or ""
        self.tg_chats = [c.strip() for c in (g("TELEGRAM_CHAT_ID") or "").split(",") if c.strip()]
        self.tg_base = (g("TELEGRAM_API_BASE") or "https://api.telegram.org").rstrip("/")
        self.state_file = g("STATE_FILE") or "/var/lib/evolution-guard/state.json"


# ───────────────────────────── HTTP ─────────────────────────────

# Без прокси: и Evolution, и (на этой машине) Telegram достижимы напрямую.
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def http_json(method, url, body=None, headers=None, timeout=20):
    """(status, data). status 0 — сеть недоступна, data — текст ошибки."""
    payload = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=payload, method=method)
    for key, value in (headers or {}).items():
        req.add_header(key, value)
    if payload is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with _OPENER.open(req, timeout=timeout) as resp:
            status, raw = resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as err:
        status, raw = err.code, err.read().decode("utf-8", "replace")
    except (urllib.error.URLError, OSError) as err:
        return 0, str(err)
    if not raw:
        return status, None
    try:
        return status, json.loads(raw)
    except ValueError:
        return status, raw


class Api:
    def __init__(self, cfg, dry_run=False):
        self.cfg = cfg
        self.dry_run = dry_run

    def call(self, method, path, body=None, timeout=20, readonly=False):
        if self.dry_run and method != "GET" and not readonly:
            log("[dry-run] %s %s%s", method, path, (" " + json.dumps(body, ensure_ascii=False)) if body else "")
            return 200, {"dryRun": True}
        return http_json(method, self.cfg.url + path, body, {"apikey": self.cfg.apikey}, timeout)


def short(data, limit=200):
    text = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False)
    return text if len(text) <= limit else text[:limit] + "…"


# ───────────────────────────── Docker, состояние, уведомления ─────────────────────────────

def docker_restart(cfg, dry_run):
    log("docker restart %s", cfg.container)
    if dry_run:
        log("[dry-run] рестарт не выполняю")
        return True
    try:
        res = subprocess.run(["docker", "restart", cfg.container], capture_output=True, text=True, timeout=180)
    except (OSError, subprocess.SubprocessError) as err:
        log("не удалось вызвать docker: %s", err)
        return False
    if res.returncode != 0:
        log("docker restart завершился с ошибкой: %s", (res.stderr or res.stdout).strip())
        return False
    return True


def load_state(cfg):
    try:
        with open(cfg.state_file, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(cfg, state, dry_run=False):
    if dry_run:
        return True
    try:
        os.makedirs(os.path.dirname(cfg.state_file) or ".", exist_ok=True)
        tmp = cfg.state_file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f)
        os.replace(tmp, cfg.state_file)
        return True
    except OSError as err:
        log("не удалось сохранить состояние (%s): %s", cfg.state_file, err)
        return False


def alert(cfg, text, dry_run=False):
    log("ОПОВЕЩЕНИЕ: %s", text)
    if dry_run or not cfg.tg_token or not cfg.tg_chats:
        return
    for chat in cfg.tg_chats:
        status, data = http_json("POST", "%s/bot%s/sendMessage" % (cfg.tg_base, cfg.tg_token),
                                 {"chat_id": chat, "text": text}, timeout=15)
        if status != 200:
            log("Telegram: не отправилось (%s %s)", status, short(data, 120))


def alert_once(cfg, state, key, text, dry_run=False):
    """Не чаще одного раза за COOLDOWN_HOURS на каждый ключ — чтобы не спамить каждые 5 минут."""
    sent = state.setdefault("alerts", {})
    if now() - float(sent.get(key, 0)) < cfg.cooldown_hours * 3600:
        return
    alert(cfg, text, dry_run)
    sent[key] = now()


# ───────────────────────────── чтение состояния Evolution ─────────────────────────────

def live_state(api, name):
    """(достижим ли API, состояние open/connecting/close или None, если инстанса нет в памяти)."""
    status, data = api.call("GET", "/instance/connectionState/%s" % quote(name, safe=""), timeout=10)
    if status == 0:
        return False, None
    if status == 200 and isinstance(data, dict):
        return True, (data.get("instance") or {}).get("state")
    return True, None


def fetch_instances(api):
    status, data = api.call("GET", "/instance/fetchInstances", timeout=30)
    if status != 200 or not isinstance(data, list):
        return None
    rows = []
    for item in data:
        if isinstance(item, dict) and "name" not in item and isinstance(item.get("instance"), dict):
            item = item["instance"]
        if isinstance(item, dict):
            rows.append(item)
    return rows


def last_inbound_ts(api, name):
    """Unix-время последнего входящего личного сообщения или None, если определить нельзя.

    Фильтр fromMe в самом запросе у Evolution 2.3.7 не работает для false — берём свежие
    записи и отбираем входящие сами. Сначала небольшая выборка, при необходимости — больше.
    """
    for size in (30, 200):
        status, data = api.call("POST", "/chat/findMessages/%s" % quote(name, safe=""),
                                {"where": {}, "page": 1, "offset": size}, timeout=30, readonly=True)
        if status != 200 or not isinstance(data, dict):
            return None
        block = data.get("messages")
        records = block.get("records") if isinstance(block, dict) else block
        best = None
        for rec in records or []:
            key = rec.get("key") or {}
            if key.get("fromMe") is not False:
                continue
            if not str(key.get("remoteJid") or "").endswith(PERSONAL_SUFFIXES):
                continue
            try:
                ts = float(rec.get("messageTimestamp"))
            except (TypeError, ValueError):
                continue
            if ts > 1e11:  # миллисекунды
                ts /= 1000.0
            best = ts if best is None else max(best, ts)
        if best is not None:
            return best
    return None


def in_work_hours(ts, cfg):
    local = datetime.fromtimestamp(ts, timezone.utc) + timedelta(hours=cfg.tz_offset)
    return cfg.work_start <= local.hour < cfg.work_end


def inspect_webhook(cfg, api, name):
    """(проблемы, текущие настройки). Только чтение — ничего не меняет."""
    status, data = api.call("GET", "/webhook/find/%s" % quote(name, safe=""), timeout=15)
    cur = data if status == 200 and isinstance(data, dict) else {}
    events = cur.get("events") if isinstance(cur.get("events"), list) else []
    problems = []
    if not cur:
        problems.append("вебхук не настроен")
    else:
        if cur.get("enabled") is False:
            problems.append("вебхук выключен")
        if cur.get("url") != cfg.webhook_url:
            problems.append("другой URL: %s" % cur.get("url"))
        missing = [e for e in cfg.webhook_events if e not in events]
        if missing:
            problems.append("нет событий: " + ", ".join(missing))
        if cur.get("webhookByEvents"):
            problems.append("включён byEvents (CRM ждёт один адрес)")
    return problems, cur


def ensure_webhook(cfg, api, name):
    """'ok' | 'fixed' | 'failed' | 'skipped'. Чинит, только если что-то не так
    (в режиме --dry-run запись блокирует сам Api)."""
    if not cfg.webhook_url:
        log("WEBHOOK_URL не задан — проверку вебхука пропускаю")
        return "skipped"
    problems, cur = inspect_webhook(cfg, api, name)
    if not problems:
        return "ok"
    events = cur.get("events") if isinstance(cur.get("events"), list) else []
    log("вебхук: %s — исправляю", "; ".join(problems))
    body = {"webhook": {
        "enabled": True,
        "url": cfg.webhook_url,
        "byEvents": False,
        "base64": bool(cur.get("webhookBase64")),
        "events": sorted(set(events) | set(cfg.webhook_events)),
        "headers": cur.get("headers") or {},
    }}
    status, data = api.call("POST", "/webhook/set/%s" % quote(name, safe=""), body, timeout=20)
    if status in (200, 201):
        return "fixed"
    log("не удалось установить вебхук: HTTP %s %s", status, short(data))
    return "failed"


def wait_api(api):
    for _ in range(API_WAIT_TRIES):
        status, _data = api.call("GET", "/", timeout=5)
        if status == 200:
            return True
        sleep(API_WAIT_SLEEP)
    return False


def wait_state(api, name, wanted=("open",)):
    for _ in range(STATE_WAIT_TRIES):
        reachable, state = live_state(api, name)
        if reachable and state in wanted:
            return True
        sleep(STATE_WAIT_SLEEP)
    return False


# ───────────────────────────── лечение ─────────────────────────────

def heal(cfg, api, state, reason, dry_run=False, force=False):
    """Рестарт контейнера с защитой от «петли рестартов». True — инстанс снова open."""
    t = now()
    rows = fetch_instances(api) or []
    row = next((r for r in rows if r.get("name") == cfg.instance), None)
    if row and row.get("connectionStatus") == "close" and row.get("disconnectionReasonCode") == 401:
        # 401 = WhatsApp разлогинил устройство: сессия в базе недействительна, рестарт её не оживит.
        alert_once(cfg, state, "logged_out",
                   "🔴 Сторож: %s. WhatsApp разлогинил это устройство (код 401) — перезапуск не поможет. "
                   "Нужен rebuild: guard.py rebuild --yes [--restart-ok], затем ввести код привязки." % reason, dry_run)
        return False
    since = t - float(state.get("last_restart", 0))
    if not force and since < cfg.cooldown_hours * 3600:
        alert_once(cfg, state, "cooldown",
                   "⚠️ Сторож: %s. Рестарт уже делался %.1f ч назад, повторно не делаю — "
                   "нужен ручной разбор (README → «Если рестарт не помог»)." % (reason, since / 3600), dry_run)
        return False
    if not cfg.auto_restart:
        alert_once(cfg, state, "need_restart",
                   "⚠️ Сторож: %s. Автоперезапуск выключен — выполни: docker restart %s" % (reason, cfg.container),
                   dry_run)
        return False

    log("лечение: %s", reason)
    # Сначала запоминаем время, потом рестартуем: если процесс убьют посреди ожидания,
    # кулдаун всё равно сработает.
    state["last_restart"] = t
    save_state(cfg, state, dry_run)
    if not docker_restart(cfg, dry_run):
        alert(cfg, "🔴 Сторож: %s — а docker restart не удался. Нужно зайти на машину." % reason, dry_run)
        return False
    if dry_run:
        return True
    if not wait_api(api):
        alert(cfg, "🔴 Сторож: после рестарта API не поднялся за 2 минуты. Нужно зайти на машину.")
        return False
    recovered = wait_state(api, cfg.instance)
    wh = ensure_webhook(cfg, api, cfg.instance) if recovered else "skipped"
    if recovered:
        alert(cfg, "✅ Сторож: %s → перезапустил Evolution, инстанс снова на связи (вебхук: %s)." % (reason, wh))
    else:
        alert(cfg, "🔴 Сторож: %s → перезапустил Evolution, но инстанс не вернулся в open. "
                   "Скорее всего нужен rebuild (новый код привязки)." % reason)
    return recovered


# ───────────────────────────── команды ─────────────────────────────

def need(cfg, *fields):
    names = {"apikey": "EVO_APIKEY", "instance_token": "EVO_INSTANCE_TOKEN", "webhook_url": "WEBHOOK_URL",
             "number": "EVO_NUMBER"}
    missing = [names[f] for f in fields if not getattr(cfg, f)]
    if missing:
        log("в настройках не заполнено: %s", ", ".join(missing))
        return False
    return True


def read_meminfo():
    try:
        info = {}
        with open("/proc/meminfo", encoding="utf-8") as f:
            for line in f:
                key, _, rest = line.partition(":")
                info[key] = int(rest.split()[0]) // 1024
        return info
    except (OSError, ValueError, IndexError):
        return {}


def cmd_status(cfg, api, args):
    if not need(cfg, "apikey"):
        return 2
    rows = fetch_instances(api)
    if rows is None:
        log("не удалось получить список инстансов — проверь EVO_URL (%s) и EVO_APIKEY", cfg.url)
        return 2
    work = next((r for r in rows if r.get("name") == cfg.instance), None)
    work_num = (jid_number(work.get("ownerJid")) or digits(work.get("number"))) if work else ""

    print("")
    print("%-24s %-11s %-11s %-14s %8s %8s  %s" % ("ИНСТАНС", "СЕЙЧАС", "В БАЗЕ", "НОМЕР", "КОНТАКТЫ", "СООБЩ.", "РОЛЬ"))
    duplicates = 0
    for r in sorted(rows, key=lambda x: str(x.get("name"))):
        name = str(r.get("name"))
        _reach, live = live_state(api, name)
        num = jid_number(r.get("ownerJid")) or digits(r.get("number"))
        count = r.get("_count") or {}
        if name == cfg.instance:
            role = "РАБОЧИЙ (его использует CRM)"
        elif work_num and num == work_num:
            role = "ДУБЛЬ номера → purge"
            duplicates += 1
        elif r.get("connectionStatus") == "close" or live == "close":
            role = "отключён"
            if r.get("disconnectionReasonCode"):
                role += " (код %s)" % r.get("disconnectionReasonCode")
        elif not num and not count.get("Message"):
            role = "пустой, не используется"
        else:
            role = "другой"
        print("%-24s %-11s %-11s %-14s %8s %8s  %s" % (name[:24], live or "—", r.get("connectionStatus") or "—",
                                                       num or "—", count.get("Contact", "—"), count.get("Message", "—"), role))
    print("")
    if work is None:
        log("⚠ рабочий инстанс «%s» не найден среди инстансов — проверь EVO_INSTANCE", cfg.instance)
        return 1
    if duplicates:
        log("⚠ дублей номера: %d. Каждый — лишнее связанное устройство и лишняя нагрузка на память. "
            "Удали: guard.py purge ИМЯ --yes [--restart-ok]", duplicates)
    if cfg.webhook_url:
        problems, _cur = inspect_webhook(cfg, api, cfg.instance)
        if problems:
            log("⚠ вебхук рабочего инстанса: %s (исправить: guard.py webhook)", "; ".join(problems))
        else:
            log("вебхук рабочего инстанса: в порядке")
    else:
        log("вебхук не проверяю: WEBHOOK_URL не задан")
    ts = last_inbound_ts(api, cfg.instance)
    if ts is None:
        log("последнее входящее: определить не удалось")
    else:
        log("последнее входящее личное сообщение: %.1f ч назад", (now() - ts) / 3600)
    mem = read_meminfo()
    if mem:
        log("память: доступно %s из %s МБ, swap %s МБ", mem.get("MemAvailable", "?"), mem.get("MemTotal", "?"),
            mem.get("SwapTotal", 0))
        if mem.get("SwapTotal", 0) == 0 and mem.get("MemTotal", 0) <= 2048:
            log("⚠ swap нет, а памяти мало — при нехватке система убьёт контейнер (см. README → «Гигиена машины»)")
    return 0


def cmd_webhook(cfg, api, args):
    if not need(cfg, "apikey", "webhook_url"):
        return 2
    result = ensure_webhook(cfg, api, cfg.instance)
    log("вебхук «%s»: %s", cfg.instance, {"ok": "уже в порядке", "fixed": "исправлен", "failed": "НЕ удалось исправить",
                                         "skipped": "пропущено"}[result])
    return 1 if result == "failed" else 0


def cmd_check(cfg, api, args):
    dry = args.dry_run
    if not need(cfg, "apikey"):
        return 2
    st = load_state(cfg)
    if not save_state(cfg, st, dry):
        log("каталог состояния недоступен для записи — без него кулдаун не гарантирован, ничего не делаю")
        return 3
    t = now()

    reachable, live = live_state(api, cfg.instance)
    if reachable and live is None:
        rows = fetch_instances(api)
        if rows is not None and not any(r.get("name") == cfg.instance for r in rows):
            alert_once(cfg, st, "no_instance",
                       "⚠️ Сторож: инстанс «%s» не найден в Evolution. Проверь EVO_INSTANCE в настройках сторожа."
                       % cfg.instance, dry)
            save_state(cfg, st, dry)
            return 1

    if not reachable or live != "open":
        st["bad_streak"] = int(st.get("bad_streak", 0)) + 1
        what = "API не отвечает" if not reachable else "состояние «%s»" % (live or "неизвестно")
        log("связь: %s (%d из %d подряд)", what, st["bad_streak"], cfg.closed_checks)
        if st["bad_streak"] >= cfg.closed_checks:
            if heal(cfg, api, st, what, dry):
                st["bad_streak"] = 0
        save_state(cfg, st, dry)
        return 1

    st["bad_streak"] = 0
    code = 0
    wh = ensure_webhook(cfg, api, cfg.instance)
    if wh == "fixed":
        alert(cfg, "ℹ️ Сторож: настройки вебхука были сброшены или неверны — восстановил.", dry)
    elif wh == "failed":
        alert_once(cfg, st, "webhook_failed", "⚠️ Сторож: не удалось восстановить вебхук. Проверь вручную: guard.py webhook", dry)
        code = 1

    note = "тишину не проверяю (вне рабочих часов)"
    if in_work_hours(t, cfg):
        ts = last_inbound_ts(api, cfg.instance)
        if ts is None:
            note = "последнее входящее не определено"
        else:
            quiet_since = max(ts, float(st.get("last_restart", 0)))
            quiet_h = (t - quiet_since) / 3600
            note = "последнее входящее %.1f ч назад" % ((t - ts) / 3600)
            if quiet_h > cfg.stale_hours:
                if heal(cfg, api, st, "нет входящих %.1f ч в рабочее время при статусе open" % quiet_h, dry):
                    code = 0
                else:
                    code = 1
    log("ok: open, вебхук %s, %s", wh, note)
    save_state(cfg, st, dry)
    return code


def cmd_heal(cfg, api, args):
    if not need(cfg, "apikey"):
        return 2
    st = load_state(cfg)
    ok = heal(cfg, api, st, "ручной запуск", args.dry_run, force=args.force)
    save_state(cfg, st, args.dry_run)
    return 0 if ok else 1


def instance_gone(api, name):
    rows = fetch_instances(api)
    return None if rows is None else not any(r.get("name") == name for r in rows)


def purge_instance(cfg, api, name, restart_ok, dry_run):
    """(инстанса больше нет — или не было, перезапускался ли контейнер)."""
    restarted = False
    gone = instance_gone(api, name)
    if gone is None:
        log("не удалось получить список инстансов — проверь EVO_URL и EVO_APIKEY")
        return False, restarted
    if gone:
        log("инстанса «%s» нет — удалять нечего", name)
        return True, restarted
    _reach, live = live_state(api, name)
    log("удаляю «%s» (сейчас: %s)", name, live or "не в памяти")
    path = "/instance/delete/%s" % quote(name, safe="")

    def attempt():
        status, data = api.call("DELETE", path, timeout=60)
        return (status in (200, 201)), "HTTP %s %s" % (status, short(data))

    ok, err = attempt()
    if not ok:
        log("удаление не прошло: %s", err)
        log("обычная причина: перед удалением Evolution делает logout, а у зависшего сокета он падает")
        if not restart_ok:
            log("что можно сделать: (1) на телефоне WhatsApp → Связанные устройства → разлогинить лишнее "
                "устройство и повторить; (2) повторить с --restart-ok — я перезапущу контейнер "
                "(~1 минута простоя ВСЕХ инстансов, сессии вернутся сами)")
            return False, restarted
        if not docker_restart(cfg, dry_run):
            return False, restarted
        restarted = not dry_run
        if not wait_api(api):
            log("API не поднялся за 2 минуты после рестарта")
            return False, restarted
        for i in range(DELETE_TRIES):
            ok, err = attempt()
            if ok:
                break
            log("повтор %d/%d: %s", i + 1, DELETE_TRIES, err)
            sleep(DELETE_SLEEP)
        else:
            log("удалить не удалось. Следующий шаг — разлогинить устройство на телефоне и повторить purge")
            return False, restarted

    if dry_run:
        log("[dry-run] удаление «%s» было бы выполнено", name)
        return True, restarted
    for _ in range(GONE_TRIES):
        if instance_gone(api, name):
            log("«%s» удалён", name)
            return True, restarted
        sleep(GONE_SLEEP)
    log("API принял удаление, но запись ещё в списке — проверь status через минуту")
    return False, restarted


def restore_working_instance(cfg, api):
    """После рестарта контейнера: дождаться рабочего инстанса и вернуть ему вебхук, если он сбросился.
    Иначе CRM молчала бы до следующего тика сторожа (а если сторож не установлен — совсем)."""
    if instance_gone(api, cfg.instance) is not False:
        return  # рабочего инстанса в списке нет — восстанавливать нечего
    log("контейнер перезапускался — проверяю рабочий инстанс «%s»", cfg.instance)
    if not wait_state(api, cfg.instance):
        log("⚠ «%s» не вернулся в open за 2 минуты — посмотри status", cfg.instance)
        return
    result = ensure_webhook(cfg, api, cfg.instance)
    if result == "fixed":
        log("вебхук «%s» после рестарта был сброшен — восстановлен", cfg.instance)
    elif result == "failed":
        log("⚠ вебхук «%s» восстановить не удалось — запусти: guard.py webhook", cfg.instance)


def cmd_purge(cfg, api, args):
    if not need(cfg, "apikey"):
        return 2
    if args.name == cfg.instance and not args.force_active:
        log("«%s» — рабочий инстанс (EVO_INSTANCE): его использует CRM. Если так и задумано — добавь --force-active; "
            "для плановой замены лучше команда rebuild", args.name)
        return 2
    if not args.yes and not args.dry_run:
        log("будет удалён инстанс «%s» со всей его историей в Evolution (в CRM история остаётся). Добавь --yes", args.name)
        return 2
    ok, restarted = purge_instance(cfg, api, args.name, args.restart_ok, args.dry_run)
    if restarted and not args.dry_run:
        restore_working_instance(cfg, api)
    return 0 if ok else 1


def pairing_code_from(data):
    if not isinstance(data, dict):
        return None
    block = data.get("qrcode") if isinstance(data.get("qrcode"), dict) else data
    code = block.get("pairingCode")
    return code if isinstance(code, str) and code else None


def show_code(code, number):
    pretty = "%s-%s" % (code[:4], code[4:]) if len(code) == 8 and "-" not in code else code
    print("")
    print("    КОД ПРИВЯЗКИ:  %s" % pretty)
    print("    WhatsApp на телефоне с номером +%s → Настройки → Связанные устройства →" % number)
    print("    Привязать устройство → «Привязать по номеру телефона» → ввести код.")
    print("")


def cmd_rebuild(cfg, api, args):
    dry = args.dry_run
    if not need(cfg, "apikey", "instance_token", "webhook_url", "number"):
        return 2
    plan = [
        "1. удалить старый «%s» (если есть), при --restart-ok — с рестартом контейнера" % cfg.instance,
        "2. создать «%s» с тем же токеном (= EVOLUTION_API_KEY в Render) и вебхуком %s" % (cfg.instance, cfg.webhook_url),
        "3. выдать код привязки для номера +%s и дождаться состояния open" % cfg.number,
    ]
    log("план rebuild:\n  " + "\n  ".join(plan))
    if not dry and not args.yes:
        log("CRM не сможет отвечать пациентам, пока вы не введёте код привязки. Лучше делать в тихое время. Добавь --yes")
        return 2

    removed, _restarted = purge_instance(cfg, api, cfg.instance, args.restart_ok, dry)
    if not removed:
        return 1

    body = {
        "instanceName": cfg.instance,
        "token": cfg.instance_token,
        "integration": "WHATSAPP-BAILEYS",
        "qrcode": True,
        "number": cfg.number,
        "groupsIgnore": cfg.groups_ignore,
        # events обязательно: без него set() у Evolution падает на events.length
        "webhook": {"url": cfg.webhook_url, "byEvents": False, "base64": False, "events": cfg.webhook_events},
    }
    status, data = api.call("POST", "/instance/create", body, timeout=90)
    if status not in (200, 201):
        log("создать инстанс не удалось: HTTP %s %s", status, short(data))
        return 1
    if dry:
        log("[dry-run] инстанс «%s» был бы создан", cfg.instance)
        return 0
    log("инстанс «%s» создан", cfg.instance)

    code = pairing_code_from(data)
    shown = None
    for i in range(CONNECT_TRIES):
        _reach, live = live_state(api, cfg.instance)
        if live == "open":
            break
        if code is None or i % 4 == 3:  # код периодически обновляется — спрашиваем заново
            st, info = api.call("GET", "/instance/connect/%s?number=%s" % (quote(cfg.instance, safe=""), cfg.number), timeout=30)
            fresh = pairing_code_from(info) if st == 200 else None
            code = fresh or code
        if code and code != shown:
            show_code(code, cfg.number)
            shown = code
        sleep(CONNECT_SLEEP)
    else:
        log("за 5 минут привязка не завершилась. Инстанс создан и ждёт: открой Manager → «%s» → Connect "
            "(QR) или запусти rebuild ещё раз", cfg.instance)
        return 1

    wh = ensure_webhook(cfg, api, cfg.instance)
    log("готово: «%s» в состоянии open, вебхук: %s", cfg.instance, wh)
    log("проверь: в Render EVOLUTION_INSTANCE=%s и EVOLUTION_API_KEY равен EVO_INSTANCE_TOKEN; "
        "затем «Проверка связи» в настройках CRM и входящее с другого телефона", cfg.instance)
    return 0


# ───────────────────────────── точка входа ─────────────────────────────

def build_parser():
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--dry-run", action="store_true", default=argparse.SUPPRESS,
                        help="ничего не менять, только показать, что было бы сделано")
    common.add_argument("--env-file", default=argparse.SUPPRESS, help="файл настроек (по умолчанию %s)" % DEFAULT_ENV_FILE)

    parser = argparse.ArgumentParser(prog="guard.py", description=__doc__.split("\n\n")[0], parents=[common])
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status", parents=[common], help="показать состояние")
    sub.add_parser("check", parents=[common], help="один тик сторожа")
    sub.add_parser("webhook", parents=[common], help="проверить/починить вебхук")
    p = sub.add_parser("heal", parents=[common], help="рестарт контейнера и проверка")
    p.add_argument("--force", action="store_true", help="игнорировать кулдаун")
    p = sub.add_parser("purge", parents=[common], help="удалить инстанс")
    p.add_argument("name")
    p.add_argument("--yes", action="store_true")
    p.add_argument("--restart-ok", action="store_true", help="разрешить рестарт контейнера, если удаление не проходит")
    p.add_argument("--force-active", action="store_true", help="разрешить удалить рабочий инстанс")
    p = sub.add_parser("rebuild", parents=[common], help="пересоздать рабочий инстанс")
    p.add_argument("--yes", action="store_true")
    p.add_argument("--restart-ok", action="store_true")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    args.dry_run = getattr(args, "dry_run", False)
    env_file = getattr(args, "env_file", DEFAULT_ENV_FILE)
    env = load_env_file(env_file)
    for key in KNOWN_KEYS:  # переменные окружения важнее файла
        if key in os.environ:
            env[key] = os.environ[key]
    try:
        cfg = Config(env)
    except ValueError as err:
        log("ошибка в настройках: %s", err)
        return 2
    api = Api(cfg, args.dry_run)
    handler = {"status": cmd_status, "check": cmd_check, "heal": cmd_heal, "webhook": cmd_webhook,
               "purge": cmd_purge, "rebuild": cmd_rebuild}[args.cmd]
    return handler(cfg, api, args)


if __name__ == "__main__":
    sys.exit(main())
