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
  ship-logs      отправить новые строки журнала на сайт (раздел «Журналы» в настройках CRM);
                 запускает таймер раз в минуту, подробности — README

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
import calendar
import hashlib
import json
import math
import os
import re
import socket
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.request
from collections import namedtuple
from datetime import datetime, timedelta, timezone
from urllib.parse import quote, urlsplit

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


# Настройки отправки журнала на сайт. Разбираются только командой ship-logs: опечатка в них не должна
# ломать сторожа (check) — он важнее.
SHIP_KEYS = (
    "LOG_INGEST_URL", "LOG_SHIP_MIN_LEVEL", "LOG_SHIP_MAX_LINES", "LOG_SHIP_CHUNK_LINES", "LOG_SHIP_BACKFILL_MIN",
    "LOG_SHIP_HOST", "LOG_SHIP_GUARD_UNIT", "LOG_SHIP_MEM_MINUTES", "LOG_CURSOR_FILE",
)

KNOWN_KEYS = (
    "EVO_URL", "EVO_APIKEY", "EVO_INSTANCE", "EVO_INSTANCE_TOKEN", "EVO_CONTAINER", "EVO_NUMBER",
    "EVO_GROUPS_IGNORE", "WEBHOOK_URL", "WEBHOOK_EVENTS", "STALE_HOURS", "WORK_HOURS", "TZ_OFFSET_HOURS",
    "COOLDOWN_HOURS", "CLOSED_CHECKS", "AUTO_RESTART", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID",
    "TELEGRAM_API_BASE", "STATE_FILE", "LOG_INGEST_SECRET",
) + SHIP_KEYS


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
        self.log_secret = g("LOG_INGEST_SECRET") or ""
        self.ship_raw = dict((key, g(key)) for key in SHIP_KEYS)  # как есть; проверяет ship_settings()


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


# ───────────────────────────── отправка журнала на сайт ─────────────────────────────
#
# ship-logs запускает таймер раз в минуту. Он читает новое из журнала контейнера Evolution, из событий docker
# (запуск, падение, OOM), из журнала самого сторожа и из сообщений ядра о нехватке памяти, убирает секреты
# и отправляет пачками на сайт по HTTPS. Машине входящие порты не нужны. Курсор двигается только после того,
# как сайт подтвердил приём, а id записей на сайте зависят от их содержимого — повторная отправка безопасна.

SHIP_LEVELS = ("debug", "info", "warn", "error")
SHIP_RANK = dict((name, i) for i, name in enumerate(SHIP_LEVELS))
SHIP_MASK = "[скрыто]"
SHIP_MAX_LINE = 4000                # символов в записи: столько принимает и хранит сайт
SHIP_DUMP_LINES = 40                # строк содержимого объекта, прикладываемых к предупреждению или ошибке
SHIP_DOCKER_TAIL = 20000            # потолок строк, читаемых из журнала контейнера за один запуск
SHIP_CHUNK_BYTES = 500000           # сайт принимает до 1 МБ за запрос; берём с двойным запасом
SHIP_POST_TIMEOUT = 60              # бесплатный сервер «просыпается» до минуты
SHIP_FAIL_ALERT_SEC = 30 * 60       # столько журнал не доходит → одно оповещение в Telegram
SHIP_SEEN_LIMIT = 200               # сколько отпечатков записей с одинаковым временем помнит курсор
SHIP_MAX_AGE_MIN = 3 * 24 * 60      # дольше сайт записи не хранит — глубже не читаем
SHIP_SETTLE_SEC = 2                 # самые свежие секунды не трогаем: запись могла быть дописана не до конца
SHIP_FRAGMENT_GAP_NS = 10 ** 9      # строки одного вывода печатаются разом: их метки времени отличаются на микросекунды
SHIP_STREAMS = ("docker", "events", "journal", "kernel")
SHIP_TITLES = {
    "docker": "журнал контейнера", "events": "события контейнера",
    "journal": "журнал сторожа", "kernel": "сообщения ядра",
}

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
DOCKER_LINE_RE = re.compile(r"^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d) ?(.*)$")
# Заголовок записи Evolution (после удаления цветовых кодов):
#   [Evolution API] [инстанс] v2.3.7 12 - Mon Nov 30 2026 10:00:00   ERROR  [Контекст] [тип] значение
# Без цвета версии нет — на разбор это не влияет.
EVO_HEADER_RE = re.compile(r"^\[Evolution API\].{0,200}?\s(LOG|WARN|INFO|DARK|ERROR|DEBUG|VERBOSE)\s+\[[^\]]*\]\s+\[(\w+)\]")
EVO_LEVELS = {"LOG": "info", "INFO": "info", "DARK": "info", "WARN": "warn", "ERROR": "error",
              "DEBUG": "debug", "VERBOSE": "debug"}
