# Evolution на отдельной машине: сторож и регламент обслуживания

`guard.py` + таймер systemd. Лечит повторяющийся сбой «Connected, но сообщения не приходят», следит за
вебхуком и даёт безопасные команды: удалить «неудаляемый» инстанс и заменить рабочий без правок в CRM.

## Что происходит и почему

- **Зависание сессии.** В Evolution 2.3.7 (Baileys 7.0.0-rc.9) есть известная ошибка: сессия показывает
  `Connected`, но входящие перестают приходить — вебхук `MESSAGES_UPSERT` молчит. Свежий инстанс работает
  несколько дней, потом всё повторяется. Исправления в релизах пока нет; по отчётам, 2.4.0-rc этого тоже не
  лечит. Источники: [#2790](https://github.com/evolution-foundation/evolution-api/issues/2790),
  [#2647](https://github.com/evolution-foundation/evolution-api/issues/2647),
  [#2714](https://github.com/evolution-foundation/evolution-api/issues/2714).
- **Почему инстанс не удаляется.** `DELETE /instance/delete` у подключённого инстанса сначала делает logout.
  У зависшего сокета logout падает (в Manager — `Error: [object Object]`), и удаление прерывается. Отсюда
  `MediturV2`, `MediturV3`: имя занято, а старые остаются «Connected» на том же номере — это лишние связанные
  устройства WhatsApp и лишняя память на машине с 1 ГБ.
- **Почему при новом инстансе приходилось править CRM.** У нового инстанса другое имя и случайный токен, а CRM
  сверяет `apikey` из вебхука со своим `EVOLUTION_API_KEY` (в вебхук Evolution кладёт токен инстанса).

## Правила

1. Один номер — один инстанс.
2. Имя и токен рабочего инстанса не меняются: токен = `EVOLUTION_API_KEY` в Render. Тогда замена инстанса не
   требует правок в CRM.
3. Первое лекарство — `docker restart` (сессия хранится в базе, QR не нужен). Новый инстанс — только если
   рестарт не помог: `rebuild`.
4. Вебхук задаётся прямо при создании инстанса, а сторож проверяет его и возвращает после каждого рестарта.
5. Не нажимай Restart в Manager и не вызывай `POST /instance/restart` у подключённого инстанса — по отчётам это
   вызывает цикл connecting/close.
6. Образ Evolution — зафиксированный, не `latest` (см. «Гигиена машины»).

## Установка (один раз, ~10 минут)

На машине с Evolution (GCE → кнопка SSH). Python 3 в образах Debian/Ubuntu есть (`python3 --version`).

```bash
# 1. Файлы из репозитория (до слияния PR замени ref=master на ref=ops/evolution-guard)
read -rs GH_TOKEN; export GH_TOKEN      # вставь токен GitHub с правом чтения, нажми Enter
for f in guard.py guard.env.example evolution-guard.service evolution-guard.timer; do
  curl -fsSL -H "Authorization: Bearer $GH_TOKEN" -H "Accept: application/vnd.github.raw" \
    "https://api.github.com/repos/javo787/meditour-crm/contents/ops/evolution/$f?ref=master" \
    -o "/tmp/$f" || echo "НЕ СКАЧАЛОСЬ: $f"
done
unset GH_TOKEN

# 2. Установка
sudo mkdir -p /opt/evolution-guard && sudo install -m 755 /tmp/guard.py /opt/evolution-guard/guard.py
sudo install -m 600 /tmp/guard.env.example /etc/evolution-guard.env
sudo nano /etc/evolution-guard.env      # заполни: комментарии внутри
sudo install -m 644 /tmp/evolution-guard.service /tmp/evolution-guard.timer /etc/systemd/system/

# 3. Сначала посмотри и проверь вхолостую
sudo /opt/evolution-guard/guard.py status
sudo /opt/evolution-guard/guard.py --dry-run check

# 4. Включи
sudo systemctl daemon-reload && sudo systemctl enable --now evolution-guard.timer
systemctl list-timers evolution-guard.timer          # когда следующий запуск
journalctl -u evolution-guard -n 20 --no-pager       # что делал сторож
```

## Что сторож делает каждые 5 минут

| Условие | Действие |
|---|---|
| Рабочий инстанс не `open` две проверки подряд (10 мин) или API молчит | `docker restart`, ожидание, возврат вебхука, оповещение в Telegram |
| Вебхук отсутствует, выключен или смотрит не туда | восстанавливает, оповещает |
| `open`, но входящих личных сообщений нет дольше `STALE_HOURS` в рабочее время | то же, что при обрыве связи |
| WhatsApp разлогинил устройство (код 401) | рестарт не делает (бесполезен), оповещает: нужен `rebuild` |
| Повторный сбой раньше, чем через `COOLDOWN_HOURS` | второй рестарт не делает, оповещает один раз |
| Каталог состояния недоступен для записи | ничего не делает: без кулдауна возможна петля рестартов |

Группы, статусы и собственные исходящие за «активность» не считаются. Лишние рестарты исключены кулдауном; при
сомнениях поставь `AUTO_RESTART=0` — тогда сторож только пришлёт оповещение с командой.

## Команды

Все — `sudo /opt/evolution-guard/guard.py …`; везде работает `--dry-run` (показать, ничего не меняя).

| Команда | Что делает |
|---|---|
| `status` | Таблица инстансов: рабочий, дубли номера, отключённые; вебхук, часы тишины, память. Ничего не меняет |
| `webhook` | Проверить и починить вебхук рабочего инстанса |
| `heal [--force]` | Рестарт контейнера + ожидание + возврат вебхука |
| `purge ИМЯ --yes [--restart-ok]` | Удалить инстанс, в том числе «неудаляемый». Рабочий не удаляет без `--force-active` |
| `rebuild --yes [--restart-ok]` | Пересоздать рабочий инстанс: то же имя, тот же токен, вебхук внутри запроса, код привязки |
| `ship-logs` | Отправить новые строки журнала на сайт (его запускает таймер раз в минуту; см. «Журналы на сайте») |

`--restart-ok` разрешает перезапустить контейнер, если обычное удаление не проходит: ~1 минута простоя **всех**
инстансов на машине, сессии возвращаются сами. После рестарта скрипт сам проверяет рабочий инстанс и возвращает ему
вебхук, если он сбросился. Делай в тихое время.

## Разовая уборка (текущая ситуация: Meditur, MediturV2, MediturV3 на одном номере)

1. Render → Environment: посмотри `EVOLUTION_INSTANCE` (рабочий инстанс) и `EVOLUTION_API_KEY`. Впиши в
   `/etc/evolution-guard.env`: `EVO_INSTANCE=` это имя, `EVO_INSTANCE_TOKEN=` этот ключ, `EVO_NUMBER=` номер
   WhatsApp. **Имя в CRM менять не нужно** — рабочим остаётся тот инстанс, что сейчас в Render.
2. `status`: у лишних инстансов на том же номере в колонке «РОЛЬ» будет «ДУБЛЬ номера».
3. Удаляй дубли по одному (сначала с `--dry-run`):
   `sudo /opt/evolution-guard/guard.py purge MediturV2 --yes --restart-ok`
4. Неиспользуемые вроде `Javokhir Nuridinov` (0 контактов): `purge "Javokhir Nuridinov" --yes`. `Torgo` в статусе
   Disconnected — если им пользуешься, ему нужна новая привязка (QR/код), а не удаление.
5. На телефоне с номером: WhatsApp → Связанные устройства. Должно остаться одно устройство Evolution; остальные —
   «Выйти» (так исчезают устройства от инстансов, удалённых при мёртвом сокете).

## Если рестарт не помог (замена инстанса)

```bash
sudo /opt/evolution-guard/guard.py rebuild --yes --restart-ok
```

Удалит старый инстанс, создаст новый с тем же именем и токеном, напечатает **код привязки**. Он вводится на
телефоне: WhatsApp → Связанные устройства → Привязать устройство → «Привязать по номеру телефона». Телефон должен
быть под рукой; на время привязки бот не отвечает пациентам. Править CRM не нужно.

## Проверка после любых работ

1. `status`: рабочий инстанс `open`, вебхук «в порядке».
2. CRM → Настройки → проверка связи: сообщение дошло.
3. Напиши на номер с другого телефона: за несколько секунд сообщение появилось в чате лида, бот ответил.
4. Если в логах Render ответы `401` на `/api/whatsapp-webhook` — токен инстанса не равен `EVOLUTION_API_KEY`
   (индикатор «последний вебхук» в этом случае всё равно свежий: время пишется до проверки ключа).

## Аварийно, без скрипта

```bash
K=<глобальный ключ>; U=http://127.0.0.1:8080
curl -s -H "apikey: $K" $U/instance/fetchInstances | python3 -m json.tool | less
curl -s -H "apikey: $K" $U/instance/connectionState/ИМЯ
curl -s -X DELETE -H "apikey: $K" $U/instance/delete/ИМЯ      # не вышло → docker restart evolution_api и снова
curl -s -H "apikey: $K" $U/webhook/find/ИМЯ
curl -s -X POST -H "apikey: $K" -H 'Content-Type: application/json' $U/webhook/set/ИМЯ -d \
 '{"webhook":{"enabled":true,"url":"https://meditur.onrender.com/api/whatsapp-webhook","byEvents":false,"base64":false,"events":["MESSAGES_UPSERT"]}}'
```

## Журналы на сайте (CRM → Настройки → Журналы)

Раздел «Журналы» в настройках CRM, под отдельным паролем, показывает журнал приложения и журнал этой машины:
не нужно открывать панель Render и заходить по SSH. Источники: «Приложение» (сайт пишет сам), «Канал связи»
(контейнер Evolution, события docker, сообщения ядра об OOM) и «Сторож» (вывод сторожа, раз в 10 минут — строка о
памяти). Хранятся 3 суток.

**Как это устроено.** Машина раз в минуту сама отправляет новое на сайт (`POST /api/logs-ingest`, HTTPS, секрет в
заголовке). Входящие порты открывать не нужно. Курсор (`/var/lib/evolution-guard/logs-cursor.json`) двигается только
после подтверждения сайтом: сбой связи ничего не теряет, а повторная отправка не создаёт дублей.

**Что уходит и что нет.**
- Секреты этой машины (`EVO_APIKEY`, `EVO_INSTANCE_TOKEN`, `TELEGRAM_BOT_TOKEN`, `LOG_INGEST_SECRET`) вычёркиваются
  на месте, до отправки. Сайт дополнительно маскирует номера, имена, токены и ключи по шаблонам.
- Вебхуки Evolution пишет в журнал целиком, вместе с текстом сообщения пациента. У записей уровня LOG/INFO уходит
  только заголовок (до слова `[object]`); к WARN и ERROR прикладывается содержимое (до 40 строк) — там причина и стек.
  Свободный текст внутри таких записей на сайте не зачищается, поэтому пароль раздела — как к переписке.
- Не попадает: события платформы Render (деплой, сон, перезапуск) — они в панели Render; последние пару секунд
  перед падением приложения.

**Включение (~10 минут).**
1. Придумай два значения: `openssl rand -hex 32` — это `LOG_INGEST_SECRET` (не короче 16 символов), и пароль раздела
   `LOGS_PASSWORD` (не короче 10, не такой же, как пароль входа в CRM).
2. Render → Environment: добавь `LOGS_PASSWORD` и `LOG_INGEST_SECRET` (тот же, что на машине), сохрани и дождись деплоя.
3. На машине: впиши в `/etc/evolution-guard.env` строку `LOG_INGEST_SECRET=…` (адрес сайта берётся из `WEBHOOK_URL`),
   скачай `guard.py`, `evolution-logs.service`, `evolution-logs.timer` (как в «Установке»), затем:
   ```bash
   sudo install -m 755 /tmp/guard.py /opt/evolution-guard/guard.py
   sudo install -m 644 /tmp/evolution-logs.service /tmp/evolution-logs.timer /etc/systemd/system/
   sudo /opt/evolution-guard/guard.py --dry-run ship-logs      # что бы ушло; ничего не отправляет и не двигает курсор
   sudo /opt/evolution-guard/guard.py ship-logs                # первая настоящая отправка: код 0, «отправлено строк: N»
   sudo systemctl daemon-reload && sudo systemctl enable --now evolution-logs.timer
   journalctl -u evolution-logs -n 20 --no-pager
   ```
4. CRM → Настройки → Журналы → пароль → фильтр «Канал связи»: строки с машины, у раздела видно время последней записи.

**Цена.** Раз в минуту сайт на бесплатном тарифе Render всё время «на ногах»: это ≈744 из 750 бесплатных часов в
месяц, а часы общие на все бесплатные сервисы аккаунта. Если нужно, чтобы сайт мог засыпать, поставь в
`evolution-logs.timer` `OnUnitActiveSec=20min` (и перезапусти таймер): записи придут пачками раз в 20 минут.

**Тише или подробнее.** `LOG_SHIP_MIN_LEVEL=warn` — только предупреждения и ошибки; `debug` — всё. Остальное — в
`guard.env.example`.

**Если не работает** (`journalctl -u evolution-logs -n 30 --no-pager`):

| Сообщение | Причина |
|---|---|
| «сайт не принял ключ» (401) | `LOG_INGEST_SECRET` на машине и в Render не совпадают |
| «приём журнала выключен» (503) | в Render нет `LOG_INGEST_SECRET` или он короче 16 символов |
| «адрес не найден» (404) | неверный `LOG_INGEST_URL` или на сайте ещё нет версии с журналами |
| «сайт недоступен» / 5xx | сайт просыпается или недоступен; повторится само. Больше 30 минут подряд — оповещение в Telegram |
| «курсор не записывается» (код 3) | каталог `/var/lib/evolution-guard` недоступен для записи |
| «источник … не читается» в журнале сторожа | не работает `docker logs`/`journalctl`; остальные источники продолжают идти |

**Выключить.** `sudo systemctl disable --now evolution-logs.timer`. Сторож (`check`) от этого не зависит.

## Гигиена машины (1 ГБ RAM)

- **Swap.** Без него при нехватке памяти система убивает контейнер:
  `sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile && echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab`
- **Логи Docker.** В compose у сервиса Evolution: `logging: {driver: json-file, options: {max-size: "10m", max-file: "3"}}`
  (применится после `docker compose up -d`).
- **Версия образа.** Не `latest`: чтобы случайное обновление не принесло pre-release. Закрепи по digest:
  `docker image inspect --format '{{index .RepoDigests 0}}' $(docker inspect --format '{{.Config.Image}}' evolution_api)`
  и подставь результат в `image:`.
- **`AUTHENTICATION_EXPOSE_IN_FETCH_INSTANCES=true`** в `.env` Evolution должно оставаться: иначе в вебхуке
  `apikey=null` и CRM отвечает 401 на каждое сообщение.
- **Статический IP.** Если внешний IP меняется после перезапуска машины, зарезервируй адрес (VPC → IP addresses),
  иначе `EVOLUTION_API_URL` в Render устареет.
- **HTTPS.** Сейчас Manager и API открыты по `http://`: ключ и тексты сообщений пациентов идут открытым текстом.
  Поставь перед Evolution обратный прокси с сертификатом (например Caddy на поддомене), `SERVER_URL=https://…`,
  в Render — `EVOLUTION_API_URL=https://…`, а порт 80 закрой в firewall GCP.

## Ограничения

- Сторож лечит симптом: причина — в апстриме. Если сбои участятся, постоянное решение для канала с платящими
  пациентами — официальный WhatsApp Cloud API.
- Сообщения, пришедшие, пока сессия «молчала», в CRM не попадут (они остаются на телефоне). Поэтому не завышай
  `STALE_HOURS`.
- Скрипт проверен на эмуляции API, собранной по исходникам Evolution 2.3.7, а не на боевом сервере. Первый запуск —
  `status` и `--dry-run`. Тесты: `cd ops/evolution && python3 test_guard.py`.
