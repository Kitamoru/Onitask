# scripts/apply-agent-artifacts-release.ps1
# Применение миграции 195 (agent_events_tool_check + create_board_history_document).
# Требует SUPABASE_ACCESS_TOKEN (PAT) в переменной окружения — значение не
# печатается и не сохраняется в файлы.
param(
  [string]$ProjectRef = 'atarmvtzvlwhkheeabeb',
  [switch]$SkipPush
)

$ErrorActionPreference = 'Stop'
$Token = $env:SUPABASE_ACCESS_TOKEN
if ([string]::IsNullOrWhiteSpace($Token)) {
  Write-Error 'SUPABASE_ACCESS_TOKEN is not set. Provide it through the secret field.'
  exit 1
}

$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root
$NL = [Environment]::NewLine

$Version = '20261228103000'
$Name = '195_agent_attachments_and_kb_write'
$MigrationFile = 'supabase/migrations/195_agent_attachments_and_kb_write.sql'

function Invoke-ManagementSql {
  param([string]$Sql)
  $body = @{ query = $Sql } | ConvertTo-Json -Depth 5 -Compress
  $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($body)
  try {
    return Invoke-RestMethod -Method Post -Uri "https://api.supabase.com/v1/projects/$ProjectRef/database/query" -Headers @{ Authorization = "Bearer $Token" } -ContentType 'application/json; charset=utf-8' -Body $bodyBytes
  } catch {
    $resp = $_.Exception.Response
    if ($resp) {
      $stream = $resp.GetResponseStream()
      if ($stream) {
        $reader = New-Object System.IO.StreamReader($stream)
        $text = $reader.ReadToEnd()
        throw "Management API error: $text"
      }
    }
    throw $_.Exception.Message
  }
}

$already = $false
try {
  $rows = Invoke-ManagementSql "SELECT version FROM supabase_migrations.schema_migrations WHERE version = '$Version';"
  foreach ($row in @($rows)) {
    if ($row.version) { $already = $true }
  }
} catch {
  Write-Output "WARN: could not read schema_migrations before apply: $($_.Exception.Message)"
}

if ($already) {
  Write-Output ("SKIP already applied: " + $Name + " (" + $Version + ")")
} else {
  $path = Join-Path $Root $MigrationFile
  $sqlText = Get-Content -Raw -Encoding UTF8 $path
  $md5 = (Get-FileHash -Algorithm MD5 -Path $path).Hash.ToLower()
  $stmt = "applied via Management API 2026-12-28; file " + (Split-Path $path -Leaf) + "; md5 " + $md5
  $wrapped = "BEGIN;" + $NL + $sqlText + $NL + "INSERT INTO supabase_migrations.schema_migrations (version, name, statements) VALUES ('" + $Version + "', '" + $Name + "', ARRAY['" + $stmt + "']) ON CONFLICT (version) DO NOTHING;" + $NL + "COMMIT;"
  $null = Invoke-ManagementSql $wrapped
  Write-Output ("APPLIED " + $Name + " (" + $Version + ")")
}

$verifySql = "SELECT " +
  "(SELECT count(*) FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = 'public' AND t.relname = 'agent_events' AND c.conname = 'agent_events_tool_check' AND pg_get_constraintdef(c.oid) LIKE '%attach_task_file%' AND pg_get_constraintdef(c.oid) LIKE '%update_doc_section%') AS tool_check, " +
  "(SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'create_board_history_document') AS history_fn, " +
  "(SELECT count(*) FROM supabase_migrations.schema_migrations WHERE version = '$Version') AS recorded;"
$verify = Invoke-ManagementSql $verifySql
$row = @($verify)[0]
Write-Output ("VERIFY tool_check=" + $row.tool_check + " history_fn=" + $row.history_fn + " recorded=" + $row.recorded)
if ([int]$row.tool_check -lt 1 -or [int]$row.history_fn -lt 1 -or [int]$row.recorded -lt 1) {
  throw 'Migration verification failed'
}

if (-not $SkipPush) {
  Write-Output 'Pushing main to origin...'
  git push origin main
  if ($LASTEXITCODE -ne 0) { throw "git push failed ($LASTEXITCODE)" }
}

Write-Output 'DONE: migration 195 applied, verified, code pushed.'