PINO_LEVELS = {"trace": "debug", "debug": "debug", "info": "info", "warn": "warn", "warning": "warn",
               "error": "error", "fatal": "error"}
LEVEL_ERROR_RE = re.compile(r"\b(?:ERROR|FATAL|CRITICAL|SEVERE)\b")
LEVEL_WARN_RE = re.compile(r"\b(?:WARN|WARNING)\b")
LEVEL_DEBUG_RE = re.compile(r"\b(?:DEBUG|VERBOSE|TRACE)\b")
CRASH_RE = re.compile(r"^\s*(?:Uncaught |Unhandled)?(?:[A-Za-z]*Error|Exception|UnhandledPromiseRejection)\b")
NODE_WARN_RE = re.compile(r"\b(?:Warning|DeprecationWarning)\b")
OOM_RE = re.compile(r"out of memory|oom-kill|oom_reaper|killed process", re.IGNORECASE)
GUARD_STAMP_RE = re.compile(r"^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d  ")
SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.@:-]*$")

Entry = namedtuple("Entry", "ns source level msg stream key")


class ShipError(Exception):
    """Источник журнала прочитать не удалось (остальные источники при этом работают)."""


class ShipSettings(object):
    """Проверенные настройки отправки; заполняет ship_settings()."""


def ship_settings(cfg):
    raw = cfg.ship_raw
    out = ShipSettings()

    def number(key, default, low, high, kind):
        value = (raw.get(key) or "").strip()
        if not value:
            return default
        try:
            result = kind(value)
        except ValueError:
            raise ValueError("%s: нужно число, а не «%s»" % (key, value))
        if not low <= result <= high:
            raise ValueError("%s: допустимо от %s до %s" % (key, low, high))
        return result

    level = (raw.get("LOG_SHIP_MIN_LEVEL") or "info").strip().lower()
    level = "warn" if level == "warning" else level
    if level not in SHIP_RANK:
        raise ValueError("LOG_SHIP_MIN_LEVEL: одно из %s, а не «%s»" % (", ".join(SHIP_LEVELS), level))
    out.min_level = level
    out.max_lines = number("LOG_SHIP_MAX_LINES", 5000, 1, 50000, int)
    out.chunk_lines = number("LOG_SHIP_CHUNK_LINES", 400, 1, 1000, int)
    out.backfill_min = number("LOG_SHIP_BACKFILL_MIN", 15.0, 1.0, float(SHIP_MAX_AGE_MIN), float)
    out.mem_minutes = number("LOG_SHIP_MEM_MINUTES", 10.0, 0.0, 1440.0, float)
    out.host = ((raw.get("LOG_SHIP_HOST") or "").strip() or socket.gethostname() or "vm")[:64]
    out.guard_unit = (raw.get("LOG_SHIP_GUARD_UNIT") or "").strip() or "evolution-guard"
    if not SAFE_NAME_RE.match(out.guard_unit):
        raise ValueError("LOG_SHIP_GUARD_UNIT: недопустимое имя юнита «%s»" % out.guard_unit)
    if not SAFE_NAME_RE.match(cfg.container):
        raise ValueError("EVO_CONTAINER: недопустимое имя контейнера «%s»" % cfg.container)

    url = (raw.get("LOG_INGEST_URL") or "").strip()
    if not url and cfg.webhook_url:  # адрес сайта — тот же, что у вебхука
        parts = urlsplit(cfg.webhook_url)
        if parts.scheme in ("http", "https") and parts.netloc:
            url = "%s://%s/api/logs-ingest" % (parts.scheme, parts.netloc)
    if url and not url.lower().startswith(("http://", "https://")):
        raise ValueError("LOG_INGEST_URL: адрес должен начинаться с https://")
    out.url = url
    out.cursor_file = (raw.get("LOG_CURSOR_FILE") or "").strip() or os.path.join(
        os.path.dirname(cfg.state_file) or ".", "logs-cursor.json")
    return out


