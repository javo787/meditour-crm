#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Тесты guard.py на эмуляции Evolution API 2.3.7.

Эмуляция повторяет поведение, прочитанное в исходниках 2.3.7, а не догадки:
  * delete у open/connecting-инстанса сначала делает logout; на мёртвом сокете он падает —
    ответ 400 «[object Object]», и удаление прерывается;
  * create с занятым именем → 403;
  * findMessages отдаёт свежие записи первыми и не умеет фильтровать fromMe=false;
  * рестарт контейнера оживляет сессии и (по сообщениям об ошибках) может сбросить вебхук.

Запуск:  cd ops/evolution && python3 -m unittest -v test_guard
"""
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

try:
    import fcntl
except ImportError:  # не POSIX
    fcntl = None

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import guard  # noqa: E402

GLOBAL_KEY = "GLOBALKEY"
WEBHOOK_URL = "https://crm.example/api/whatsapp-webhook"
NUMBER = "992005507777"
T0 = datetime(2026, 11, 28, 9, 0, tzinfo=timezone.utc).timestamp()  # 14:00 по Душанбе — рабочее время


def msg(hours_ago, base=T0, from_me=False, jid="992001112233@s.whatsapp.net"):
    return {"key": {"id": "X", "fromMe": from_me, "remoteJid": jid},
            "messageTimestamp": int(base - hours_ago * 3600)}


def good_webhook():
    return {"enabled": True, "url": WEBHOOK_URL, "events": ["MESSAGES_UPSERT"],
            "webhookByEvents": False, "webhookBase64": False, "headers": None}


class Fake:
    """Состояние эмулируемого Evolution."""

    def __init__(self):
        self.reset()

    def reset(self):
        self.instances = {}
        self.live = {}
        self.dead = set()               # сокет мёртв: logout (а значит и delete) падает
        self.revive_after = {}          # после рестарта: сколько попыток delete ещё упадёт («connecting»)
        self.restart_delete_failures = 0
        self.open_after = {}            # имя -> через сколько опросов состояния станет open (ввод кода)
        self.gone_after_fetches = {}    # очистка БД идёт после ответа API — запись видна ещё некоторое время
        self.webhooks = {}
        self.records = {}
        self.calls = []
        self.telegram = []
        self.created = None
        self.wipe_webhooks_on_restart = True
        self.ingest_posts = []          # что прислал ship-logs: {"auth", "agent", "body"}
        self.ingest_script = []         # ответы приёмника по очереди [(код, тело)]; пусто — всегда успех

    def add(self, name, live="open", number=NUMBER, token="TOK", contacts=0, messages=0, status=None, reason=None):
        self.instances[name] = {
            "id": "id-" + name, "name": name, "connectionStatus": status or live or "close",
            "ownerJid": (number + "@s.whatsapp.net") if number else None, "number": None, "token": token,
            "disconnectionReasonCode": reason, "_count": {"Message": messages, "Contact": contacts, "Chat": 0},
        }
        self.live[name] = live

    def on_docker_restart(self):
        for name in self.instances:
            self.live[name] = "open"
            if name in self.dead:
                self.revive_after[name] = self.restart_delete_failures
        if self.wipe_webhooks_on_restart:
            self.webhooks.clear()

    def delete(self, name):
        if name not in self.instances:
            return 404, {"status": 404, "error": "Not Found", "response": {"message": ["не существует"]}}
        if self.live.get(name) in ("open", "connecting") and name in self.dead:
            left = self.revive_after.get(name)
            if left is None or left > 0:
                if left is not None:
                    self.revive_after[name] = left - 1
                return 400, {"status": 400, "error": "Bad Request", "response": {"message": ["[object Object]"]}}
        self.gone_after_fetches[name] = 1
        self.live.pop(name, None)
        self.dead.discard(name)
        self.revive_after.pop(name, None)
        return 200, {"status": "SUCCESS", "error": False, "response": {"message": "Instance deleted"}}

    def create(self, body):
        name = body["instanceName"]
        if name in self.instances:
            return 403, {"status": 403, "error": "Forbidden", "response": {"message": ['This name "%s" is already in use.' % name]}}
        self.created = body
        self.add(name, live="connecting", number=None, token=body.get("token") or "RANDOM", status="connecting")
        wh = body.get("webhook")
        if wh:
            self.webhooks[name] = {"enabled": True, "url": wh["url"], "events": wh["events"],
                                   "webhookByEvents": wh.get("byEvents", False),
                                   "webhookBase64": wh.get("base64", False), "headers": wh.get("headers")}
        self.open_after[name] = 3
        return 201, {"instance": {"instanceName": name}, "hash": self.instances[name]["token"],
                     "qrcode": {"pairingCode": "ABCD1234", "code": "2@xyz", "count": 1}}


FAKE = Fake()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, obj):
        raw = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def handle_any(self, method):
        f = FAKE
        path = self.path.split("?")[0]
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length)) if length else None
        f.calls.append((method, path, body))
        if path == "/api/logs-ingest" and method == "POST":  # приём журнала на сайте: своя авторизация, не apikey
            f.ingest_posts.append({"auth": self.headers.get("Authorization"), "agent": self.headers.get("User-Agent"),
                                   "body": body})
            if f.ingest_script:
                status, obj = f.ingest_script.pop(0)
                return self.reply(status, obj)
            lines = (body or {}).get("lines") or []
            return self.reply(200, {"ok": True, "accepted": len(lines), "rejected": 0})
        if path.startswith("/bot"):
            f.telegram.append(body)
            return self.reply(200, {"ok": True})
        if path == "/":
            return self.reply(200, {"status": 200, "message": "Welcome to the Evolution API, it is working!", "version": "2.3.7"})
        if self.headers.get("apikey") != GLOBAL_KEY:
            return self.reply(401, {"status": 401, "error": "Unauthorized"})
        parts = [p for p in path.split("/") if p]
        if method == "GET" and path == "/instance/fetchInstances":
            rows = []
            for name, row in list(f.instances.items()):
                if name in f.gone_after_fetches:
                    if f.gone_after_fetches[name] <= 0:
                        del f.instances[name]
                        del f.gone_after_fetches[name]
                        continue
                    f.gone_after_fetches[name] -= 1
                rows.append(row)
            return self.reply(200, rows)
        if len(parts) == 3 and parts[0] == "instance" and parts[1] == "connectionState" and method == "GET":
            name = parts[2].replace("%20", " ")
            if name not in f.instances:
                return self.reply(404, {"status": 404, "error": "Not Found"})
            if name in f.open_after:
                f.open_after[name] -= 1
                if f.open_after[name] <= 0:
                    del f.open_after[name]
                    f.live[name] = "open"
                    f.instances[name]["ownerJid"] = NUMBER + "@s.whatsapp.net"
                    f.instances[name]["connectionStatus"] = "open"
            inst = {"instanceName": name}
            if f.live.get(name):
                inst["state"] = f.live[name]
            return self.reply(200, {"instance": inst})
        if len(parts) == 3 and parts[:2] == ["instance", "delete"] and method == "DELETE":
            status, data = f.delete(parts[2].replace("%20", " "))
            return self.reply(status, data)
        if path == "/instance/create" and method == "POST":
            status, data = f.create(body)
            return self.reply(status, data)
        if len(parts) == 3 and parts[:2] == ["instance", "connect"] and method == "GET":
            return self.reply(200, {"pairingCode": "ABCD1234", "code": "2@xyz", "count": 2})
        if len(parts) == 3 and parts[:2] == ["webhook", "find"] and method == "GET":
            return self.reply(200, f.webhooks.get(parts[2]))
        if len(parts) == 3 and parts[:2] == ["webhook", "set"] and method == "POST":
            wh = (body or {}).get("webhook") or {}
            if "enabled" not in wh or "url" not in wh or not isinstance(wh.get("events"), list):
                return self.reply(400, {"status": 400, "error": "Bad Request"})
            f.webhooks[parts[2]] = {"enabled": wh["enabled"], "url": wh["url"], "events": wh["events"],
                                    "webhookByEvents": wh.get("byEvents", False),
                                    "webhookBase64": wh.get("base64", False), "headers": wh.get("headers")}
            return self.reply(201, f.webhooks[parts[2]])
        if len(parts) == 3 and parts[:2] == ["chat", "findMessages"] and method == "POST":
            records = f.records.get(parts[2], [])[: int((body or {}).get("offset") or 50)]
            return self.reply(200, {"messages": {"total": len(records), "pages": 1, "currentPage": 1, "records": records}})
        return self.reply(404, {"status": 404, "error": "no route", "path": path})

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")

    def do_DELETE(self):
        self.handle_any("DELETE")


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        FAKE.reset()
        self.T = T0
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state_file = os.path.join(tmp.name, "state.json")
        self.env_file = os.path.join(tmp.name, "guard.env")
        self.base_url = "http://127.0.0.1:%d" % self.port
        self.env = {
            "EVO_URL": self.base_url, "EVO_APIKEY": GLOBAL_KEY, "EVO_INSTANCE": "Meditur",
            "EVO_INSTANCE_TOKEN": "FIXEDTOKEN", "EVO_NUMBER": NUMBER, "WEBHOOK_URL": WEBHOOK_URL,
            "TELEGRAM_BOT_TOKEN": "TG", "TELEGRAM_CHAT_ID": "111,222", "TELEGRAM_API_BASE": self.base_url,
            "STATE_FILE": self.state_file,
        }
        self.write_env()
        self.docker_calls = []
        self.docker_rc = 0
        clean = {k: v for k, v in os.environ.items() if k not in guard.KNOWN_KEYS}
        for patcher in (
            mock.patch.dict(os.environ, clean, clear=True),
            mock.patch.object(guard, "now", lambda: self.T),
            mock.patch.object(guard, "sleep", lambda s: None),
            mock.patch.object(guard.subprocess, "run", side_effect=self.fake_run),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def fake_run(self, args, **kwargs):
        self.docker_calls.append(list(args))
        if self.docker_rc == 0 and args[:2] == ["docker", "restart"]:
            FAKE.on_docker_restart()
        return subprocess.CompletedProcess(args, self.docker_rc, "", "boom" if self.docker_rc else "")

    def write_env(self, **override):
        env = dict(self.env)
        env.update(override)
        with open(self.env_file, "w", encoding="utf-8") as f:
            for key, value in env.items():
                if value is not None:
                    f.write("%s=%s\n" % (key, value))

    def run_cmd(self, *argv):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = guard.main(["--env-file", self.env_file] + list(argv))
        return code, buf.getvalue()

    def calls_to(self, path):
        return [c for c in FAKE.calls if c[1] == path]

    def state(self):
        with open(self.state_file, encoding="utf-8") as f:
            return json.load(f)

    def telegram_texts(self):
        return [m["text"] for m in FAKE.telegram]


class CheckTests(Base):
    def working(self, **kw):
        FAKE.add("Meditur", **kw)
        FAKE.webhooks["Meditur"] = good_webhook()
        FAKE.records["Meditur"] = [msg(0.2)]

    def test_healthy_does_nothing(self):
        self.working()
        code, out = self.run_cmd("check")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.docker_calls, [])
        self.assertEqual(FAKE.telegram, [])
        changes = [c for c in FAKE.calls if c[0] in ("POST", "DELETE") and c[1] != "/chat/findMessages/Meditur"]
        self.assertEqual(changes, [])
        self.assertEqual(self.state()["bad_streak"], 0)

    def test_repairs_wrong_webhook_and_keeps_extras(self):
        self.working()
        FAKE.webhooks["Meditur"] = {"enabled": True, "url": "https://old.example/hook", "events": ["CONNECTION_UPDATE"],
                                    "webhookByEvents": True, "webhookBase64": True, "headers": {"x-a": "1"}}
        self.run_cmd("check")
        sets = self.calls_to("/webhook/set/Meditur")
        self.assertEqual(len(sets), 1)
        wh = sets[0][2]["webhook"]
        self.assertTrue(wh["enabled"])
        self.assertEqual(wh["url"], WEBHOOK_URL)
        self.assertFalse(wh["byEvents"])
        self.assertTrue(wh["base64"], "прежнее значение base64 должно сохраниться")
        self.assertEqual(wh["events"], ["CONNECTION_UPDATE", "MESSAGES_UPSERT"])
        self.assertEqual(wh["headers"], {"x-a": "1"})
        self.assertEqual(self.docker_calls, [])
        self.assertEqual(len(FAKE.telegram), 2, "оповещение уходит каждому из двух получателей")

    def test_sets_webhook_when_missing(self):
        self.working()
        FAKE.webhooks.clear()
        self.run_cmd("check")
        self.assertEqual(len(self.calls_to("/webhook/set/Meditur")), 1)
        self.assertEqual(FAKE.webhooks["Meditur"]["events"], ["MESSAGES_UPSERT"])

    def test_closed_restarts_only_on_second_tick_and_restores_wiped_webhook(self):
        self.working(live="close", status="close")
        code, _ = self.run_cmd("check")
        self.assertEqual(code, 1)
        self.assertEqual(self.docker_calls, [], "одна неудачная проверка — ещё не повод для рестарта")
        self.run_cmd("check")
        self.assertEqual(self.docker_calls, [["docker", "restart", "evolution_api"]])
        self.assertEqual(FAKE.live["Meditur"], "open")
        self.assertEqual(FAKE.webhooks["Meditur"]["url"], WEBHOOK_URL, "рестарт стёр вебхук — сторож обязан вернуть")
        st = self.state()
        self.assertEqual(st["last_restart"], T0)
        self.assertEqual(st["bad_streak"], 0)
        self.assertTrue(any("✅" in t for t in self.telegram_texts()))

    def test_stale_inbound_restarts_then_respects_quiet_window_and_cooldown(self):
        self.working()
        FAKE.records["Meditur"] = [msg(5)]  # последнее входящее 5 часов назад
        self.run_cmd("check")
        self.assertEqual(len(self.docker_calls), 1)

        self.T = T0 + 300  # после рестарта сессии даётся новое окно ожидания
        self.run_cmd("check")
        self.assertEqual(len(self.docker_calls), 1)

        self.T = T0 + 5 * 3600  # снова тихо >4 ч, но кулдаун (6 ч) не истёк
        self.run_cmd("check")
        self.assertEqual(len(self.docker_calls), 1)
        warned = [t for t in self.telegram_texts() if "повторно не делаю" in t]
        self.assertEqual(len(warned), 2, "одно предупреждение двум получателям")
        self.run_cmd("check")
        self.assertEqual(len([t for t in self.telegram_texts() if "повторно не делаю" in t]), 2, "не спамим")

        self.T = T0 + 7 * 3600  # кулдаун истёк → второй рестарт
        self.run_cmd("check")
        self.assertEqual(len(self.docker_calls), 2)

    def test_silence_outside_work_hours_is_ignored(self):
        night = datetime(2026, 11, 27, 22, 0, tzinfo=timezone.utc).timestamp()  # 03:00 по Душанбе
        self.T = night
        self.working()
        FAKE.records["Meditur"] = [msg(10, base=night)]
        code, out = self.run_cmd("check")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.docker_calls, [])
        self.assertIn("вне рабочих часов", out)

    def test_groups_status_and_own_messages_do_not_count_as_activity(self):
        self.working()
        FAKE.records["Meditur"] = [
            msg(0.02, jid="120363000000@g.us"),
            msg(0.03, jid="status@broadcast"),
            msg(0.05, from_me=True),
            msg(6),  # единственное настоящее входящее — 6 часов назад
        ]
        self.run_cmd("check")
        self.assertEqual(len(self.docker_calls), 1)

    def test_no_inbound_found_is_unknown_not_stale(self):
        self.working()
        FAKE.records["Meditur"] = [msg(0.1, from_me=True), msg(9, from_me=True)]
        code, out = self.run_cmd("check")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.docker_calls, [])
        self.assertIn("не определено", out)

    def test_unknown_instance_alerts_once_without_restart(self):
        FAKE.add("Other")
        self.run_cmd("check")
        self.run_cmd("check")
        self.assertEqual(self.docker_calls, [])
        self.assertEqual(len([t for t in self.telegram_texts() if "не найден" in t]), 2)  # 1 сообщение × 2 получателя

    def test_api_down_counts_then_restarts_and_reports_when_it_does_not_return(self):
        self.write_env(EVO_URL="http://127.0.0.1:1")
        self.run_cmd("check")
        self.assertEqual(self.docker_calls, [])
        self.run_cmd("check")
        self.assertEqual(self.docker_calls, [["docker", "restart", "evolution_api"]])
        self.assertTrue(any("API не поднялся" in t for t in self.telegram_texts()))

    def test_unwritable_state_dir_blocks_all_actions(self):
        blocker = os.path.join(os.path.dirname(self.state_file), "blocker")
        open(blocker, "w").close()
        self.write_env(STATE_FILE=os.path.join(blocker, "sub", "state.json"))
        self.working(live="close", status="close")
        for _ in range(3):
            code, _ = self.run_cmd("check")
            self.assertEqual(code, 3)
        self.assertEqual(self.docker_calls, [], "без сохранённого кулдауна рестартовать нельзя — будет петля")

    def test_logged_out_device_is_not_restarted_but_escalated(self):
        self.working(live="close", status="close", reason=401)
        for _ in range(4):
            self.run_cmd("check")
        self.assertEqual(self.docker_calls, [], "после 401 рестарт бесполезен")
        warned = [t for t in self.telegram_texts() if "разлогинил" in t and "rebuild" in t]
        self.assertEqual(len(warned), 2, "одно предупреждение двум получателям, без спама")

    def test_auto_restart_off_only_warns(self):
        self.write_env(AUTO_RESTART="0")
        self.working(live="close", status="close")
        self.run_cmd("check")
        self.run_cmd("check")
        self.assertEqual(self.docker_calls, [])
        self.assertTrue(any("docker restart evolution_api" in t for t in self.telegram_texts()))

    def test_failed_docker_restart_is_reported(self):
        self.docker_rc = 1
        self.working(live="close", status="close")
        self.run_cmd("check")
        self.run_cmd("check")
        self.assertTrue(any("docker restart не удался" in t for t in self.telegram_texts()))


class HealAndWebhookTests(Base):
    def test_dry_run_heal_touches_nothing(self):
        FAKE.add("Meditur", live="close", status="close")
        code, out = self.run_cmd("heal", "--dry-run")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.docker_calls, [])
        self.assertEqual(FAKE.telegram, [])
        self.assertFalse(os.path.exists(self.state_file))

    def test_dry_run_flag_works_before_and_after_subcommand(self):
        FAKE.add("Meditur", live="close", status="close")
        self.run_cmd("--dry-run", "heal")
        self.run_cmd("heal", "--dry-run")
        self.assertEqual(self.docker_calls, [])

    def test_heal_force_ignores_cooldown(self):
        FAKE.add("Meditur")
        self.run_cmd("heal")
        self.assertEqual(len(self.docker_calls), 1)
        self.run_cmd("heal")
        self.assertEqual(len(self.docker_calls), 1, "кулдаун")
        self.run_cmd("heal", "--force")
        self.assertEqual(len(self.docker_calls), 2)

    def test_webhook_command_fixes_then_reports_ok(self):
        FAKE.add("Meditur")
        code, out = self.run_cmd("webhook")
        self.assertEqual(code, 0)
        self.assertIn("исправлен", out)
        code, out = self.run_cmd("webhook")
        self.assertIn("уже в порядке", out)

    def test_missing_apikey_is_reported(self):
        self.write_env(EVO_APIKEY=None)
        code, out = self.run_cmd("check")
        self.assertEqual(code, 2)
        self.assertIn("EVO_APIKEY", out)


class StatusTests(Base):
    def test_flags_duplicates_and_stays_read_only(self):
        FAKE.add("Meditur", contacts=715, messages=2537)
        FAKE.add("MediturV2", contacts=980, messages=5237)
        FAKE.add("MediturV3", contacts=897, messages=6343)
        FAKE.add("Torgo", live="close", number="992877750009", contacts=93, messages=11, status="close", reason=401)
        FAKE.add("Javokhir Nuridinov", live=None, number=None, status="close")
        FAKE.webhooks["MediturV3"] = {"enabled": True, "url": "https://old.example", "events": [],
                                      "webhookByEvents": False, "webhookBase64": False, "headers": None}
        FAKE.records["MediturV3"] = [msg(1.5)]
        self.write_env(EVO_INSTANCE="MediturV3")
        code, out = self.run_cmd("status")
        self.assertEqual(code, 0, out)
        lines = {line.split()[0]: line for line in out.splitlines() if line.startswith(("Meditur", "Torgo", "Javokhir"))}
        self.assertIn("РАБОЧИЙ", lines["MediturV3"])
        self.assertIn("ДУБЛЬ", lines["Meditur"])
        self.assertIn("ДУБЛЬ", lines["MediturV2"])
        self.assertIn("отключён", lines["Torgo"])
        self.assertIn("другой URL", out)
        self.assertIn("1.5 ч назад", out)
        mutating = [c for c in FAKE.calls if c[0] == "DELETE" or (c[0] == "POST" and c[1] != "/chat/findMessages/MediturV3")]
        self.assertEqual(mutating, [], "status не должен ничего менять — даже чинить вебхук")

    def test_reports_missing_working_instance(self):
        FAKE.add("Other")
        code, out = self.run_cmd("status")
        self.assertEqual(code, 1)
        self.assertIn("не найден", out)


class PurgeTests(Base):
    def test_refuses_working_instance_without_flag(self):
        FAKE.add("Meditur")
        code, _ = self.run_cmd("purge", "Meditur", "--yes")
        self.assertEqual(code, 2)
        self.assertEqual([c for c in FAKE.calls if c[0] == "DELETE"], [])

    def test_requires_yes(self):
        FAKE.add("MediturV2")
        code, out = self.run_cmd("purge", "MediturV2")
        self.assertEqual(code, 2)
        self.assertIn("--yes", out)
        self.assertEqual([c for c in FAKE.calls if c[0] == "DELETE"], [])

    def test_removes_healthy_instance_without_restart(self):
        FAKE.add("MediturV2")
        code, out = self.run_cmd("purge", "MediturV2", "--yes")
        self.assertEqual(code, 0, out)
        self.assertNotIn("MediturV2", FAKE.instances)
        self.assertEqual(self.docker_calls, [])

    def test_missing_instance_is_not_an_error(self):
        code, out = self.run_cmd("purge", "Ghost", "--yes")
        self.assertEqual(code, 0, out)

    def test_dead_instance_explains_options_and_does_not_restart_by_itself(self):
        FAKE.add("MediturV2")
        FAKE.dead.add("MediturV2")
        code, out = self.run_cmd("purge", "MediturV2", "--yes")
        self.assertEqual(code, 1)
        self.assertEqual(self.docker_calls, [])
        self.assertIn("--restart-ok", out)
        self.assertIn("[object Object]", out)
        self.assertIn("MediturV2", FAKE.instances)

    def test_dead_instance_is_removed_after_container_restart(self):
        FAKE.add("MediturV2")
        FAKE.add("MediturV3")
        FAKE.dead.add("MediturV2")
        code, out = self.run_cmd("purge", "MediturV2", "--yes", "--restart-ok")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.docker_calls, [["docker", "restart", "evolution_api"]])
        self.assertNotIn("MediturV2", FAKE.instances)
        self.assertIn("MediturV3", FAKE.instances, "соседний инстанс не трогаем")

    def test_after_restart_the_working_instance_gets_its_webhook_back(self):
        FAKE.add("MediturV2")
        FAKE.add("MediturV3")
        FAKE.dead.add("MediturV2")
        FAKE.webhooks["MediturV3"] = good_webhook()
        self.write_env(EVO_INSTANCE="MediturV3")
        code, out = self.run_cmd("purge", "MediturV2", "--yes", "--restart-ok")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.docker_calls, [["docker", "restart", "evolution_api"]])
        # рестарт стёр вебхук рабочего инстанса (как в сообщениях об ошибках) — purge обязан его вернуть
        self.assertEqual(FAKE.webhooks["MediturV3"]["url"], WEBHOOK_URL)
        self.assertIn("восстановлен", out)

    def test_retries_delete_while_revived_session_is_still_connecting(self):
        FAKE.restart_delete_failures = 2
        FAKE.add("MediturV2")
        FAKE.dead.add("MediturV2")
        code, out = self.run_cmd("purge", "MediturV2", "--yes", "--restart-ok")
        self.assertEqual(code, 0, out)
        self.assertEqual(len([c for c in FAKE.calls if c[0] == "DELETE"]), 4)  # 1 до рестарта + 2 неудачи + 1 успех

    def test_dry_run_deletes_nothing(self):
        FAKE.add("MediturV2")
        code, _ = self.run_cmd("purge", "MediturV2", "--dry-run")
        self.assertEqual(code, 0)
        self.assertIn("MediturV2", FAKE.instances)
        self.assertEqual([c for c in FAKE.calls if c[0] == "DELETE"], [])


class RebuildTests(Base):
    def test_recreates_same_name_with_fixed_token_webhook_and_pairing_code(self):
        FAKE.add("Meditur")                # старый, «зомби»
        FAKE.dead.add("Meditur")
        FAKE.add("MediturV3")
        code, out = self.run_cmd("rebuild", "--yes", "--restart-ok")
        self.assertEqual(code, 0, out)
        body = FAKE.created
        self.assertEqual(body["instanceName"], "Meditur")
        self.assertEqual(body["token"], "FIXEDTOKEN")
        self.assertEqual(body["integration"], "WHATSAPP-BAILEYS")
        self.assertEqual(body["number"], NUMBER)
        self.assertTrue(body["groupsIgnore"])
        self.assertEqual(body["webhook"], {"url": WEBHOOK_URL, "byEvents": False, "base64": False,
                                           "events": ["MESSAGES_UPSERT"]})
        self.assertEqual(FAKE.instances["Meditur"]["token"], "FIXEDTOKEN")
        self.assertEqual(FAKE.live["Meditur"], "open")
        self.assertIn("ABCD-1234", out)
        self.assertIn("MediturV3", FAKE.instances, "другие инстансы не трогаем")
        self.assertIn("EVOLUTION_API_KEY", out)

    def test_without_existing_instance_just_creates(self):
        code, out = self.run_cmd("rebuild", "--yes")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.docker_calls, [])
        self.assertIn("Meditur", FAKE.instances)

    def test_needs_yes_and_complete_settings(self):
        code, _ = self.run_cmd("rebuild")
        self.assertEqual(code, 2)
        self.assertIsNone(FAKE.created)
        self.write_env(EVO_INSTANCE_TOKEN=None)
        code, out = self.run_cmd("rebuild", "--yes")
        self.assertEqual(code, 2)
        self.assertIn("EVO_INSTANCE_TOKEN", out)
        self.assertIsNone(FAKE.created)

    def test_stops_if_old_instance_cannot_be_removed(self):
        FAKE.add("Meditur")
        FAKE.dead.add("Meditur")
        code, _ = self.run_cmd("rebuild", "--yes")  # без --restart-ok
        self.assertEqual(code, 1)
        self.assertIsNone(FAKE.created, "нельзя создавать новый, пока старый с тем же именем не удалён")
        self.assertIn("Meditur", FAKE.instances)

    def test_dry_run_creates_nothing(self):
        FAKE.add("Meditur")
        code, _ = self.run_cmd("rebuild", "--dry-run")
        self.assertEqual(code, 0)
        self.assertIsNone(FAKE.created)
        self.assertIn("Meditur", FAKE.instances)


class HelperTests(unittest.TestCase):
    def test_jid_number(self):
        self.assertEqual(guard.jid_number("992005507777:12@s.whatsapp.net"), "992005507777")
        self.assertEqual(guard.jid_number(None), "")

    def test_work_hours_use_local_offset(self):
        cfg = guard.Config({"WORK_HOURS": "10-22", "TZ_OFFSET_HOURS": "5"})
        at = lambda h: datetime(2026, 11, 28, h, 0, tzinfo=timezone.utc).timestamp()  # noqa: E731
        self.assertTrue(guard.in_work_hours(at(5), cfg))    # 10:00
        self.assertFalse(guard.in_work_hours(at(4), cfg))   # 09:00
        self.assertTrue(guard.in_work_hours(at(16), cfg))   # 21:00
        self.assertFalse(guard.in_work_hours(at(17), cfg))  # 22:00

    def test_env_file_parsing(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False, encoding="utf-8") as f:
            f.write("# комментарий\nA=1\nB='two words'\nC = \"3\"\n\nbroken line\n")
        self.addCleanup(os.unlink, f.name)
        self.assertEqual(guard.load_env_file(f.name), {"A": "1", "B": "two words", "C": "3"})
        self.assertEqual(guard.load_env_file(f.name + ".missing"), {})


class MillisecondTests(Base):
    def test_millisecond_timestamps_are_understood(self):
        FAKE.add("Meditur")
        FAKE.records["Meditur"] = [{"key": {"fromMe": False, "remoteJid": "992001112233@s.whatsapp.net"},
                                    "messageTimestamp": int((T0 - 3600) * 1000)}]
        api = guard.Api(guard.Config({"EVO_URL": self.base_url, "EVO_APIKEY": GLOBAL_KEY}))
        self.assertAlmostEqual(guard.last_inbound_ts(api, "Meditur"), T0 - 3600, delta=1)



# ───────────────────────────── отправка журнала на сайт (ship-logs) ─────────────────────────────

INGEST_SECRET = "ingest-secret-0123456789abcdef"
SHIP_T = datetime(2026, 11, 30, 10, 5, tzinfo=timezone.utc).timestamp()  # 10:05:00 UTC
FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures")


def at(clock):
    """'03:10.5' → время 30.11.2026 10:03:10.5 UTC в наносекундах."""
    sec, _, frac = clock.partition(".")
    minute, second = (int(x) for x in sec.split(":"))
    whole = int(datetime(2026, 11, 30, 10, minute, second, tzinfo=timezone.utc).timestamp())
    return whole * 10 ** 9 + int((frac or "0").ljust(9, "0"))


def dline(clock, text):
    """Строка вывода `docker logs --timestamps`."""
    sec, _, frac = clock.partition(".")
    return "2026-11-30T10:%s.%sZ %s" % (sec, (frac or "0").ljust(9, "0"), text)


def evo(level, ctx, text, typeof="string"):
    """Строка журнала Evolution без цвета (формат сверен с исходником 2.3.7, см. fixtures/)."""
    return "[Evolution API] [Meditur] 1 - Mon Nov 30 2026 10:00:00   %s  [%s] [%s] %s" % (level, ctx, typeof, text)


def jline(clock, msg, unit="evolution-guard.service", priority="6", **extra):
    """Строка вывода `journalctl -o json`."""
    rec = {"__REALTIME_TIMESTAMP": str(at(clock) // 1000), "MESSAGE": msg, "PRIORITY": priority}
    if unit:
        rec["_SYSTEMD_UNIT"] = unit
    rec.update(extra)
    return json.dumps(rec, ensure_ascii=False)


def ev_json(clock, action, code=None):
    """Строка вывода `docker events --format '{{json .}}'`."""
    ns = at(clock)
    attrs = {"name": "evolution_api"}
    if code is not None:
        attrs["exitCode"] = str(code)
    return json.dumps({"status": action, "Type": "container", "Action": action, "scope": "local",
                       "Actor": {"ID": "abc", "Attributes": attrs}, "time": ns // 10 ** 9, "timeNano": ns})


def tail_word(line):
    return line["m"].split()[-1]


class ShipBase(Base):
    def setUp(self):
        super().setUp()
        self.T = SHIP_T
        self.cursor_file = os.path.join(os.path.dirname(self.state_file), "logs-cursor.json")
        self.set_env(LOG_INGEST_URL=self.base_url + "/api/logs-ingest", LOG_INGEST_SECRET=INGEST_SECRET,
                     LOG_SHIP_HOST="evo-vm", LOG_SHIP_MEM_MINUTES="0", LOG_CURSOR_FILE=self.cursor_file)
        self.cmds = []
        self.out = {"docker logs": "", "docker events": "", "docker stats": "400MiB / 969MiB",
                    "journalctl": "", "journalctl -k": ""}
        self.broken = set()
        patcher = mock.patch.object(guard.subprocess, "run", side_effect=self.ship_run)
        patcher.start()
        self.addCleanup(patcher.stop)

    def set_env(self, **kv):
        self.env.update(kv)
        self.write_env()

    def ship_run(self, args, **kwargs):
        self.cmds.append((list(args), kwargs))
        if args[:2] == ["docker", "logs"]:
            key = "docker logs"
        elif args[:2] == ["docker", "events"]:
            key = "docker events"
        elif args[:2] == ["docker", "stats"]:
            key = "docker stats"
        elif args[0] == "journalctl":
            key = "journalctl -k" if "-k" in args else "journalctl"
        else:
            return self.fake_run(args, **kwargs)
        if key in self.broken:
            return subprocess.CompletedProcess(args, 1, "Error: %s сломан\n" % key, None)
        return subprocess.CompletedProcess(args, 0, self.out[key], None)

    def ship(self, *extra):
        return self.run_cmd(*(list(extra) + ["ship-logs"]))

    def command(self, key, nth=0):
        found = [a for a, _kw in self.cmds if (" ".join(a[:2]) == key or (key == "journalctl" and a[0] == key and "-k" not in a))]
        return found[nth]

    def posted(self):
        return [line for post in FAKE.ingest_posts for line in post["body"]["lines"]]

    def cursor(self):
        with open(self.cursor_file, encoding="utf-8") as f:
            return json.load(f)

    def fixture_lines(self, mode, minute=3):
        with open(os.path.join(FIXTURES, "evolution-logger-2.3.7.json"), encoding="utf-8") as f:
            lines = json.load(f)[mode]
        return [dline("%02d:%02d" % (minute, 10 + i), line) for i, line in enumerate(lines)]


class ShipDeliveryTests(ShipBase):
    def test_first_run_sends_new_lines_with_key_and_saves_the_cursor(self):
        self.out["docker logs"] = "\n".join([
            dline("03:10.123456789", evo("INFO", "Boot", "Phone number: 992000000000")),
            dline("03:11", evo("WARN", "Conn", "Connection state: close")),
            dline("03:12", evo("ERROR", "Webhook", "boom")),
        ])
        code, out = self.ship()
        self.assertEqual(code, 0, out)
        self.assertEqual(len(FAKE.ingest_posts), 1)
        post = FAKE.ingest_posts[0]
        self.assertEqual(post["auth"], "Bearer " + INGEST_SECRET)
        self.assertEqual(post["agent"], "evolution-guard/ship-logs")
        self.assertEqual(post["body"]["host"], "evo-vm")
        self.assertNotIn("dropped", post["body"])
        self.assertEqual([(l["s"], l["l"], l["t"]) for l in post["body"]["lines"]], [
            ("gateway", "info", "2026-11-30T10:03:10.123456789Z"),
            ("gateway", "warn", "2026-11-30T10:03:11.000000000Z"),
            ("gateway", "error", "2026-11-30T10:03:12.000000000Z"),
        ])
        self.assertIn("Connection state: close", post["body"]["lines"][1]["m"])
        self.assertEqual(self.cursor()["streams"]["docker"]["ns"], at("03:12"))
        self.assertIn("отправлено строк: 3", out)

    def test_first_run_asks_for_fifteen_minutes_then_continues_from_the_cursor(self):
        self.out["docker logs"] = dline("03:10.5", evo("INFO", "A", "x"))
        self.ship()
        first = self.command("docker logs", 0)
        self.assertEqual(first[first.index("--since") + 1], "15m")
        self.assertEqual(first[-1], "evolution_api")
        self.assertEqual(first[:3], ["docker", "logs", "--timestamps"])
        self.ship()
        second = self.command("docker logs", 1)
        self.assertEqual(second[second.index("--since") + 1], "2026-11-30T10:03:10.500000000Z")

    def test_external_commands_are_read_as_utf8_with_replacement_and_a_timeout(self):
        self.out["docker logs"] = dline("03:10", evo("INFO", "A", "x"))
        self.ship()
        for _args, kwargs in self.cmds:
            self.assertEqual(kwargs.get("encoding"), "utf-8")
            self.assertEqual(kwargs.get("errors"), "replace")
            self.assertTrue(kwargs.get("timeout"))

    def test_nothing_new_means_no_request_and_no_output(self):
        self.out["docker logs"] = dline("03:10", evo("INFO", "A", "one"))
        self.ship()
        code, out = self.ship()
        self.assertEqual(code, 0)
        self.assertEqual(len(FAKE.ingest_posts), 1)
        self.assertEqual(out.strip(), "")

    def test_only_lines_after_the_cursor_are_sent(self):
        a = dline("03:10", evo("INFO", "A", "one"))
        b = dline("03:20", evo("INFO", "A", "two"))
        self.out["docker logs"] = a
        self.ship()
        self.out["docker logs"] = a + "\n" + b  # окно docker начинается с самой курсорной строки — она придёт снова
        self.ship()
        self.assertEqual([tail_word(l) for l in self.posted()], ["one", "two"])

    def test_failed_delivery_keeps_the_cursor_and_the_next_run_resends(self):
        self.out["docker logs"] = "\n".join([dline("03:10", evo("INFO", "A", "one")), dline("03:11", evo("INFO", "A", "two"))])
        FAKE.ingest_script = [(502, "Bad Gateway")]
        code, out = self.ship()
        self.assertEqual(code, 1, out)
        self.assertIn("журнал не отправлен", out)
        self.assertEqual(self.cursor()["streams"]["docker"]["ns"], 0)
        code, out = self.ship()
        self.assertEqual(code, 0, out)
        self.assertEqual([tail_word(l) for l in FAKE.ingest_posts[-1]["body"]["lines"]], ["one", "two"])
        self.assertEqual(self.cursor()["streams"]["docker"]["ns"], at("03:11"))

    def test_permanent_errors_are_reported_as_problems_to_fix(self):
        self.out["docker logs"] = dline("03:10", evo("INFO", "A", "x"))
        cases = [((401, {"error": "unauthorized"}), "LOG_INGEST_SECRET"),
                 ((503, {"error": "disabled"}), "приём журнала выключен"),
                 ((404, "Not Found"), "LOG_INGEST_URL"),
                 ((403, "error code: 1010"), "доступ запрещён"),
                 ((413, {"error": "too_large"}), "отклонил")]
        for reply, text in cases:
            FAKE.ingest_script = [reply]
            code, out = self.ship()
            self.assertEqual(code, 2, (reply, out))
            self.assertIn(text, out)
            self.assertEqual(self.cursor()["streams"]["docker"]["ns"], 0)

    def test_temporary_errors_are_retried_later(self):
        self.out["docker logs"] = dline("03:10", evo("INFO", "A", "x"))
        for reply in [(503, "Service Unavailable"), (503, {"error": "other"}), (429, {}),
                      (500, {"error": "storage_failed"}), (200, "<html>waking up</html>"), (200, {"ok": False})]:
            FAKE.ingest_script = [reply]
            code, out = self.ship()
            self.assertEqual(code, 1, (reply, out))
        self.assertEqual(self.cursor()["streams"]["docker"]["ns"], 0)

    def test_unreachable_site_is_a_temporary_error(self):
        self.out["docker logs"] = dline("03:10", evo("INFO", "A", "x"))
        self.set_env(LOG_INGEST_URL="http://127.0.0.1:1/api/logs-ingest")
        code, out = self.ship()
        self.assertEqual(code, 1, out)
        self.assertIn("сайт недоступен", out)

    def test_chunks_are_acknowledged_one_by_one(self):
        self.out["docker logs"] = "\n".join(dline("03:%02d" % i, evo("INFO", "A", "line%d" % i)) for i in range(10, 15))
        self.set_env(LOG_SHIP_CHUNK_LINES="2")
        FAKE.ingest_script = [(200, {"ok": True}), (500, {"error": "storage_failed"})]
        code, _out = self.ship()
        self.assertEqual(code, 1)
        self.assertEqual([len(p["body"]["lines"]) for p in FAKE.ingest_posts], [2, 2])
        self.assertEqual(self.cursor()["streams"]["docker"]["ns"], at("03:11"))  # подтверждена только первая пачка
        FAKE.ingest_posts.clear()
        code, _out = self.ship()
        self.assertEqual(code, 0)
        self.assertEqual([len(p["body"]["lines"]) for p in FAKE.ingest_posts], [2, 1])
        self.assertEqual([tail_word(l) for l in self.posted()], ["line12", "line13", "line14"])

    def test_a_chunk_is_also_limited_by_size(self):
        big = "я" * 3000  # в JSON с \u-кодами это ~18 КБ на запись
        self.out["docker logs"] = "\n".join(dline("03:%02d" % i, evo("INFO", "A", big + str(i))) for i in range(10, 50))
        with mock.patch.object(guard, "SHIP_CHUNK_BYTES", 100000):
            code, out = self.ship()
        self.assertEqual(code, 0, out)
        sizes = [len(p["body"]["lines"]) for p in FAKE.ingest_posts]
        self.assertEqual(sum(sizes), 40)
        self.assertGreater(len(sizes), 1)
        for post in FAKE.ingest_posts:
            self.assertLess(len(json.dumps(post["body"])), 100000 + 20000)

    def test_overflow_sends_the_newest_lines_and_reports_what_was_skipped(self):
        self.out["docker logs"] = "\n".join(dline("03:%02d" % i, evo("INFO", "A", "line%d" % i)) for i in range(10, 16))
        self.set_env(LOG_SHIP_MAX_LINES="4")
        code, out = self.ship()
        self.assertEqual(code, 0, out)
        body = FAKE.ingest_posts[0]["body"]
        self.assertEqual([tail_word(l) for l in body["lines"]], ["line12", "line13", "line14", "line15"])
        self.assertEqual(body["dropped"], 2)
        self.assertIn("пропущено", out)
        self.assertEqual(self.cursor()["streams"]["docker"]["ns"], at("03:15"))
        FAKE.ingest_posts.clear()
        self.ship()
        self.assertEqual(FAKE.ingest_posts, [])

    def test_lines_below_the_level_are_skipped_but_not_re_read_forever(self):
        self.set_env(LOG_SHIP_MIN_LEVEL="warn")
        self.out["docker logs"] = "\n".join([dline("03:10", evo("INFO", "A", "quiet")), dline("03:11", evo("DEBUG", "A", "noise"))])
        code, out = self.ship()
        self.assertEqual(code, 0, out)
        self.assertEqual(FAKE.ingest_posts, [])
        self.assertEqual(self.cursor()["streams"]["docker"]["ns"], at("03:11"))
        self.out["docker logs"] += "\n" + dline("03:12", evo("WARN", "A", "loud"))
        self.ship()
        self.assertEqual([tail_word(l) for l in self.posted()], ["loud"])

    def test_lines_with_the_same_timestamp_are_neither_lost_nor_duplicated(self):
        a = dline("03:10.5", evo("INFO", "A", "first"))
        b = dline("03:10.5", evo("INFO", "A", "second"))  # тот же момент
        c = dline("03:11", evo("INFO", "A", "third"))
        self.out["docker logs"] = "\n".join([a, b, c])
        self.set_env(LOG_SHIP_CHUNK_LINES="1")
        FAKE.ingest_script = [(200, {"ok": True}), (500, {"error": "storage_failed"})]
        self.ship()  # ушла только первая; вторая с тем же временем — нет
        state = self.cursor()["streams"]["docker"]
        self.assertEqual(state["ns"], at("03:10.5"))
        self.assertEqual(len(state["seen"]), 1)
        FAKE.ingest_posts.clear()
        self.ship()
        self.assertEqual([tail_word(l) for l in self.posted()], ["second", "third"])

    def test_the_freshest_seconds_wait_for_the_next_run(self):
        self.out["docker logs"] = "\n".join([dline("04:50", evo("INFO", "A", "old")), dline("04:59", evo("INFO", "A", "fresh"))])
        self.ship()
        self.assertEqual([tail_word(l) for l in self.posted()], ["old"])
        self.T += 10
        self.ship()
        self.assertEqual([tail_word(l) for l in self.posted()], ["old", "fresh"])

    @unittest.skipUnless(fcntl, "замок есть только на POSIX")
    def test_a_second_run_does_not_overlap_with_a_running_one(self):
        self.out["docker logs"] = dline("03:10", evo("INFO", "A", "x"))
        with open(self.cursor_file + ".lock", "a") as holder:
            fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)
            code, out = self.ship()
        self.assertEqual(code, 0, out)
        self.assertIn("ещё идёт", out)
        self.assertEqual((FAKE.ingest_posts, self.cmds), ([], []))
        code, out = self.ship()  # замок снят — работает как обычно
        self.assertEqual(len(FAKE.ingest_posts), 1)

    def test_unwritable_cursor_stops_before_sending_anything(self):
        blocker = os.path.join(os.path.dirname(self.state_file), "not-a-dir")
        with open(blocker, "w", encoding="utf-8") as f:
            f.write("x")
        self.set_env(LOG_CURSOR_FILE=os.path.join(blocker, "logs-cursor.json"))
        self.out["docker logs"] = dline("03:10", evo("INFO", "A", "x"))
        code, out = self.ship()
        self.assertEqual(code, 3, out)
        self.assertEqual(FAKE.ingest_posts, [])

    def test_telegram_alert_once_after_half_an_hour_of_failures(self):
        self.out["docker logs"] = dline("03:10", evo("INFO", "A", "x"))
        FAKE.ingest_script = [(502, "Bad Gateway")] * 20
        self.ship()
        self.T += 29 * 60
        self.ship()
        self.assertEqual(FAKE.telegram, [])
        self.T += 2 * 60
        self.ship()
        self.assertEqual(len(FAKE.telegram), 2)  # два получателя в TELEGRAM_CHAT_ID
        self.assertIn("не доходит до сайта", FAKE.telegram[0]["text"])
        self.T += 5 * 60
        self.ship()
        self.assertEqual(len(FAKE.telegram), 2)  # не чаще раза за COOLDOWN_HOURS
        FAKE.ingest_script.clear()
        self.assertEqual(self.ship()[0], 0)
        self.assertNotIn("fail_since", self.cursor())


class ShipContentTests(ShipBase):
    def test_webhook_dumps_stay_home_for_info_but_errors_keep_their_cause(self):
        for mode in ("color", "plain"):
            FAKE.ingest_posts.clear()
            if os.path.exists(self.cursor_file):
                os.unlink(self.cursor_file)
            self.out["docker logs"] = "\n".join(self.fixture_lines(mode))
            code, out = self.ship()
            self.assertEqual(code, 0, (mode, out))
            sent = self.posted()
            blob = json.dumps(sent, ensure_ascii=False)
            for private in ("ПАЦИЕНТ ПИШЕТ СЕКРЕТНОЕ", "Имя Пациента", "992001112233", "TOKEN123456789"):
                self.assertNotIn(private, blob, mode)
            self.assertNotIn("\x1b", blob, mode)
            self.assertEqual([l["l"] for l in sent], ["info", "info", "error", "warn", "error"], mode)  # DEBUG отфильтрован
            self.assertTrue(sent[1]["m"].endswith("LOG [WebhookController] [object]"), (mode, sent[1]["m"]))
            self.assertIn("ECONNREFUSED", sent[2]["m"])
            self.assertIn("at TCPConnectWrap.afterConnect", sent[2]["m"])  # стек приложен
            self.assertTrue(sent[2]["m"].startswith("[Evolution API] [Meditur]"), mode)
            self.assertEqual(json.loads(sent[4]["m"])["msg"], "baileys boom")  # pino-строка Baileys отдельной записью

    def test_secrets_of_this_machine_are_struck_out_before_sending(self):
        self.out["docker logs"] = dline("03:10", evo("INFO", "A", "key %s token %s ingest %s tg %s" % (
            GLOBAL_KEY, "FIXEDTOKEN", INGEST_SECRET, "TG")))
        self.ship()
        text = self.posted()[0]["m"]
        for secret in (GLOBAL_KEY, "FIXEDTOKEN", INGEST_SECRET):
            self.assertNotIn(secret, text)
        self.assertEqual(text.count("[скрыто]"), 3)
        self.assertIn("tg TG", text)  # короче 8 символов не вычёркиваем: так сломались бы обычные слова

    def test_multiline_errors_become_one_record_and_long_lines_are_cut(self):
        self.out["docker logs"] = "\n".join([
            dline("03:10", "Error: crash"),
            dline("03:10.1", "    at foo (/app/a.js:1:1)"),
            dline("03:10.2", "    at bar (/app/b.js:2:2)"),
            dline("03:11", "x" * 6000),
        ])
        self.ship()
        first, second = self.posted()
        self.assertEqual((first["l"], first["m"]), ("error", "Error: crash\n    at foo (/app/a.js:1:1)\n    at bar (/app/b.js:2:2)"))
        self.assertEqual(len(second["m"]), 4000)
        self.assertTrue(second["m"].endswith("…"))

    def test_a_long_dump_is_cut_with_a_note(self):
        dump = [dline("03:10", evo("ERROR", "A", "{", "object"))]  # без цвета дамп начинается прямо в строке заголовка
        dump += [dline("03:10.%d" % (i + 1), "  key%d: %d," % (i, i)) for i in range(100)]
        dump += [dline("03:11", "}")]
        self.out["docker logs"] = "\n".join(dump)
        self.ship()
        text = self.posted()[0]["m"]
        self.assertLessEqual(text.count("\n"), 42)
        self.assertIn("ещё строк:", text)

    def test_container_events_become_gateway_lines(self):
        self.out["docker events"] = "\n".join([
            ev_json("04:00", "start"), ev_json("04:10", "die", 137), ev_json("04:11", "oom"), ev_json("04:20", "die", 0),
            ev_json("04:21", "exec_die"), ev_json("04:30", "die", 143), ev_json("04:40", "restart"), "oops",
        ])
        code, out = self.ship()
        self.assertEqual(code, 0, out)
        rows = [(l["s"], l["l"], l["t"][11:19]) for l in self.posted()]
        self.assertEqual(rows, [("gateway", "info", "10:04:00"), ("gateway", "error", "10:04:10"),
                                ("gateway", "error", "10:04:11"), ("gateway", "info", "10:04:20"),
                                ("gateway", "info", "10:04:30"), ("gateway", "info", "10:04:40")])
        self.assertIn("убит (код 137)", self.posted()[1]["m"])
        self.assertIn("нехватки памяти", self.posted()[2]["m"])
        args = self.command("docker events")
        self.assertEqual(args[args.index("--since") + 1], str(int(SHIP_T) - 15 * 60))
        self.assertEqual(args[args.index("--until") + 1], str(int(SHIP_T)))
        self.assertIn("container=evolution_api", args)
        self.assertEqual(self.cursor()["streams"]["events"]["ns"], at("04:40") + 0)

    def test_guard_journal_lines_get_levels_and_lose_the_timestamp_prefix(self):
        self.out["journalctl"] = "\n".join([
            jline("04:00", "2026-11-30 10:04:00  связь: состояние «close» (1 из 2 подряд)"),
            jline("04:01", "2026-11-30 10:04:01  🔴 Сторож: что-то серьёзное"),
            jline("04:02", "2026-11-30 10:04:02  ⚠ вебхук: нет событий"),
            jline("04:03", "Traceback (most recent call last):", priority="3"),
            jline("04:04", "Starting Evolution API guard...", unit="init.scope", UNIT="evolution-guard.service"),
            jline("04:05", "evolution-guard.service: Failed with result 'exit-code'.", unit="init.scope", priority="3"),
            "-- No entries --", "not json", "{broken",
        ])
        code, out = self.ship()
        self.assertEqual(code, 0, out)
        self.assertEqual([(l["s"], l["l"], l["m"]) for l in self.posted()], [
            ("guard", "info", "связь: состояние «close» (1 из 2 подряд)"),
            ("guard", "error", "🔴 Сторож: что-то серьёзное"),
            ("guard", "warn", "⚠ вебхук: нет событий"),
            ("guard", "error", "Traceback (most recent call last):"),
            ("guard", "error", "evolution-guard.service: Failed with result 'exit-code'."),
        ])
        args = self.command("journalctl")
        self.assertEqual(args[:3], ["journalctl", "-u", "evolution-guard"])
        self.assertEqual(args[args.index("--since") + 1], "-15min")

    def test_binary_journal_messages_are_decoded(self):
        rec = {"__REALTIME_TIMESTAMP": str(at("04:00") // 1000), "PRIORITY": "6", "_SYSTEMD_UNIT": "evolution-guard.service",
               "MESSAGE": list("привет".encode("utf-8")) + [255]}
        self.out["journalctl"] = json.dumps(rec)
        self.ship()
        self.assertTrue(self.posted()[0]["m"].startswith("привет"))

    def test_kernel_oom_messages_are_shipped_and_everything_else_is_not(self):
        self.out["journalctl -k"] = "\n".join([
            jline("04:00", "Out of memory: Killed process 4242 (node) total-vm:1000kB", unit=None, priority="2"),
            jline("04:01", "eth0: link up", unit=None),
            jline("04:02", "oom-kill:constraint=CONSTRAINT_NONE,task=node,pid=4242,uid=0", unit=None),
        ])
        code, out = self.ship()
        self.assertEqual(code, 0, out)
        rows = self.posted()
        self.assertEqual([(l["s"], l["l"]) for l in rows], [("guard", "error"), ("guard", "error")])
        self.assertEqual(rows[0]["m"], "ядро: Out of memory: Killed process 4242 (node) total-vm:1000kB")
        self.assertTrue(rows[1]["m"].startswith("ядро: oom-kill:constraint=CONSTRAINT_NONE"))
        kernel = self.command("journalctl -k")
        self.assertEqual(kernel[:2], ["journalctl", "-k"])
        self.assertEqual(kernel[kernel.index("--since") + 1], "-15min")
        self.assertNotIn("-k", self.command("journalctl"))

    def test_memory_line_every_ten_minutes(self):
        self.set_env(LOG_SHIP_MEM_MINUTES="10")
        mem = {"MemTotal": 969, "MemAvailable": 210, "SwapTotal": 2047, "SwapFree": 1900}
        with mock.patch.object(guard, "read_meminfo", return_value=mem):
            self.ship()
            line = self.posted()[0]
            self.assertEqual((line["s"], line["l"], line["t"]), ("guard", "info", "2026-11-30T10:05:00.000000000Z"))
            for part in ("доступно 210 из 969 МБ", "swap занято 147 из 2047 МБ", "контейнер: 400MiB / 969MiB"):
                self.assertIn(part, line["m"])
            n = len(FAKE.ingest_posts)
            self.T += 60
            self.ship()
            self.assertEqual(len(FAKE.ingest_posts), n)  # рано
            self.T += 540
            self.ship()
            self.assertEqual(len(FAKE.ingest_posts), n + 1)
            mem["MemAvailable"] = 60
            self.T += 600
            self.ship()
            self.assertEqual(FAKE.ingest_posts[-1]["body"]["lines"][0]["l"], "warn")

    def test_a_broken_source_does_not_stop_the_others_and_is_reported_once(self):
        self.out["journalctl"] = jline("04:00", "2026-11-30 10:04:00  ok: open")
        self.broken.add("docker logs")
        code, out = self.ship()
        self.assertEqual(code, 0, out)
        texts = [l["m"] for l in self.posted()]
        self.assertIn("ok: open", texts)
        warn = [l for l in self.posted() if "журнал контейнера" in l["m"]]
        self.assertEqual([(l["s"], l["l"]) for l in warn], [("guard", "warn")])
        self.assertIn("сломан", warn[0]["m"])
        FAKE.ingest_posts.clear()
        self.ship()  # источник всё ещё сломан — повторно не сообщаем
        self.assertEqual(FAKE.ingest_posts, [])
        self.broken.clear()
        self.out["docker logs"] = dline("04:10", evo("INFO", "A", "back"))
        self.T += 60
        self.ship()
        texts = [l["m"] for l in self.posted()]
        self.assertTrue(any("снова читается" in t for t in texts))
        self.assertTrue(any(t.endswith("back") for t in texts))

    def test_a_bug_in_one_collector_does_not_stop_the_others(self):
        self.out["docker logs"] = dline("03:10", evo("INFO", "A", "still here"))
        with mock.patch.object(guard, "collect_events", side_effect=RuntimeError("баг")):
            code, out = self.ship()
        self.assertEqual(code, 0, out)
        self.assertIn("внутренняя ошибка", out)
        texts = [l["m"] for l in self.posted()]
        self.assertTrue(any(t.endswith("still here") for t in texts))
        self.assertTrue(any("события контейнера" in t and "внутренняя ошибка" in t for t in texts))

    def test_the_tail_limit_is_reported(self):
        self.out["docker logs"] = "\n".join(dline("03:10", evo("INFO", "A", "l%d" % i)) for i in range(5))
        with mock.patch.object(guard, "SHIP_DOCKER_TAIL", 5):
            self.ship()
        self.assertTrue(any("могли быть пропущены" in l["m"] for l in self.posted()))


class ShipContractTests(ShipBase):
    def test_payload_matches_the_fixture_that_the_site_tests_post(self):
        """То же тело (fixtures/ship-payload.json) принимает тест приёмника на стороне сайта: так обе половины
        проверяются друг против друга. Обновить фикстуру после намеренной правки: UPDATE_FIXTURES=1 python3 test_guard.py"""
        self.set_env(LOG_SHIP_MEM_MINUTES="10")
        self.out["docker logs"] = "\n".join(self.fixture_lines("plain"))
        self.out["docker events"] = "\n".join([ev_json("04:00", "start"), ev_json("04:10", "die", 137)])
        self.out["journalctl"] = "\n".join([jline("04:20", "2026-11-30 10:04:20  ⚠ вебхук: нет событий"),
                                            jline("04:21", "Traceback (most recent call last):", priority="3")])
        self.out["journalctl -k"] = jline("04:30", "Out of memory: Killed process 4242 (node)", unit=None, priority="2")
        mem = {"MemTotal": 969, "MemAvailable": 210, "SwapTotal": 2047, "SwapFree": 1900}
        with mock.patch.object(guard, "read_meminfo", return_value=mem):
            code, out = self.ship()
        self.assertEqual(code, 0, out)
        self.assertEqual(len(FAKE.ingest_posts), 1)
        body = FAKE.ingest_posts[0]["body"]
        path = os.path.join(FIXTURES, "ship-payload.json")
        if os.environ.get("UPDATE_FIXTURES"):
            with open(path, "w", encoding="utf-8") as f:
                json.dump(body, f, ensure_ascii=False, indent=1)
                f.write("\n")
        with open(path, encoding="utf-8") as f:
            self.assertEqual(body, json.load(f))


class ShipConfigTests(ShipBase):
    def test_missing_or_wrong_settings_stop_the_run_before_anything_is_read(self):
        cases = [
            ({"LOG_INGEST_SECRET": None}, "LOG_INGEST_SECRET"),
            ({"LOG_SHIP_MIN_LEVEL": "loud"}, "LOG_SHIP_MIN_LEVEL"),
            ({"LOG_SHIP_MAX_LINES": "много"}, "LOG_SHIP_MAX_LINES"),
            ({"LOG_SHIP_CHUNK_LINES": "5000"}, "LOG_SHIP_CHUNK_LINES"),
            ({"LOG_SHIP_MEM_MINUTES": "-1"}, "LOG_SHIP_MEM_MINUTES"),
            ({"LOG_SHIP_GUARD_UNIT": "--vacuum-size=1"}, "LOG_SHIP_GUARD_UNIT"),
            ({"EVO_CONTAINER": "-v"}, "EVO_CONTAINER"),
            ({"LOG_INGEST_URL": "ftp://x/y"}, "LOG_INGEST_URL"),
            ({"LOG_INGEST_URL": None, "WEBHOOK_URL": None}, "LOG_INGEST_URL"),
        ]
        for patch, text in cases:
            base = dict(self.env)
            self.set_env(**patch)
            code, out = self.ship()
            self.assertEqual(code, 2, (patch, out))
            self.assertIn(text, out)
            self.assertEqual((self.cmds, FAKE.ingest_posts), ([], []))
            self.env = base
            self.write_env()

    def test_dry_run_shows_what_would_go_and_changes_nothing(self):
        self.out["docker logs"] = dline("03:10", evo("ERROR", "A", "boom"))
        code, out = self.run_cmd("--dry-run", "ship-logs")
        self.assertEqual(code, 0, out)
        self.assertIn("[dry-run] к отправке: 1", out)
        self.assertIn("boom", out)
        self.assertEqual(FAKE.ingest_posts, [])
        self.assertFalse(os.path.exists(self.cursor_file))

    def test_dry_run_works_before_the_secret_is_set_and_flags_broken_sources(self):
        self.set_env(LOG_INGEST_SECRET=None)
        self.broken.add("journalctl -k")
        code, out = self.run_cmd("--dry-run", "ship-logs")
        self.assertEqual(code, 1, out)
        self.assertIn("LOG_INGEST_SECRET", out)
        self.assertIn("«сообщения ядра» не читается", out)

    def test_site_address_defaults_to_the_one_of_the_webhook(self):
        cfg = guard.Config({"WEBHOOK_URL": "https://crm.example/api/whatsapp-webhook"})
        self.assertEqual(guard.ship_settings(cfg).url, "https://crm.example/api/logs-ingest")
        cfg = guard.Config({"WEBHOOK_URL": "https://crm.example/api/whatsapp-webhook", "LOG_INGEST_URL": "https://other.example/in"})
        self.assertEqual(guard.ship_settings(cfg).url, "https://other.example/in")
        self.assertEqual(guard.ship_settings(guard.Config({})).url, "")
        cfg = guard.Config({"STATE_FILE": "/var/lib/x/state.json"})
        self.assertEqual(guard.ship_settings(cfg).cursor_file, "/var/lib/x/logs-cursor.json")

    def test_a_typo_in_log_settings_does_not_break_the_watchdog(self):
        self.set_env(LOG_SHIP_MAX_LINES="abc", LOG_SHIP_MIN_LEVEL="loud")
        self.T = T0
        FAKE.add("Meditur")
        FAKE.webhooks["Meditur"] = good_webhook()
        FAKE.records["Meditur"] = [msg(0.2)]
        code, out = self.run_cmd("check")
        self.assertEqual(code, 0, out)


class ShipHelperTests(unittest.TestCase):
    def test_docker_timestamps(self):
        parse = guard.parse_docker_line
        self.assertEqual(parse("2026-11-30T10:00:00.123456789Z hello"), (at("00:00.123456789"), "hello"))
        self.assertEqual(parse("2026-11-30T10:00:00Z hello"), (at("00:00"), "hello"))
        self.assertEqual(parse("2026-11-30T10:00:00.5Z x y"), (at("00:00.5"), "x y"))
        self.assertEqual(parse("2026-11-30T15:00:00+05:00 hello"), (at("00:00"), "hello"))
        self.assertEqual(parse("2026-11-30T10:00:00.000000001Z"), (at("00:00.000000001"), ""))
        self.assertIsNone(parse("no timestamp here"))
        self.assertIsNone(parse("2026-13-45T10:00:00Z bad date"))

    def test_nanosecond_formatting_round_trips(self):
        self.assertEqual(guard.format_ns(at("03:10.123456789")), "2026-11-30T10:03:10.123456789Z")
        self.assertEqual(guard.format_ns(at("03:10")), "2026-11-30T10:03:10.000000000Z")
        self.assertEqual(guard.to_ns(1764497000.5), 1764497000 * 10 ** 9 + 500000000)

    def test_levels(self):
        level = guard.infer_level
        self.assertEqual(level('{"level":60,"msg":"x"}'), "error")
        self.assertEqual(level('{"level":40}'), "warn")
        self.assertEqual(level('{"level":30}'), "info")
        self.assertEqual(level('{"level":20}'), "debug")
        self.assertEqual(level('{"level":"warn"}'), "warn")
        self.assertEqual(level("Error: connect ECONNREFUSED"), "error")
        self.assertEqual(level("TypeError: x is not a function"), "error")
        self.assertEqual(level("(node:1) [DEP0040] DeprecationWarning: The `punycode` module is deprecated."), "warn")
        self.assertEqual(level("FATAL: out of space"), "error")
        self.assertEqual(level("trace: something"), "info")  # как на сайте: только заглавные слова
        self.assertEqual(level("Server started"), "info")
        self.assertEqual(guard.guard_level("всё хорошо", 6), "info")
        self.assertEqual(guard.guard_level("⚠ плохо", 6), "warn")
        self.assertEqual(guard.guard_level("🔴 совсем плохо", 6), "error")
        self.assertEqual(guard.guard_level("трассировка", 3), "error")
        self.assertEqual(guard.guard_level("предупреждение systemd", 4), "warn")

    def test_clean_text(self):
        clean = guard.clean_text
        self.assertEqual(clean("\x1b[1m\x1b[31mred\x1b[0m\x00ok\r\n"), "redok\n")
        self.assertEqual(clean("a\tb"), "a\tb")
        self.assertEqual(clean("token=SECRETSECRET1 end", ["SECRETSECRET1"]), "token=[скрыто] end")
        long = "x" * 3990 + "SECRETSECRET1" + "y" * 100  # секрет на границе обрезки не должен уйти наполовину открытым
        cut = clean(long, ["SECRETSECRET1"])
        self.assertEqual(len(cut), 4000)
        self.assertNotIn("SECRET", cut)
        self.assertTrue(cut.endswith("…"))

    def test_cursor_keeps_equal_timestamps_apart(self):
        s = guard.Stream()
        self.assertTrue(s.is_new(10, "a"))
        s.advance(10, "a")
        self.assertFalse(s.is_new(10, "a"))
        self.assertTrue(s.is_new(10, "b"))
        self.assertTrue(s.is_new(11, "a"))
        s.advance(11, "c")
        self.assertEqual((s.ns, s.seen), (11, {"c"}))
        s.advance(5, "old")  # старше курсора — игнорируется
        self.assertEqual((s.ns, s.seen), (11, {"c"}))
        again = guard.Stream(json.loads(json.dumps(s.dump())))
        self.assertEqual((again.ns, again.seen), (11, {"c"}))
        for broken in (None, [], {"ns": "x"}, {"ns": -5}, {"ns": True}, {"ns": 3, "seen": "abc"}):
            self.assertEqual(guard.Stream(broken).ns in (0, 3), True)

    def test_window_minutes(self):
        t = at("05:00") / 1e9
        self.assertEqual(guard.window_minutes(guard.Stream(), t, 15), 15)
        self.assertEqual(guard.window_minutes(guard.Stream({"ns": at("03:30")}), t, 15), 3)
        self.assertEqual(guard.window_minutes(guard.Stream({"ns": at("04:59")}), t, 15), 2)
        self.assertEqual(guard.window_minutes(guard.Stream({"ns": 1}), t, 15), 3 * 24 * 60)  # глубже срока хранения не идём

    def test_replies_are_classified(self):
        c = guard.classify_reply
        self.assertEqual(c(200, {"ok": True, "accepted": 1})[0], "ok")
        for status, data in [(0, "refused"), (200, "<html>"), (200, {"ok": False}), (503, "waking"), (503, {"error": "x"}),
                             (500, {"error": "storage_failed"}), (429, None), (502, "Bad Gateway")]:
            self.assertEqual(c(status, data)[0], "retry", (status, data))
        for status, data in [(401, {"error": "unauthorized"}), (503, {"error": "disabled"}), (404, "nf"), (403, "x"),
                             (400, {"error": "bad_json"}), (405, None), (413, {"error": "too_large"})]:
            self.assertEqual(c(status, data)[0], "fatal", (status, data))

    def test_container_lines_group_into_records(self):
        rows = [
            (1, "[Evolution API] [M] 1 - Mon Nov 30 2026 10:00:00   LOG  [Webhook] [object]"),
            (2, "{"), (3, "  data: { message: 'секрет' }"), (4, "}"), (5, ""),
            (6, "[Evolution API] [M] 1 - Mon Nov 30 2026 10:00:01   INFO  [Boot] [string] привет"),
            (7, '{"level":30,"msg":"pino line"}'),
        ]
        groups = guard.group_container_lines(rows)
        self.assertEqual([(g[0], g[1], g[2]) for g in groups], [(1, 4, "info"), (6, 6, "info"), (7, 7, "info")])
        self.assertTrue(groups[0][3].endswith("LOG [Webhook] [object]"))
        self.assertNotIn("секрет", groups[0][3])
        # окно началось с середины дампа: обрывки не берём
        orphan = [(1, "  data: { x: 1 }"), (2, "}"), (3, "[Evolution API] [M] 1 - Mon Nov 30 2026 10:00:01   INFO  [A] [string] ok")]
        self.assertEqual([g[0] for g in guard.group_container_lines(orphan)], [3])
        # строка pino сразу после незакрытого дампа — отдельная запись, а не его продолжение
        open_dump = [(1, "[Evolution API] [M] 1 - Mon Nov 30 2026 10:00:00   ERROR  [A] [object]"), (2, "{"), (3, '{"level":50}')]
        self.assertEqual([g[0] for g in guard.group_container_lines(open_dump)], [1, 3])

    def test_headerless_dump_fragments_do_not_become_records(self):
        # Так выглядел пробный запуск на настоящей машине: обрывки дампа без заголовка шли отдельными записями.
        head = "[Evolution API] [M] 1 - Mon Nov 30 2026 10:00:00   LOG  [Webhook] [object]"
        rows = [
            (1, head), (2, "{"), (3, "  a: 1"), (4, "}"), (5, ""),
            (6, '  "id": "279079106412750@lid",'), (7, "}"), (8, "  {"), (9, "  ]"),  # хвост без заголовка
            (10, "CACHE: {"), (11, "  chats: { text: 'секрет пациента' },"), (12, "}"),  # чужой дамп: одна запись
        ]
        groups = guard.group_container_lines(rows)
        self.assertEqual([(g[0], g[1]) for g in groups], [(1, 9), (10, 12)])
        self.assertEqual(groups[1][3], "CACHE: { … }")
        text = "\n".join(g[3] for g in groups)
        for leaked in ("279079106412750", "секрет", "a: 1"):
            self.assertNotIn(leaked, text)

    def test_fragments_after_a_pause_are_orphans_not_continuations(self):
        ok = "[Evolution API] [M] 1 - Mon Nov 30 2026 10:00:00   INFO  [A] [string] ok"
        later = 5 * 10 ** 9
        groups = guard.group_container_lines([(1, ok), (1 + later, "  data: x"), (2 + later, "}")])
        self.assertEqual(len(groups), 1)
        self.assertNotIn("data", groups[0][3])
        self.assertEqual(groups[0][1], 1)  # «последняя строка» не сдвинулась: записи не приписали чужое

    def test_error_line_after_a_dump_is_not_hidden_in_it(self):
        head = "[Evolution API] [M] 1 - Mon Nov 30 2026 10:00:00   LOG  [Webhook] [object]"
        rows = [(1, head), (2, "{"), (3, "}"), (4, ""), (5, "Error: boom"), (6, "    at f (x.js:1:1)")]
        groups = guard.group_container_lines(rows)
        self.assertEqual([g[2] for g in groups], ["info", "error"])
        self.assertEqual(groups[1][3], "Error: boom\n    at f (x.js:1:1)")

    def test_headerless_dump_of_an_error_is_kept_whole(self):
        groups = guard.group_container_lines([(1, "Error: failed {"), (2, "  code: 'E1',"), (3, "}")])
        self.assertEqual(len(groups), 1)
        self.assertEqual((groups[0][2], groups[0][3]), ("error", "Error: failed {\n  code: 'E1',\n}"))

    def test_unclosed_dump_does_not_swallow_lines_after_a_pause(self):
        groups = guard.group_container_lines([(1, "CACHE: {"), (2, "  a: 1"), (3 + 5 * 10 ** 9, "Error: later")])
        self.assertEqual([(g[2], g[3]) for g in groups], [("info", "CACHE: { … }"), ("error", "Error: later")])

    def test_inline_objects_in_plain_mode_are_cut_too(self):
        row = (1, "[Evolution API] [M] 1 - Mon Nov 30 2026 10:00:00   LOG  [Webhook] [object] { text: 'секрет' }")
        (group,) = guard.group_container_lines([row, (2, "[Evolution API] [M] 1 - Mon Nov 30 2026 10:00:01   INFO  [A] [string] next")])[:1]
        self.assertTrue(group[3].endswith("[object]"))
        self.assertNotIn("секрет", group[3])


if __name__ == "__main__":
    unittest.main(verbosity=2)
