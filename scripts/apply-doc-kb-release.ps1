# scripts/apply-doc-kb-release.ps1
# Применение миграций 193/194 и деплой Edge Functions doc-process/enrich-task.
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

$Migrations = @(
  @{ File = 'supabase/migrations/193_doc_knowledge_base.sql'; Version = '20261227092500'; Name = '193_doc_knowledge_base' },
  @{ File = 'supabase/migrations/194_doc_search.sql'; Version = '20261227092600'; Name = '194_doc_search' }
)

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

$existing = @()
try {
  $rows = Invoke-ManagementSql "SELECT version FROM supabase_migrations.schema_migrations WHERE version IN ('20261227092500','20261227092600');"
  foreach ($row in @($rows)) {
    if ($row.version) { $existing += [string]$row.version }
  }
} catch {
  Write-Output "WARN: could not read schema_migrations before apply: $($_.Exception.Message)"
}

foreach ($m in $Migrations) {
  if ($existing -contains $m.Version) {
    Write-Output ("SKIP already applied: " + $m.Name + " (" + $m.Version + ")")
    continue
  }
  $path = Join-Path $Root $m.File
  $sqlText = Get-Content -Raw -Encoding UTF8 $path
  $md5 = (Get-FileHash -Algorithm MD5 -Path $path).Hash.ToLower()
  $stmt = "applied via Management API 2026-12-27; file " + (Split-Path $path -Leaf) + "; md5 " + $md5
  $wrapped = "BEGIN;" + $NL + $sqlText + $NL + "INSERT INTO supabase_migrations.schema_migrations (version, name, statements) VALUES ('" + $m.Version + "', '" + $m.Name + "', ARRAY['" + $stmt + "']) ON CONFLICT (version) DO NOTHING;" + $NL + "COMMIT;"
  $null = Invoke-ManagementSql $wrapped
  Write-Output ("APPLIED " + $m.Name + " (" + $m.Version + ")")
}

$verifySql = "SELECT to_regclass('public.workspace_document_findings') AS findings, to_regclass('public.workspace_doc_links') AS links, (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='task_enrichments' AND column_name='hint_sources') AS hint_col, (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='search_doc_chunks') AS search_fn;"
$verify = Invoke-ManagementSql $verifySql
$row = @($verify)[0]
Write-Output ("VERIFY findings=" + $row.findings + " links=" + $row.links + " hint_col=" + $row.hint_col + " search_fn=" + $row.search_fn)
if (-not $row.findings -or -not $row.links -or [int]$row.hint_col -lt 1 -or [int]$row.search_fn -lt 1) {
  throw 'Migration verification failed'
}

Write-Output 'Deploying doc-process...'
& supabase functions deploy doc-process --project-ref $ProjectRef
if ($LASTEXITCODE -ne 0) { throw "doc-process deploy failed ($LASTEXITCODE)" }

Write-Output 'Deploying enrich-task...'
& supabase functions deploy enrich-task --project-ref $ProjectRef
if ($LASTEXITCODE -ne 0) { throw "enrich-task deploy failed ($LASTEXITCODE)" }

if (-not $SkipPush) {
  Write-Output 'Pushing main to origin...'
  git push origin main
  if ($LASTEXITCODE -ne 0) { throw "git push failed ($LASTEXITCODE)" }
}

Write-Output 'DONE: migrations applied, edge functions deployed, code pushed.'