def to_ns(ts):
    whole = int(ts)
    return whole * 10 ** 9 + int(round((ts - whole) * 1e9))


def format_ns(ns):
    sec, nano = divmod(int(ns), 10 ** 9)
    return datetime.fromtimestamp(sec, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + ".%09dZ" % nano


def parse_docker_line(line):
    """(время в наносекундах, текст) или None, если строка начинается не с метки времени (docker logs --timestamps)."""
    m = DOCKER_LINE_RE.match(line)
    if not m:
        return None
    year, mon, day, hour, minute, sec, frac, zone, text = m.groups()
    try:
        epoch = calendar.timegm((int(year), int(mon), int(day), int(hour), int(minute), int(sec), 0, 0, 0))
    except (ValueError, OverflowError):
        return None
    if zone != "Z":
        sign = 1 if zone[0] == "+" else -1
        epoch -= sign * (int(zone[1:3]) * 3600 + int(zone[4:6]) * 60)
    return epoch * 10 ** 9 + int((frac or "").ljust(9, "0")[:9]), text


def infer_level(text):
    """Уровень строки без заголовка Evolution: pino-JSON от Baileys, ошибки Node, прочее. Как на сайте (inferLevel)."""
    stripped = text.lstrip()
    if stripped.startswith("{"):
        try:
            level = json.loads(stripped).get("level")
        except (ValueError, AttributeError):
            level = None
        if isinstance(level, (int, float)) and not isinstance(level, bool):
            return "error" if level >= 50 else "warn" if level >= 40 else "info" if level >= 30 else "debug"
        if isinstance(level, str) and level.lower() in PINO_LEVELS:
            return PINO_LEVELS[level.lower()]
    if LEVEL_ERROR_RE.search(text) or CRASH_RE.match(text):
        return "error"
    if LEVEL_WARN_RE.search(text) or NODE_WARN_RE.search(text):
        return "warn"
    if LEVEL_DEBUG_RE.search(text):
        return "debug"
    return "info"


def guard_level(text, priority):
    """Уровень строки из журнала сторожа: приоритет journald (stderr = 3), иначе по значкам, которые ставит сам сторож."""
    if priority is not None and priority <= 3:
        return "error"
    if priority == 4:
        return "warn"
    if "🔴" in text:
        return "error"
    if "⚠" in text or "ОПОВЕЩЕНИЕ" in text or "не удалось" in text:
        return "warn"
    return "info"


def clean_text(text, secrets=()):
    """Без цветовых и управляющих кодов, с вычеркнутыми секретами этой машины, не длиннее SHIP_MAX_LINE.
    Сначала вычёркиваем, потом обрезаем: иначе секрет на границе обрезки ушёл бы наполовину открытым.
    Остальное (номера, имена, токены по шаблонам) дополнительно чистит сайт при записи."""
    text = CONTROL_RE.sub("", ANSI_RE.sub("", text).replace("\r", ""))
    for secret in secrets:
        text = text.replace(secret, SHIP_MASK)
    if len(text) > SHIP_MAX_LINE:
        text = text[:SHIP_MAX_LINE - 1] + "…"
    return text


def make_entry(ns, source, level, text, stream, secrets):
    msg = clean_text(text, secrets)
    return Entry(ns, source, level, msg, stream, hashlib.sha1(msg.encode("utf-8", "replace")).hexdigest()[:12])


class Stream(object):
    """Курсор одного источника: время последней учтённой записи (нс) и отпечатки учтённых записей с ровно этим
    временем. Так записи с одинаковой меткой времени не теряются при обрыве посреди пачки и не дублируются."""

    def __init__(self, data=None):
        data = data if isinstance(data, dict) else {}
        ns = data.get("ns")
        self.ns = ns if isinstance(ns, int) and not isinstance(ns, bool) and ns > 0 else 0
        seen = data.get("seen")
        self.seen = set(str(x) for x in seen) if isinstance(seen, list) else set()

    def is_new(self, ns, key):
        return ns > self.ns or (ns == self.ns and key not in self.seen)

    def advance(self, ns, key):
        if ns > self.ns:
            self.ns, self.seen = ns, set([key])
        elif ns == self.ns and len(self.seen) < SHIP_SEEN_LIMIT:
            self.seen.add(key)

    def dump(self):
        return {"ns": self.ns, "seen": sorted(self.seen)}


def window_minutes(stream, t, backfill_min):
    """На сколько минут назад просить журнал: от курсора (с запасом) или, если курсора нет, на глубину первой отправки."""
    back = (t - stream.ns / 1e9) / 60.0 + 1 if stream.ns else backfill_min
    return int(min(max(math.ceil(back), 1), SHIP_MAX_AGE_MIN))


def run_capture(args, timeout):
    """(код возврата, вывод); код None — команду не удалось запустить вовсе (нет программы, истёк срок)."""
    try:
        res = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                             encoding="utf-8", errors="replace", timeout=timeout)
    except (OSError, subprocess.SubprocessError) as err:
        return None, str(err)
    return res.returncode, res.stdout or ""


