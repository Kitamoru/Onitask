# Бриф на 9-й апрув плана v9 — антагонист нагрузки

**Объект:** `docs/audit/load-implementation-plan.md` (v9), **152 280 Б**, SHA256 файла `6C82ED8778398FC258E1775AFFB524B09205EEC997773058B80B40FFC47B42C4` (встроенный в подвал SHA снимка — `CBCEC011CD1746632A8EBBB7F568971DDA60C5FF73D125AD9D868E1D2198DB33`).
**Снимок заморожен:** все команды `SQL`/`EXPLAIN` собраны в **Приложении А** плана (разделы А.1–А.4) — выполняй их оттуда, без `web_fetch`.
**История:** v1–v8 — отклонены антагонистом (см. `docs/audit/load-plan-review-antagonist-v*.md`). v9 переписан по экспертному аудиту (`load-plan-expert-advice.md`) **и** по разбору отзыва v8 (N14–N26) — сводка в §0.0.1 плана, полный ответ в Приложении Б (`load-plan-review-answers.md`, §8.9).

## 0. Что сделать
1. Прочитать план v9 (целиком) и Приложение Б §8.9.
2. Выполнить **ровно три проверки «по факту»** (§2) — команды и ожидаемый результат даны.
3. Сверить **арифметику Т-1 → Т-2 → Т-3** (§3).
4. Выдать вердикт по протоколу §4 и **записать свой отчёт отдельным файлом** `docs/audit/load-plan-review-antagonist-v9.md` (чужие отчёты не переписывать).

**Внимание:** план **не меняется** во время апрува — отзыв должен относиться к указанному SHA256.

## 1. Границы доверия (что проверять НЕ надо)
- Факты §1.5 (P1–P16) и §1.6 — снимок **боевой БД от 2026-12-18**, принят как есть. Перепроверять достаточно только трёх проверок из §2.
- Тариф Vercel, `db-pool` PostgREST и лимиты Realtime **из БД не измеряются** — это помечено **ДОП.** и ошибкой плана не является.
- Всё, что не относится к трём проверкам §2 и к арифметике §3, — раздел «**P2-гигиена**» и **не блокирует** вердикт.
- Требования формулируй **без новых N-серий** — нумеруй «Т1…Тn» в своём отчёте (цикл должен закрыться принятым списком).

## 2. Три проверки «по факту»

Доступ к боевой БД — Management API, read-only SELECT:
```
$env:TOK='<токен выдан владельцем в задании — в файлы репозитория не писать>'
$ref=(Get-Content 'supabase/.temp/project-ref' -Raw).Trim()
$body=@{query=$sql}|ConvertTo-Json -Compress
(Invoke-RestMethod -Method Post -Uri ('https://api.supabase.com/v1/projects/' + $ref + '/database/query') -Headers @{Authorization=('Bearer ' + $env:TOK); 'Content-Type'='application/json'} -Body $body -TimeoutSec 120) | ConvertTo-Json -Depth 8 -Compress
```
PowerShell 5.1: без `&&`/`||`, разделитель `;`. Внешние URL **не открывать** (зависание).

### П1. Планы по вьюхам на формах, которые реально шлют роуты (`.eq` **и** `.in`)
```sql
EXPLAIN (COSTS OFF) SELECT * FROM public.attention_risk_pulse WHERE workspace_id = '<uuid>';
EXPLAIN (COSTS OFF) SELECT * FROM public.attention_risk_pulse WHERE workspace_id IN ('<uuid1>','<uuid2>');
EXPLAIN (COSTS OFF) SELECT * FROM public.pending_escalations WHERE workspace_id IN ('<uuid1>','<uuid2>');
```
**Ожидаемо:** (1) `attention_risk_pulse` при `= X` → Bitmap Index Scan с `Index Cond` по `workspace_id`; (2) при `IN (…)` → bitmap по **`column`**, `workspace_id` **выпадает** из условия ⇒ скан задач всех досок — это заявленная ветвь **4a-3** (P1); (3) `pending_escalations` → **Index Scan using idx_tasks_needs_human** + `Filter: (workspace_id = …)` **после** скана ⇒ глобальная ветвь, обоснованное исключение в Т-3 №4. Отличие от ожидаемого — требование.

