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


if __name__ == "__main__":
    unittest.main(verbosity=2)