def first_line(text, limit=200):
    for line in str(text or "").splitlines():
        if line.strip():
            return short(line.strip(), limit)
    return ""


def failure_text(code, out, what):
    return first_line(out) or ("%s не выполнилась (код %s)" % (what, code))


def group_container_lines(rows):
    """Строки журнала контейнера [(время, текст)] → записи [(время первой строки, время последней, уровень, текст)].

    Evolution печатает событие строкой-заголовком «[Evolution API] … LOG [Контекст] [тип] значение». Если значение —
    объект, его многострочный дамп (util.inspect) идёт либо прямо в строке заголовка и следующих (режим без цвета),
    либо отдельными строками после заголовка и заканчивается пустой строкой (цветной режим, по умолчанию). Оба вида
    проверены на настоящем выводе кода Evolution 2.3.7 (fixtures/evolution-logger-2.3.7.json).

    В дампе вебхука лежит сообщение пациента целиком, поэтому к предупреждению и ошибке дамп прикладываем (там
    причина и стек), а у остальных уровней оставляем только заголовок — до слова «[object]»."""
    groups = []
    cur = None
    for ns, raw in rows:
        text = ANSI_RE.sub("", raw).rstrip()
        head = EVO_HEADER_RE.match(text)
        if head:
            title = " ".join(text[:head.end()].split())  # цветные коды после удаления оставляют россыпь пробелов
            inline = text[head.end():].strip()  # без цвета дамп начинается уже здесь
            cur = {"ns": ns, "last": ns, "level": EVO_LEVELS[head.group(1)],
                   "lines": [title + (" " + inline if inline else "")],
                   "dump": head.group(2) == "object", "open": inline in ("", "{", "["), "extra": 0, "title": title}
            groups.append(cur)
            continue
        if not text.strip():
            if cur is not None:
                cur["open"] = False  # пустая строка закрывает дамп
            continue
        # Строка «{"…» — это pino-JSON от Baileys, а не часть дампа (дамп печатает ключи без кавычек).
        pino = text.startswith('{"')
        # Строки одного вывода идут подряд с разницей в микросекунды; пауза в секунду — уже другой вывод.
        near = cur is not None and ns - cur["last"] <= SHIP_FRAGMENT_GAP_NS
        if cur is not None and cur["open"] and near and not pino and (cur["dump"] or text[0] in " \t"):
            cur["last"] = ns
            if len(cur["lines"]) <= SHIP_DUMP_LINES:
                cur["lines"].append(text)
            else:
                cur["extra"] += 1
            if cur["dump"] and text in ("}", "]"):
                cur["open"] = False  # закрывающая скобка верхнего уровня стоит в первой колонке
            continue
        if not pino and (text[0] in " \t})]" or text in ("{", "[") or text.startswith(("{ ", "[ "))):
            # Обрывок дампа без заголовка. Сразу за записью — это её продолжение (содержимое у обычных записей
            # не отправляется), а без неё окно началось с середины чьего-то дампа: отдельной записью он не станет.
            if near:
                cur["last"] = ns
                if len(cur["lines"]) <= SHIP_DUMP_LINES:
                    cur["lines"].append(text)
                else:
                    cur["extra"] += 1
            continue
        # Вывод без заголовка Evolution (например, «CACHE: {» с отступами ниже): если строка открывает объект,
        # это такой же дамп — содержимое прикладывается только к предупреждению и ошибке.
        cur = {"ns": ns, "last": ns, "level": infer_level(text), "lines": [text],
               "dump": text.rstrip().endswith(("{", "[")), "open": True, "extra": 0, "title": text, "foreign": True}
        groups.append(cur)
    out = []
    for g in groups:
        if g["dump"] and g["level"] not in ("warn", "error"):
            lines = [g["title"]]
            if g.get("foreign") and (len(g["lines"]) > 1 or g["extra"]):
                lines = [g["title"].rstrip() + " … " + ("}" if g["title"].rstrip().endswith("{") else "]")]
        else:
            lines = g["lines"] + (["… (ещё строк: %d)" % g["extra"]] if g["extra"] else [])
        out.append((g["ns"], g["last"], g["level"], "\n".join(lines)))
    return out