### П2. Соединения и права на таблицу
```sql
SELECT backend_type, count(*) FROM pg_stat_activity GROUP BY 1;
SELECT current_setting('max_connections') AS max_conn,
       pg_get_userbyid(c.relowner) AS owner, r.rolsuper,
       pg_has_role('postgres', pg_get_userbyid(c.relowner), 'MEMBER') AS is_member,
       has_table_privilege('postgres','net._http_response','MAINTAIN') AS maint
FROM pg_class c, pg_roles r WHERE c.oid='net._http_response'::regclass AND r.rolname='postgres';
```
**Ожидаемо:** 22 соединения = **14 client + 8 auxiliary**; `max_connections = 60`; владелец `net._http_response` — **`supabase_admin`**, `postgres.rolsuper = false`, `is_member = false` ⇒ `ALTER TABLE … SET` **упал бы** (в файле 175 его больше нет — N16); `maint = true` ⇒ ночной `VACUUM` из pg_cron возможен без владения.

### П3. Профиль DB-времени (`pg_stat_statements`)
```sql
SELECT calls, round(total_exec_time/1000) AS sec, left(query,70) AS q FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 10;
SELECT sum(calls) FROM pg_stat_statements WHERE query ILIKE '%net.http_post%';
SELECT sum(calls), round(sum(total_exec_time)/1000) FROM pg_stat_statements WHERE query ILIKE '%public.tasks%';
```
**Ожидаемо:** top-1 — **`record_pg_net_health()`** (≈8 143 вызова / ≈74 402 с) ⇒ **фон ≈99 % DB-времени**, пользовательский трафик по `tasks` — сотни вызовов и единицы секунд; `net.http_post` — сотни тысяч вызовов. Отличие от ожидаемого — требование.

## 3. Арифметика Т-1 → Т-2 → Т-3
- **Т-1:** A1 = 1 000 юзеров; A2 = 50 % на доске (500); A9 = 1 `my-data`/мин вне цикла; A11 = 1–2 `attention/queue` на открытие; A5 = 33,3 мутации/с; A6 = 3 RT на мутацию; A15 = профиль внутри RPC ⇒ `auth_net = 0`.
- **Т-2 (§3.2)** должно дать: чтения **61,7 RT/с**; записи **99,9 + 6,7×N**; всего **168,3 RT/с** (N = 1), **295,6** (N = 20).
- **Т-3:** пороги **90 / 220 / 300 RT/с** — проверь, что каждый выводится из Т-2: №1 — 61,7 ≤ 90; №2 — 168,3 ≤ 220 при N ≤ 4 и 295,6 ≤ 300 при N ≤ 20; №3 — 0 обращений к `profiles` вне RPC.

## 4. Протокол вердикта
| Что | Как |
|---|---|
| Три проверки §2 | строка на каждую: **PASS/FAIL** + одно доказательство (команда / вывод) |
| Арифметика §3 | **PASS/FAIL** + пересчёт чисел |
| Вердикт | **ОДОБРЯЮ** — если три проверки PASS, арифметика PASS и нет требований из §1 |
| Отклонение | **ОТКЛОНЯЮ** — только если проверка FAIL, арифметика не сходится или найдено требование, меняющее P0-состав/модель; требования — списком «Т1…Тn» с привязкой к строкам плана |
| Прочее | «P2-гигиена» — отдельно, не блокирует |

## 5. Ограничения
- Код, миграции и БД **не менять**; коммит — **нет**; чужие отчёты не переписывать.
- План не переписывать — только отчёт.
- Ответ — на русском, таблично, со ссылками `file:line`; пометки **ФАКТ / ВЫВОД / ДОП.**.