def collect_container_logs(cfg, ss, stream, t, secrets, synth):
    since = format_ns(stream.ns) if stream.ns else "%dm" % window_minutes(stream, t, ss.backfill_min)
    args = ["docker", "logs", "--timestamps", "--since", since, "--tail", str(SHIP_DOCKER_TAIL), cfg.container]
    code, out = run_capture(args, 90)
    if code != 0:
        raise ShipError(failure_text(code, out, "docker logs"))
    rows = []
    for line in out.splitlines():
        parsed = parse_docker_line(line)
        if parsed:
            rows.append(parsed)
        elif rows:
            rows.append((rows[-1][0], line))  # продолжение без своей метки времени
    if len(rows) >= SHIP_DOCKER_TAIL:
        synth.append(("warn", "журнал контейнера: за один проход набралось %d строк и больше — самые старые "
                              "могли быть пропущены" % SHIP_DOCKER_TAIL))
    settled = to_ns(t) - SHIP_SETTLE_SEC * 10 ** 9
    entries = []
    for ns, last, level, text in group_container_lines(rows):
        if last > settled:
            continue  # запись могла быть недописана — заберём при следующем запуске
        entry = make_entry(ns, "gateway", level, text, "docker", secrets)
        if stream.is_new(ns, entry.key):
            entries.append(entry)
    return entries


def describe_event(ev):
    """Событие docker → (уровень, текст) или None, если оно нам не интересно."""
    action = str(ev.get("Action") or ev.get("status") or "")
    code = str(((ev.get("Actor") or {}).get("Attributes") or {}).get("exitCode", ""))
    if action == "die":
        if code == "0":
            return "info", "контейнер остановился (код выхода 0)"
        if code == "143":
            return "info", "контейнер остановлен сигналом TERM (код 143): обычная остановка или перезапуск"
        if code == "137":
            return "error", "контейнер убит (код 137): принудительная остановка или нехватка памяти"
        return "error", "контейнер завершился с ошибкой (код выхода %s)" % (code or "?")
    if action == "oom":
        return "error", "контейнер остановлен из-за нехватки памяти (OOM)"
    if action == "start":
        return "info", "контейнер запущен"
    if action == "restart":
        return "info", "контейнер перезапущен"
    return None


def collect_events(cfg, ss, stream, t, secrets, synth):
    until = int(t)
    since = stream.ns // 10 ** 9 if stream.ns else until - window_minutes(stream, t, ss.backfill_min) * 60
    args = ["docker", "events", "--since", str(min(since, until)), "--until", str(until),
            "--filter", "type=container", "--filter", "container=" + cfg.container,
            "--filter", "event=die", "--filter", "event=oom", "--filter", "event=start", "--filter", "event=restart",
            "--format", "{{json .}}"]
    code, out = run_capture(args, 30)
    if code != 0:
        raise ShipError(failure_text(code, out, "docker events"))
    entries = []
    for line in out.splitlines():
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        described = describe_event(ev) if isinstance(ev, dict) else None
        if not described:
            continue
        ns = ev.get("timeNano")
        if not isinstance(ns, int) or ns <= 0:
            ns = ev.get("time") * 10 ** 9 if isinstance(ev.get("time"), int) else 0
        if ns <= 0:
            continue
        entry = make_entry(ns, "gateway", described[0], described[1], "events", secrets)
        if stream.is_new(ns, entry.key):
            entries.append(entry)
    return entries


def parse_journal(out):
    """Вывод journalctl -o json → [(время нс, текст, приоритет или None, запись)]."""
    rows = []
    for line in out.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            rec = json.loads(line)
            ns = int(rec["__REALTIME_TIMESTAMP"]) * 1000
        except (ValueError, KeyError, TypeError):
            continue
        msg = rec.get("MESSAGE")
        if isinstance(msg, list):  # journald отдаёт массив байтов, если в тексте есть неподходящие символы
            try:
                msg = bytes(msg).decode("utf-8", "replace")
            except (TypeError, ValueError):
                continue
        if not isinstance(msg, str) or not msg.strip():
            continue
        try:
            priority = int(rec.get("PRIORITY"))
        except (TypeError, ValueError):
            priority = None
        rows.append((ns, msg, priority, rec))
    return rows


def read_journal(args, t, stream, ss, what):
    mins = window_minutes(stream, t, ss.backfill_min)
    code, out = run_capture(["journalctl"] + args + ["--since", "-%dmin" % mins, "-o", "json", "--no-pager", "-q"], 30)
    if code != 0:
        raise ShipError(failure_text(code, out, what))
    return parse_journal(out)


def collect_journal(cfg, ss, stream, t, secrets, synth):
    unit = ss.guard_unit if ss.guard_unit.endswith(".service") else ss.guard_unit + ".service"
    entries = []
    for ns, msg, priority, rec in read_journal(["-u", ss.guard_unit], t, stream, ss, "journalctl"):
        own = rec.get("_SYSTEMD_UNIT") == unit
        if not own and not (priority is not None and priority <= 4):
            continue  # служебные «Starting/Finished» systemd каждые 5 минут — шум; сбои юнита берём
        text = GUARD_STAMP_RE.sub("", msg, count=1) if own else msg
        entry = make_entry(ns, "guard", guard_level(text, priority), text, "journal", secrets)
        if stream.is_new(ns, entry.key):
            entries.append(entry)
    return entries


def collect_kernel(cfg, ss, stream, t, secrets, synth):
    entries = []
    for ns, msg, _priority, _rec in read_journal(["-k"], t, stream, ss, "journalctl -k"):
        if not OOM_RE.search(msg):
            continue
        entry = make_entry(ns, "guard", "error", "ядро: " + msg, "kernel", secrets)
        if stream.is_new(ns, entry.key):
            entries.append(entry)
    return entries


def collect_memory(cfg, ss, cur, t, secrets):
    """Раз в LOG_SHIP_MEM_MINUTES — одна строка о памяти: по ней видно, подходит ли машина к OOM."""
    if ss.mem_minutes <= 0:
        return []
    last = cur.get("mem_at")
    if isinstance(last, (int, float)) and t - last < ss.mem_minutes * 60 - 30:
        return []
    cur["mem_at"] = t
    mem = read_meminfo()
    if not mem:
        return []
    avail, total, swap = mem.get("MemAvailable"), mem.get("MemTotal"), mem.get("SwapTotal", 0)
    parts = ["память: доступно %s из %s МБ" % (avail if avail is not None else "?", total if total is not None else "?")]
    parts.append("swap занято %s из %s МБ" % (max(swap - mem.get("SwapFree", swap), 0), swap) if swap else "swap нет")
    code, out = run_capture(["docker", "stats", "--no-stream", "--format", "{{.MemUsage}}", cfg.container], 30)
    if code == 0 and first_line(out):
        parts.append("контейнер: " + first_line(out))
    level = "warn" if isinstance(avail, int) and avail < 100 else "info"
    return [make_entry(to_ns(t), "guard", level, "; ".join(parts), None, secrets)]


def take_lock(path):
    """(файл-замок, 'ok') | (None, 'busy') | (None, текст ошибки). Замок снимается закрытием файла."""
    try:
        import fcntl
    except ImportError:  # не POSIX: замка нет, но и таймер там не запускают
        return None, "ok"
    try:
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        handle = open(path, "a")
    except OSError as err:
        return None, str(err)
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        return None, "busy"
    return handle, "ok"


def load_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def write_json_atomic(path, data):
    try:
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(tmp, path)
        return True
    except OSError as err:
        log("не удалось записать %s: %s", path, err)
        return False


def payload_line(entry):
    return {"t": format_ns(entry.ns), "s": entry.source, "m": entry.msg, "l": entry.level}


def make_chunks(timeline, indexes, max_lines):
    """Индексы записей → пачки не больше max_lines строк и SHIP_CHUNK_BYTES байт."""
    chunks, current, size = [], [], 0
    for i in indexes:
        item = len(json.dumps(payload_line(timeline[i]))) + 2
        if current and (len(current) >= max_lines or size + item > SHIP_CHUNK_BYTES):
            chunks.append(current)
            current, size = [], 0
        current.append(i)
        size += item
    if current:
        chunks.append(current)
    return chunks


def classify_reply(status, data):
    """Ответ сайта → ('ok' | 'retry' | 'fatal', пояснение). retry — повторим при следующем запуске, fatal — нужна правка."""
    if status == 200 and isinstance(data, dict) and data.get("ok") is True:
        return "ok", ""
    if status == 0:
        return "retry", "сайт недоступен: %s" % short(data, 120)
    if status == 200:
        return "retry", "неожиданный ответ сайта: %s" % short(data, 120)
    err = data.get("error") if isinstance(data, dict) else None
    if status == 401:
        return "fatal", "сайт не принял ключ: LOG_INGEST_SECRET здесь и на сайте должен совпадать"
    if status == 503 and err == "disabled":
        return "fatal", "на сайте приём журнала выключен: задай LOG_INGEST_SECRET (не короче 16 символов) в настройках сайта"
    if status == 403:
        return "fatal", "доступ запрещён (403): проверь адрес; «error code: 1010» в ответе — защита перед сайтом " \
                        "отсекает запросы скрипта"
    if status == 404:
        return "fatal", "адрес не найден (404): проверь LOG_INGEST_URL и что на сайте уже стоит версия с журналами"
    if status in (400, 405, 413):
        return "fatal", "сайт отклонил запрос (%s %s); адрес должен быть https://, редирект превращает POST в GET" \
                        % (status, err or "")
    return "retry", "сайт ответил %s %s" % (status, short(data, 120))


def post_chunk(cfg, ss, items, dropped):
    body = {"host": ss.host, "lines": items}
    if dropped:
        body["dropped"] = dropped
    headers = {"Authorization": "Bearer " + cfg.log_secret, "User-Agent": "evolution-guard/ship-logs"}
    status, data = http_json("POST", ss.url, body, headers, SHIP_POST_TIMEOUT)
    return classify_reply(status, data)


def show_dry_run(ss, timeline, sendable, dropped, skipped, errors):
    counts = {}
    for i in sendable:
        counts[timeline[i].source] = counts.get(timeline[i].source, 0) + 1
    log("[dry-run] к отправке: %d (%s); выше лимита %d пропущено: %d; ниже уровня «%s»: %d",
        len(sendable), ", ".join("%s %d" % kv for kv in sorted(counts.items())) or "ничего", ss.max_lines,
        dropped, ss.min_level, skipped)
    for name in SHIP_STREAMS:
        if name in errors:
            log("[dry-run] источник «%s» не читается: %s", SHIP_TITLES[name], errors[name])
    for i in sendable[-10:]:
        e = timeline[i]
        print("  %s [%s] [%s] %s" % (format_ns(e.ns), e.source, e.level.upper(), short(e.msg.split("\n")[0], 160)))
    log("[dry-run] на сайт ничего не отправлено, курсор не тронут")
    return 1 if errors else 0


def cmd_ship_logs(cfg, api, args):
    dry = args.dry_run
    try:
        ss = ship_settings(cfg)
    except ValueError as err:
        log("ошибка в настройках отправки журнала: %s", err)
        return 2
    missing = []
    if not ss.url:
        missing.append("LOG_INGEST_URL (или WEBHOOK_URL: адрес сайта берётся из него)")
    if not cfg.log_secret:
        missing.append("LOG_INGEST_SECRET")
    if missing:
        log("в настройках не заполнено: %s", ", ".join(missing))
        if not dry:
            return 2
    if ss.url.lower().startswith("http://") and urlsplit(ss.url).hostname not in ("localhost", "127.0.0.1", "::1"):
        log("⚠ LOG_INGEST_URL без https: ключ пойдёт по сети открытым текстом")
    lock = None
    if not dry:
        lock, state = take_lock(ss.cursor_file + ".lock")
        if state == "busy":
            log("предыдущая отправка ещё идёт — пропускаю этот запуск")
            return 0
        if state != "ok":
            log("не удалось создать замок рядом с курсором (%s): %s", ss.cursor_file, state)
            return 3
    try:
        return ship_logs_run(cfg, ss, dry)
    finally:
        if lock is not None:
            lock.close()


def ship_logs_run(cfg, ss, dry):
    t = now()
    cur = load_json(ss.cursor_file)
    if not dry and not write_json_atomic(ss.cursor_file, cur):
        log("курсор не записывается (%s): без него строки пошли бы повторно, ничего не отправляю", ss.cursor_file)
        return 3
    saved = cur.get("streams") if isinstance(cur.get("streams"), dict) else {}
    streams = dict((name, Stream(saved.get(name))) for name in SHIP_STREAMS)
    secrets = [s for s in (cfg.apikey, cfg.instance_token, cfg.tg_token, cfg.log_secret) if s and len(s) >= 8]

    collectors = (("docker", collect_container_logs), ("events", collect_events),
                  ("journal", collect_journal), ("kernel", collect_kernel))
    entries, synth, errors = [], [], {}
    for name, collect in collectors:
        try:
            entries.extend(collect(cfg, ss, streams[name], t, secrets, synth))
        except ShipError as err:
            errors[name] = str(err)
        except Exception as err:  # ошибка в разборе одного источника не должна останавливать остальные
            log("внутренняя ошибка при чтении «%s»:\n%s", SHIP_TITLES[name], traceback.format_exc().rstrip())
            errors[name] = "внутренняя ошибка: %s" % err

    before = cur.get("failing") if isinstance(cur.get("failing"), dict) else {}
    for name, _collect in collectors:
        if name in errors and name not in before:
            synth.append(("warn", "отправка журнала: «%s» не читается — %s" % (SHIP_TITLES[name], errors[name])))
        elif name not in errors and name in before:
            synth.append(("info", "отправка журнала: «%s» снова читается" % SHIP_TITLES[name]))
    entries.extend(collect_memory(cfg, ss, cur, t, secrets))
    for level, text in synth:
        entries.append(make_entry(to_ns(t), "guard", level, text, None, secrets))

    timeline = sorted(entries, key=lambda e: e.ns)
    floor = SHIP_RANK[ss.min_level]
    sendable = [i for i, e in enumerate(timeline) if SHIP_RANK[e.level] >= floor]
    skipped = len(timeline) - len(sendable)
    dropped = max(len(sendable) - ss.max_lines, 0)
    if dropped:
        sendable = sendable[dropped:]  # остаются самые свежие; о пропуске скажет предупреждение на сайте
    if dry:
        return show_dry_run(ss, timeline, sendable, dropped, skipped, errors)

    def commit(start, stop):
        for e in timeline[start:stop]:
            if e.stream in streams:
                streams[e.stream].advance(e.ns, e.key)
        return stop

    pos, sent = 0, 0  # timeline[:pos] уже учтено в курсорах
    outcome, reason = "ok", ""
    for n, chunk in enumerate(make_chunks(timeline, sendable, ss.chunk_lines)):
        outcome, reason = post_chunk(cfg, ss, [payload_line(timeline[i]) for i in chunk], dropped if n == 0 else 0)
        if outcome != "ok":
            break
        sent += len(chunk)
        pos = commit(pos, chunk[-1] + 1)  # вместе с отправленным учитываем отфильтрованное и пропущенное до него
    else:
        pos = commit(pos, len(timeline))

    cur["streams"] = dict((name, streams[name].dump()) for name in SHIP_STREAMS)
    if outcome == "ok":
        cur["failing"] = dict((name, errors[name][:200]) for name in errors)
        cur.pop("fail_since", None)
    else:
        cur["failing"] = before  # записи об этом не дошли — расскажем при следующей отправке
        cur["fail_since"] = cur.get("fail_since") or t
        if t - cur["fail_since"] >= SHIP_FAIL_ALERT_SEC:
            alert_once(cfg, cur, "logs_failing",
                       "⚠️ Сторож: журнал уже %d мин не доходит до сайта — %s. Работе Evolution это не мешает, "
                       "но смотреть журналы на сайте пока нельзя." % ((t - cur["fail_since"]) // 60, reason))
    write_json_atomic(ss.cursor_file, cur)

    if outcome == "ok":
        if sent or dropped:
            log("отправлено строк: %d%s", sent, (", пропущено из-за лимита за один раз: %d" % dropped) if dropped else "")
        return 0
    log("журнал не отправлен: %s. Курсор дальше подтверждённого не двигаю — повторю при следующем запуске", reason)
    return 2 if outcome == "fatal" else 1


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
    sub.add_parser("ship-logs", parents=[common], help="отправить новые строки журнала на сайт (раздел «Журналы»)")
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
               "purge": cmd_purge, "rebuild": cmd_rebuild, "ship-logs": cmd_ship_logs}[args.cmd]
    return handler(cfg, api, args)


if __name__ == "__main__":
    sys.exit(main())
