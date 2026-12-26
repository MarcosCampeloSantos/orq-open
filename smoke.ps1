# Smoke test das Etapas 4 + 5 (ASCII-only): API de provedores + scheduler/chat/demandas.
# Etapa 4: limpa portas/home -> sobe mock LLM (4599) -> sobe server (dist) ->
# sidecar ready -> catalogo OpenCode -> connect builtin (chave) -> sync ->
# disconnect builtin -> sync (mirror remove stale) -> POST custom (reinicia
# side-car + valida config) -> connectivity (descobre 2 modelos) -> PATCH
# modelos -> agente aponta p/ custom.
# Etapa 5: chat sem provider -> 409; vincula 6 agentes ao mock; captura SSE
# (GET /api/events); chat direto tech-lead (streaming + persistencia); demanda
# real (produto -> tech-lead -> gates back-end/front-end -> approve no mesmo
# tick -> prova de semaforo via janelas do mock -> qa -> devops abort/retry ->
# demanda done); DELETE custom (affectedAgents=6); provas de isolamento;
# cleanup do banco (node:sqlite) apos o server descer.
$ErrorActionPreference = "Stop"
$root = "D:\Projetos\orq-open"
$home_ = Join-Path $root "data\opencode-home"
$workdir = Join-Path $home_ "workspace"
$oclog = Join-Path $home_ "data\opencode\log\opencode.log"
$pwFile = Join-Path $home_ ".sidecar-password"
$isoCfg = Join-Path $home_ "config\opencode\opencode.json"
$enc = [uri]::EscapeDataString($workdir)
$serverLog = Join-Path $root "data\logs\server-smoke.log"
$sidecarLog = Join-Path $root "data\logs\sidecar.log"
$mockLog = Join-Path $root "data\logs\mock.log"
$bodyFile = Join-Path $root "data\smoke-body.json"
$dataDir = Join-Path $root "data"
$repoDir = Join-Path $root "data\smoke-repo"
$sseOut = Join-Path $root "data\smoke-sse.txt"

$script:failures = 0
$script:e5Done = $false
function Assert-True($cond, $label) {
  if ($cond) { Write-Host "PASS: $label" }
  else { Write-Host "FAIL: $label"; $script:failures++ }
}
# Le um arquivo JSON gravado por curl; $null se vazio/ausente (curl falho nao gera corpo).
function Read-JsonFile($path) {
  if (-not (Test-Path $path)) { return $null }
  $raw = Get-Content $path -Raw
  if (-not $raw -or $raw.Trim().Length -eq 0) { return $null }
  return $raw | ConvertFrom-Json
}
function Read-Raw($path) {
  if (-not (Test-Path $path)) { return "" }
  $raw = Get-Content $path -Raw
  if (-not $raw) { return "" }
  return $raw
}
# Step de um request do mock: o prompt da task tem "## Sua etapa: <step>" ANTES
# dos resultados upstream incorporados; o PRIMEIRO marcador do promptHead e o
# proprio (a descricao/titulo da demanda nao contem "Sua etapa:"). A cauda de
# etapas anteriores tambem embute "## Sua etapa: ..." de outros steps - por
# isso usamos a primeira ocorrencia, nao um match irrestrito.
function Get-StepKey($head) {
  if ($null -eq $head -or $head -isnot [string]) { return $null }
  $marker = "Sua etapa: "
  $idx = $head.IndexOf($marker, [System.StringComparison]::Ordinal)
  if ($idx -lt 0) { return $null }
  $rest = $head.Substring($idx + $marker.Length)
  $tok = ($rest -split "\s+")[0]
  if ([string]::IsNullOrWhiteSpace($tok)) { return $null }
  return $tok.Trim()
}
function Clear-Out($path) { if (Test-Path $path) { Remove-Item $path -Force } }
# Poll ate a condicao ser verdadeira (ou timeout). Retorna [bool].
function Wait-True([scriptblock]$Cond, [int]$timeoutSec) {
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  while ((Get-Date) -lt $deadline) {
    $result = & $Cond
    if ($result) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}
# Detalhe da demanda (demand + tasks) via API; $null se indisponivel.
function Get-DemandDetail($id) {
  $out = Join-Path $root "data\smoke-demand-detail.json"
  Clear-Out $out
  curl.exe -s --max-time 10 -o $out "http://127.0.0.1:3100/api/demands/$id" | Out-Null
  return Read-JsonFile $out
}
# Mata qualquer processo escutando a porta (seguro contra orfaos de runs
# anteriores: o opencode.exe real se desacopla da arvore do spawn).
function Clear-Port($port) {
  $owners = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique
  foreach ($opid in $owners) {
    Write-Host "  Clear-Port ${port}: matando pid $opid"
    taskkill /PID $opid /T /F 2>&1 | Out-Null
  }
  if ($owners) { Start-Sleep -Milliseconds 800 }
}

$serverProc = $null
$mockProc = $null
$sseProc = $null
function Stop-Server {
  if ($serverProc -and -not $serverProc.HasExited) {
    taskkill /PID $serverProc.Id /T /F 2>&1 | Out-Null
  }
  $serverProc = $null
  Start-Sleep -Milliseconds 1500
}
function Stop-Mock {
  if ($mockProc -and -not $mockProc.HasExited) {
    taskkill /PID $mockProc.Id /T /F 2>&1 | Out-Null
  }
  $mockProc = $null
}
function Wait-Port($port, $timeoutSec) {
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  while ((Get-Date) -lt $deadline) {
    $still = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if (-not $still) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}
function Show-Diagnostics {
  Write-Host "--- server-smoke.log (tail 25) ---"
  if (Test-Path $serverLog) { Get-Content $serverLog -Tail 25 | ForEach-Object { Write-Host ("  " + $_) } }
  Write-Host "--- server-smoke.log.err (tail 15) ---"
  if (Test-Path "$serverLog.err") { Get-Content "$serverLog.err" -Tail 15 | ForEach-Object { Write-Host ("  " + $_) } }
  Write-Host "--- sidecar.log.err (tail 15) ---"
  if (Test-Path "$sidecarLog.err") { Get-Content "$sidecarLog.err" -Tail 15 | ForEach-Object { Write-Host ("  " + $_) } }
  Write-Host "--- mock.log (tail 10) ---"
  if (Test-Path $mockLog) { Get-Content $mockLog -Tail 10 | ForEach-Object { Write-Host ("  " + $_) } }
  Write-Host "--- opencode.log (tail 10) ---"
  if (Test-Path $oclog) { Get-Content $oclog -Tail 10 | ForEach-Object { Write-Host ("  " + $_) } }
}

try {
  # ---------- limpeza previa: orfaos de runs anteriores ----------
  Clear-Port 3100
  Clear-Port 4097
  Clear-Port 4599

  # ---------- reset do home isolado + logs ----------
  if (Test-Path $home_) { Remove-Item $home_ -Recurse -Force }
  if (Test-Path $repoDir) { Remove-Item $repoDir -Recurse -Force }
  foreach ($f in @($serverLog, "$serverLog.err", $sidecarLog, "$sidecarLog.err", $mockLog, "$mockLog.err", $sseOut)) {
    if (Test-Path $f) { Remove-Item $f -Force }
  }
  New-Item -ItemType Directory -Path (Join-Path $root "data\logs") -Force | Out-Null
  Get-ChildItem $dataDir -Filter "smoke-*.json" -ErrorAction SilentlyContinue | Remove-Item -Force

  # ---------- inits ----------
  Assert-True (-not (Get-NetTCPConnection -LocalPort 3100 -State Listen -ErrorAction SilentlyContinue)) "porta 3100 livre antes do start"
  Assert-True (-not (Get-NetTCPConnection -LocalPort 4097 -State Listen -ErrorAction SilentlyContinue)) "porta 4097 livre antes do start"
  Assert-True (-not (Get-NetTCPConnection -LocalPort 4599 -State Listen -ErrorAction SilentlyContinue)) "porta 4599 livre antes do start"

  # ---------- mock LLM (openai-compatible fake) ----------
  # 1200ms por completion: streaming observavel no chat + janelas largas o
  # bastante para a prova de semaforo (sobreposicao ficaria evidente).
  $env:MOCK_CHAT_MS = "1200"
  $mockProc = Start-Process -FilePath "node" -ArgumentList @("smoke\mock-llm.mjs") `
    -WorkingDirectory $root -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput $mockLog -RedirectStandardError "$mockLog.err"
  $deadline = (Get-Date).AddSeconds(15); $mockOk = $false
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 400
    $out = curl.exe -s --max-time 3 -o NUL -w "%{http_code}" "http://127.0.0.1:4599/v1/models" 2>$null
    if ($out -eq "200") { $mockOk = $true; break }
    if ($mockProc.HasExited) { break }
  }
  Assert-True $mockOk "mock LLM 4599 no ar"
  if (-not $mockOk) { Show-Diagnostics; throw "mock nao subiu" }

  # ---------- server Fastify (dist) ----------
  $serverProc = Start-Process -FilePath "node" -ArgumentList @("apps\server\dist\index.js") `
    -WorkingDirectory $root -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput $serverLog -RedirectStandardError "$serverLog.err"

  $deadline = (Get-Date).AddSeconds(30); $healthOk = $false
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
    $out = curl.exe -s --max-time 5 -o NUL -w "%{http_code}" "http://127.0.0.1:3100/api/health" 2>$null
    if ($out -eq "200") { $healthOk = $true; break }
    if ($serverProc.HasExited) { break }
  }
  Assert-True $healthOk "server Fastify 3100 no ar"
  if (-not $healthOk) { Show-Diagnostics; throw "server nao subiu" }

  # ---------- status resumido (/api/status) ----------
  $statusOut = Join-Path $root "data\smoke-status.json"
  Clear-Out $statusOut
  $code = curl.exe -s -o $statusOut -w "%{http_code}" --max-time 5 "http://127.0.0.1:3100/api/status"
  Assert-True ($code -eq "200") "GET /api/status -> 200 (obtido: $code)"
  $st = Read-JsonFile $statusOut
  if ($st) {
    Assert-True ($st.server.ok -eq $true) "/api/status: server ok"
    Assert-True ($st.counts.agents -eq 6) "/api/status: 6 agentes no seed"
    Assert-True ($st.sidecar.running -eq $true -or $st.sidecar.running -eq $false) "/api/status: campo sidecar.presente"
  }

  # ---------- aguarda side-car ready (manager sobe apos o listen) ----------
  $deadline = (Get-Date).AddSeconds(60); $status = $null
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 1000
    Clear-Out $statusOut
    curl.exe -s --max-time 5 -o $statusOut "http://127.0.0.1:3100/api/sidecar/status" 2>$null
    $status = Read-JsonFile $statusOut
    if ($status -and ($status.ready -or $status.lastError)) { break }
  }
  Assert-True ($status -and $status.ready) "side-car ready"
  if (-not ($status -and $status.ready)) {
    if (Test-Path $statusOut) { Write-Host ("status: " + (Get-Content $statusOut -Raw)) }
    Show-Diagnostics
    throw "side-car nao ficou pronto"
  }
  Write-Host ("sidecar: source=$($status.binarySource) v=$($status.version) pid=$($status.pid)")

  # ---------- senha local (nunca pessoal) ----------
  Assert-True (Test-Path $pwFile) "arquivo de senha local existe"
  $pw = (Get-Content $pwFile -Raw).Trim()
  Assert-True ($pw.Length -ge 32) "senha local com tamanho minimo"
  $statusRaw = Read-Raw $statusOut
  Assert-True ($statusRaw -notmatch [regex]::Escape($pw)) "status nao vaza a senha"
  $basicSide = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("opencode:$pw"))
  $authSide = "Authorization: Basic $basicSide"

  # ---------- catalogo OpenCode (GET /api/providers/catalog) ----------
  # O registro de integracoes carrega de forma assincrona apos o side-car
  # ficar ready: polling ate openai aparecer (ou deadline).
  $catOut = Join-Path $root "data\smoke-catalog.json"
  $deadline = (Get-Date).AddSeconds(60); $catOpenai = $null; $cat = $null
  while ((Get-Date) -lt $deadline) {
    Clear-Out $catOut
    $code = curl.exe -s -o $catOut -w "%{http_code}" --max-time 30 "http://127.0.0.1:3100/api/providers/catalog?q=&limit=500"
    $cat = Read-JsonFile $catOut
    if ($code -eq "200" -and $cat) {
      $openaiCat = @($cat.data | Where-Object { $_.id -eq "openai" })
      if ($openaiCat.Count -ge 1) { $catOpenai = $openaiCat[0]; break }
    }
    Start-Sleep -Seconds 2
  }
  Assert-True ($null -ne $catOpenai) "catalog lista openai"
  if ($catOpenai) {
    Assert-True ($catOpenai.supportsKey -eq $true) "openai suporta metodo key"
    Assert-True ($catOpenai.connected -eq $false) "openai desconectado no inicio"
  }
  if ($cat) {
    Assert-True (@($cat.data | Where-Object { $_.id -in @("basalt", "qwen4", "ollama-colab") }).Count -eq 0) "catalog sem provedores pessoais"
  }
  # busca por termo
  Clear-Out $catOut
  $code = curl.exe -s -o $catOut -w "%{http_code}" --max-time 30 "http://127.0.0.1:3100/api/providers/catalog?q=openai&limit=10"
  $catQ = Read-JsonFile $catOut
  Assert-True (($code -eq "200") -and ($catQ -and @($catQ.data).Count -ge 1)) "catalog q=openai filtra (code=$code)"

  # ---------- connect builtin via chave (POST /api/providers/builtin/openai/connect) ----------
  # Retry com deadline: o registro de integracoes pode levar alguns segundos
  # para carregar apos o side-car ficar ready (404 transitorio em run fresca).
  [System.IO.File]::WriteAllText($bodyFile, '{"key":"smoke-test-key"}')
  $connOut = Join-Path $root "data\smoke-conn.json"
  $deadline = (Get-Date).AddSeconds(90); $code = "000"
  while ((Get-Date) -lt $deadline) {
    Clear-Out $connOut
    $code = curl.exe -s -o $connOut -w "%{http_code}" --max-time 20 -X POST -H "Content-Type: application/json" -d "@$bodyFile" "http://127.0.0.1:3100/api/providers/builtin/openai/connect" 2>$null
    if ($code -eq "200") { break }
    if ($code -notin @("404", "502", "000")) { break }
    Start-Sleep -Seconds 2
  }
  Assert-True ($code -eq "200") "connect openai via API -> 200 (obtido: $code)"
  if (($code -ne "200") -and (Test-Path $connOut)) {
    Write-Host ("  connect body: " + (Get-Content $connOut -Raw))
  }
  $conn = Read-JsonFile $connOut
  if ($conn) { Assert-True ($conn.ok -eq $true) "connect retorna ok=true" }

  # ---------- sync: builtin openai entra no banco ----------
  # Retry: o provider pode levar alguns segundos para aparecer no /api/provider
  # do side-car apos o connect; sincroniza ate openai aparecer em /api/providers.
  $syncOut = Join-Path $root "data\smoke-sync.json"
  $provOut = Join-Path $root "data\smoke-provider.json"
  $deadline = (Get-Date).AddSeconds(45); $openaiSynced = $false
  while ((Get-Date) -lt $deadline) {
    Clear-Out $syncOut
    $code = curl.exe -s -o $syncOut -w "%{http_code}" --max-time 120 -X POST "http://127.0.0.1:3100/api/sidecar/sync-providers"
    if ($code -eq "200") {
      Clear-Out $provOut
      curl.exe -s --max-time 10 -o $provOut "http://127.0.0.1:3100/api/providers" | Out-Null
      $provsLoop = Read-JsonFile $provOut
      if (@($provsLoop | Where-Object { $_.id -eq "openai" }).Count -eq 1) { $openaiSynced = $true; break }
    }
    Start-Sleep -Seconds 2
  }
  Assert-True $openaiSynced "openai sincronizado (presente em /api/providers)"
  $sync = Read-JsonFile $syncOut
  if ($sync) {
    Write-Host ("sync: " + (Get-Content $syncOut -Raw))
    Assert-True ($sync.inserted -ge 1 -or $sync.updated -ge 1) "sync populou builtin (inserted/updated >= 1)"
    Assert-True ($sync.models -gt 0) "sync trouxe modelos (> 0)"
  }

  # ---------- GET /api/providers: openai visivel, nunca apiKey ----------
  $provsRaw = Read-Raw $provOut
  Assert-True ($provsRaw -notmatch '"apiKey"') "/api/providers nunca expoe apiKey"
  $provs = Read-JsonFile $provOut
  $openai = @($provs | Where-Object { $_.id -eq "openai" })
  Assert-True ($openai.Count -eq 1) "openai presente em /api/providers"
  if ($openai.Count -eq 1) {
    Assert-True ($openai[0].source -eq "opencode-builtin") "openai source=opencode-builtin"
    Assert-True ($openai[0].hasApiKey -eq $false) "openai hasApiKey=false"
  }
  $personal = @($provs | Where-Object { $_.id -in @("basalt", "qwen4", "ollama-colab") })
  Assert-True ($personal.Count -eq 0) "basalt/qwen4/ollama-colab AUSENTES de /api/providers"

  # ---------- disconnect builtin (DELETE /api/providers/builtin/openai/disconnect) ----------
  $discOut = Join-Path $root "data\smoke-disconnect.json"
  Clear-Out $discOut
  $code = curl.exe -s -o $discOut -w "%{http_code}" --max-time 60 -X DELETE "http://127.0.0.1:3100/api/providers/builtin/openai/disconnect"
  Assert-True ($code -eq "200") "disconnect -> 200 (obtido: $code)"
  if ($code -eq "200") {
    $disc = Read-JsonFile $discOut
    Write-Host ("disconnect: " + (Get-Content $discOut -Raw))
    Assert-True ($disc.ok -eq $true -and $disc.removed -ge 1) "disconnect removeu >= 1 credencial"
  }
  # mirror do sync: builtin stale sai do banco (retry: o /api/provider do
  # side-car pode demorar alguns segundos para deixar de listar openai).
  $deadline = (Get-Date).AddSeconds(45); $removedOk = $false
  while ((Get-Date) -lt $deadline) {
    Clear-Out $syncOut
    $code = curl.exe -s -o $syncOut -w "%{http_code}" --max-time 120 -X POST "http://127.0.0.1:3100/api/sidecar/sync-providers"
    if ($code -eq "200") {
      $sync2 = Read-JsonFile $syncOut
      if ($sync2 -and $sync2.removedStale -ge 1) { $removedOk = $true; break }
    }
    Start-Sleep -Seconds 2
  }
  Assert-True $removedOk "sync pos-disconnect removeu builtin stale (removedStale >= 1)"
  Clear-Out $provOut
  curl.exe -s --max-time 10 -o $provOut "http://127.0.0.1:3100/api/providers" | Out-Null
  $provs2 = Read-JsonFile $provOut
  $openaiGone = @($provs2 | Where-Object { $_.id -eq "openai" })
  Assert-True ($openaiGone.Count -eq 0) "openai ausente de /api/providers apos disconnect+sync"

  # ---------- POST custom: cria + reinicia side-car + valida config ----------
  $customOut = Join-Path $root "data\smoke-custom.json"
  [System.IO.File]::WriteAllText($bodyFile,
    '{"id":"smoke-custom","name":"Smoke Custom","source":"custom","protocol":"openai-compatible","kind":"local","baseUrl":"http://127.0.0.1:4599/v1","apiKey":"smoke-key-456","models":[],"maxConcurrency":1,"enabled":true}')
  Clear-Out $customOut
  $code = curl.exe -s -o $customOut -w "%{http_code}" --max-time 150 -X POST -H "Content-Type: application/json" -d "@$bodyFile" "http://127.0.0.1:3100/api/providers"
  Assert-True ($code -eq "201") "POST custom -> 201 (obtido: $code)"
  if (($code -ne "201") -and (Test-Path $customOut)) {
    Write-Host ("  custom body: " + (Get-Content $customOut -Raw))
  }
  $custom = Read-JsonFile $customOut
  if ($custom) {
    Assert-True ($custom.source -eq "custom" -and $custom.hasApiKey -eq $true) "custom criado: source/hasApiKey corretos"
  }
  # config isolada regenerada com o provider custom
  $isoRaw = Read-Raw $isoCfg
  Assert-True ($isoRaw -match "smoke-custom") "config isolada contem smoke-custom"
  Assert-True ($isoRaw -match "127\.0\.0\.1:4599") "config isolada contem baseURL do mock"
  # side-car pronto apos o reinicio controlado
  Clear-Out $statusOut
  curl.exe -s --max-time 5 -o $statusOut "http://127.0.0.1:3100/api/sidecar/status" | Out-Null
  $status2 = Read-JsonFile $statusOut
  Assert-True ($status2 -and $status2.ready -eq $true) "side-car ready apos POST custom (restart)"
  # duplicate -> 409
  Clear-Out $customOut
  $code = curl.exe -s -o $customOut -w "%{http_code}" --max-time 10 -X POST -H "Content-Type: application/json" -d "@$bodyFile" "http://127.0.0.1:3100/api/providers"
  Assert-True ($code -eq "409") "POST custom duplicado -> 409 (obtido: $code)"

  # ---------- teste de connectivity + descoberta (mock) ----------
  $testOut = Join-Path $root "data\smoke-test.json"
  Clear-Out $testOut
  $code = curl.exe -s -o $testOut -w "%{http_code}" --max-time 15 -X POST "http://127.0.0.1:3100/api/providers/smoke-custom/test"
  Assert-True ($code -eq "200") "POST test -> 200 (obtido: $code)"
  $test = Read-JsonFile $testOut
  if ($test) {
    Write-Host ("test: ok=$($test.ok) latency=$($test.latencyMs)ms modelos=$(@($test.discoveredModels) -join ',')")
    Assert-True ($test.ok -eq $true) "test ok=true contra mock"
    Assert-True (@($test.discoveredModels) -contains "mock-model-a") "descobriu mock-model-a"
    Assert-True (@($test.discoveredModels) -contains "mock-model-b") "descobriu mock-model-b"
    Assert-True ($test.latencyMs -ge 0) "latencyMs >= 0"
  }
  # teste em builtin -> 409
  Clear-Out $testOut
  $code = curl.exe -s -o $testOut -w "%{http_code}" --max-time 10 -X POST "http://127.0.0.1:3100/api/providers/opencode/test"
  Assert-True ($code -eq "409") "test builtin -> 409 (obtido: $code)"

  # ---------- PATCH custom: grava modelos descobertos (reinicia de novo) ----------
  [System.IO.File]::WriteAllText($bodyFile,
    '{"models":[{"id":"mock-model-a","name":"Mock A","contextLimit":128000,"outputLimit":8192,"supportsImages":false,"reasoningEfforts":["low"]}]}')
  Clear-Out $customOut
  $code = curl.exe -s -o $customOut -w "%{http_code}" --max-time 150 -X PATCH -H "Content-Type: application/json" -d "@$bodyFile" "http://127.0.0.1:3100/api/providers/smoke-custom"
  Assert-True ($code -eq "200") "PATCH custom (modelos) -> 200 (obtido: $code)"
  $patched = Read-JsonFile $customOut
  if ($patched) {
    $mA = @($patched.models | Where-Object { $_.id -eq "mock-model-a" })
    Assert-True ($mA.Count -eq 1) "PATCH gravou mock-model-a"
  }
  # PATCH em builtin -> 409
  [System.IO.File]::WriteAllText($bodyFile, '{"name":"x"}')
  Clear-Out $customOut
  $code = curl.exe -s -o $customOut -w "%{http_code}" --max-time 10 -X PATCH -H "Content-Type: application/json" -d "@$bodyFile" "http://127.0.0.1:3100/api/providers/opencode"
  Assert-True ($code -eq "409") "PATCH builtin -> 409 (obtido: $code)"

  # ---------- agente aponta para o custom ----------
  [System.IO.File]::WriteAllText($bodyFile,
    '{"providerId":"smoke-custom","modelId":"mock-model-a","reasoningEffort":"low"}')
  $agentOut = Join-Path $root "data\smoke-agent.json"
  Clear-Out $agentOut
  $code = curl.exe -s -o $agentOut -w "%{http_code}" --max-time 10 -X PATCH -H "Content-Type: application/json" -d "@$bodyFile" "http://127.0.0.1:3100/api/agents/tech-lead"
  Assert-True ($code -eq "200") "PATCH tech-lead -> 200 (obtido: $code)"
  $agent = Read-JsonFile $agentOut
  if ($agent) {
    Assert-True ($agent.providerId -eq "smoke-custom" -and $agent.modelId -eq "mock-model-a" -and $agent.reasoningEffort -eq "low") "tech-lead aponta p/ custom"
  }

  # ================= ETAPA 5: scheduler + chat direto + demandas =================

  # ---------- (a) chat em agente sem provider -> 409 + nada persistido ----------
  [System.IO.File]::WriteAllText($bodyFile, '{"content":"oi"}')
  $chatOut = Join-Path $root "data\smoke-chat409.json"
  $chatHistOut = Join-Path $root "data\smoke-chat-hist.json"
  Clear-Out $chatOut
  $code = curl.exe -s -o $chatOut -w "%{http_code}" --max-time 10 -X POST -H "Content-Type: application/json" -d "@$bodyFile" "http://127.0.0.1:3100/api/agents/produto/chat"
  Assert-True ($code -eq "409") "chat sem provider -> 409 (obtido: $code)"
  Clear-Out $chatHistOut
  curl.exe -s --max-time 10 -o $chatHistOut "http://127.0.0.1:3100/api/agents/produto/chat" | Out-Null
  $hist0 = Read-JsonFile $chatHistOut
  Assert-True ($null -ne $hist0 -and @($hist0.messages).Count -eq 0) "chat 409 nao persistiu mensagem"

  # ---------- (b) vincula os 6 agentes ao mock (smoke-custom) ----------
  # PATCH de agente NAO reinicia o side-car: o scheduler passa o model
  # explicitamente no createSession (agents/system ja vem da config do boot).
  [System.IO.File]::WriteAllText($bodyFile,
    '{"providerId":"smoke-custom","modelId":"mock-model-a","reasoningEffort":"low"}')
  $linkOk = $true
  foreach ($aid in @("produto", "tech-lead", "back-end", "front-end", "qa", "devops")) {
    Clear-Out $agentOut
    $code = curl.exe -s -o $agentOut -w "%{http_code}" --max-time 10 -X PATCH -H "Content-Type: application/json" -d "@$bodyFile" "http://127.0.0.1:3100/api/agents/$aid"
    if ($code -ne "200") { $linkOk = $false; Write-Host "  link $aid -> $code" }
  }
  Assert-True $linkOk "6 agentes vinculados ao smoke-custom/mock-model-a"

  # ---------- (c) captura SSE em background (GET /api/events) ----------
  $sseProc = Start-Process -FilePath "curl.exe" `
    -ArgumentList @("-N", "-s", "--max-time", "300", "-o", $sseOut, "http://127.0.0.1:3100/api/events") `
    -PassThru -WindowStyle Hidden
  $snapOk = Wait-True { (Test-Path $sseOut) -and ((Read-Raw $sseOut) -match '"type":"state\.snapshot"') } 15
  Assert-True $snapOk "SSE /api/events: state.snapshot inicial recebido"

  # ---------- (d) chat direto tech-lead: 201 + streaming + persistencia ----------
  [System.IO.File]::WriteAllText($bodyFile,
    '{"content":"Smoke chat: responda em uma frase o que e um handoff entre agentes."}')
  Clear-Out $chatOut
  $code = curl.exe -s -o $chatOut -w "%{http_code}" --max-time 10 -X POST -H "Content-Type: application/json" -d "@$bodyFile" "http://127.0.0.1:3100/api/agents/tech-lead/chat"
  Assert-True ($code -eq "201") "POST chat tech-lead -> 201 (obtido: $code)"
  $chatDoneOk = Wait-True {
    Clear-Out $chatHistOut
    curl.exe -s --max-time 10 -o $chatHistOut "http://127.0.0.1:3100/api/agents/tech-lead/chat" | Out-Null
    $h = Read-JsonFile $chatHistOut
    ($null -ne $h) -and (@($h.messages | Where-Object { $_.role -eq "assistant" -and $_.status -eq "done" }).Count -ge 1)
  } 90
  Assert-True $chatDoneOk "chat tech-lead concluiu (assistant done no historico)"
  $hist = Read-JsonFile $chatHistOut
  if ($null -ne $hist) {
    $userMsg = @($hist.messages | Where-Object { $_.role -eq "user" })
    $asstMsg = @($hist.messages | Where-Object { $_.role -eq "assistant" })
    Assert-True (@($userMsg | Where-Object { $_.status -eq "answered" }).Count -eq 1) "chat: mensagem user 'answered'"
    Assert-True ($asstMsg.Count -ge 1 -and $asstMsg[0].status -eq "done") "chat: assistant 'done'"
    Assert-True ($asstMsg[0].content -match "Resposta do mock-model-a") "chat: resposta do mock persistida"
  } else {
    Assert-True $false "GET historico de chat do tech-lead"
  }
  # mock recebeu o prompt do chat; depois limpa o log p/ janelas limpas na prova
  $mockReqOut = Join-Path $root "data\smoke-mockreq.json"
  Clear-Out $mockReqOut
  curl.exe -s --max-time 10 -o $mockReqOut "http://127.0.0.1:4599/mock/requests" | Out-Null
  # IMPORTANTE: atribuir a variavel antes de filtrar. Usando o retorno da
  # funcao (array) direto no pipe, o Where-Object recebe UM unico objeto
  # aninhado em vez dos registros individuais - as comparacoes quebram.
  $mockParsed0 = Read-JsonFile $mockReqOut
  $mockReqs0 = @($mockParsed0 | Where-Object { $null -ne $_ })
  Assert-True (@($mockReqs0 | Where-Object { $_.promptTail -match "handoff" }).Count -ge 1) "mock recebeu o prompt do chat"
  curl.exe -s --max-time 5 -X POST "http://127.0.0.1:4599/mock/reset" | Out-Null

  # ---------- (e) demanda real: pipeline materializado com gates ----------
  New-Item -ItemType Directory -Path $repoDir -Force | Out-Null
  $repoJson = $repoDir.Replace('\', '\\')
  [System.IO.File]::WriteAllText($bodyFile,
    ('{"title":"Smoke Etapa 5","description":"Demanda de smoke do pipeline completo.","repoPath":"' + $repoJson + '"}'))
  $demandOut = Join-Path $root "data\smoke-demand.json"
  Clear-Out $demandOut
  $code = curl.exe -s -o $demandOut -w "%{http_code}" --max-time 15 -X POST -H "Content-Type: application/json" -d "@$bodyFile" "http://127.0.0.1:3100/api/demands"
  Assert-True ($code -eq "201") "POST /api/demands -> 201 (obtido: $code)"
  $created = Read-JsonFile $demandOut
  $taskIds = @{}
  if ($null -ne $created) {
    Assert-True (@($created.tasks).Count -eq 6) "demanda: 6 tasks materializadas"
    foreach ($t in $created.tasks) { $taskIds[$t.stepKey] = $t.id }
    $stOf = @{}
    foreach ($t in $created.tasks) { $stOf[$t.stepKey] = $t.status }
    Assert-True ($stOf["produto"] -eq "queued") "task produto nasce queued"
    Assert-True ($stOf["tech-lead"] -eq "queued") "task tech-lead nasce queued"
    Assert-True ($stOf["back-end"] -eq "waiting_approval") "gate back-end nasce waiting_approval"
    Assert-True ($stOf["front-end"] -eq "waiting_approval") "gate front-end nasce waiting_approval"
    Assert-True ($stOf["qa"] -eq "queued") "task qa nasce queued"
    Assert-True ($stOf["devops"] -eq "waiting_approval") "gate devops nasce waiting_approval"
    Assert-True ($created.demand.status -eq "waiting_approval") "status da demanda derivado: waiting_approval"
    Assert-True ($created.demand.repoPath -eq $repoDir) "demanda persistiu repoPath"
  } else {
    Assert-True $false "POST /api/demands devolveu corpo"
  }
  $demandId = $created.demand.id

  # ---------- (f) produto + tech-lead executam sozinhos (sem gate) ----------
  $upOk = Wait-True {
    $d = Get-DemandDetail $demandId
    ($null -ne $d) -and (@($d.tasks | Where-Object { $_.stepKey -in @("produto", "tech-lead") -and $_.status -eq "done" }).Count -eq 2)
  } 120
  Assert-True $upOk "produto + tech-lead concliram sozinhos"
  $dUp = Get-DemandDetail $demandId
  if ($null -ne $dUp) {
    $tProduto = @($dUp.tasks | Where-Object { $_.stepKey -eq "produto" })[0]
    $tTech = @($dUp.tasks | Where-Object { $_.stepKey -eq "tech-lead" })[0]
    Assert-True (-not [string]::IsNullOrWhiteSpace($tProduto.result)) "produto tem resultado gravado"
    Assert-True (-not [string]::IsNullOrWhiteSpace($tTech.result)) "tech-lead tem resultado gravado"
  }

  # ---------- (g) aprova back-end + front-end no mesmo tick: prova de semaforo ----------
  $apprOut = Join-Path $root "data\smoke-approve.json"
  Clear-Out $apprOut
  $code = curl.exe -s -o $apprOut -w "%{http_code}" --max-time 10 -X POST "http://127.0.0.1:3100/api/tasks/$($taskIds['back-end'])/approve"
  Assert-True ($code -eq "200") "approve back-end -> 200 (obtido: $code)"
  Clear-Out $apprOut
  $code = curl.exe -s -o $apprOut -w "%{http_code}" --max-time 10 -X POST "http://127.0.0.1:3100/api/tasks/$($taskIds['front-end'])/approve"
  Assert-True ($code -eq "200") "approve front-end -> 200 (obtido: $code)"
  $appr = Read-JsonFile $apprOut
  if ($null -ne $appr) { Assert-True ($appr.status -eq "queued") "approve deixa a task queued (obtido: $($appr.status))" }

  $bothOk = Wait-True {
    $d2 = Get-DemandDetail $demandId
    ($null -ne $d2) -and (@($d2.tasks | Where-Object { $_.stepKey -in @("back-end", "front-end") -and $_.status -eq "done" }).Count -eq 2)
  } 120
  Assert-True $bothOk "back-end + front-end done apos approve"

  # Semaforo (maxConcurrency=1): janelas [startedAt, endedAt] dos requests do
  # mock para back-end e front-end NUNCA podem se sobrepor.
  Clear-Out $mockReqOut
  curl.exe -s --max-time 10 -o $mockReqOut "http://127.0.0.1:4599/mock/requests" | Out-Null
  # Atribuir a variavel antes de filtrar: o retorno da funcao (array) usado
  # direto no pipe chega como UM unico objeto aninhado - sem isso, $mockReqs
  # viraria @(array) e as comparacoes de janelas abaixo quebrariam.
  $mockParsed = Read-JsonFile $mockReqOut
  $mockReqs = @($mockParsed | Where-Object { $null -ne $_ })
  # Dump diagnostico: forma + janela + inicio do promptHead de cada registro.
  Write-Host "  --- registros do mock pos-demanda ---"
  foreach ($r in $mockReqs) {
    if ($r -is [string] -or $null -eq $r) { Write-Host "  rec <?>: $r"; continue }
    $rHead = $r.promptHead
    $head80 = if ($rHead -is [string]) { $rHead.Substring(0, [Math]::Min(80, $rHead.Length)) } else { "(tipo: $($rHead.GetType().Name))" }
    Write-Host ("  rec id=$($r.id) janela [$($r.startedAt) -> $($r.endedAt)] head='$head80'")
  }
  # Assert de forma: cada registro precisa ser um objeto com campos escalares
  # (evita comparacao cega se o parse vier com estrutura inesperada). endedAt
  # pode ser null: request ainda em voo na captura (qa ja roda assim que
  # back-end/front-end terminam - a prova de semaforo so exige be/fe fechadas).
  $badShape = @($mockReqs | Where-Object {
      ($_ -isnot [System.Management.Automation.PSCustomObject]) -or
      ($null -eq $_.startedAt) -or ($_.startedAt -isnot [long]) -or
      ($null -ne $_.endedAt -and $_.endedAt -isnot [long])
    })
  Assert-True ($badShape.Count -eq 0) "mock: forma dos registros ok (bad=$($badShape.Count))"
  $beReqs = @($mockReqs | Where-Object { (Get-StepKey $_.promptHead) -eq "back-end" })
  $feReqs = @($mockReqs | Where-Object { (Get-StepKey $_.promptHead) -eq "front-end" })
  Assert-True ($beReqs.Count -ge 1) "mock: request do back-end registrado ($($beReqs.Count))"
  Assert-True ($feReqs.Count -ge 1) "mock: request do front-end registrado ($($feReqs.Count))"
  Assert-True (@(@($beReqs + $feReqs) | Where-Object { $null -eq $_.endedAt }).Count -eq 0) "mock: requests de back-end/front-end encerrados (endedAt)"
  $overlap = $false
  foreach ($a in $beReqs) {
    foreach ($b in $feReqs) {
      if ([long]$a.startedAt -lt [long]$b.endedAt -and [long]$b.startedAt -lt [long]$a.endedAt) { $overlap = $true }
    }
  }
  Assert-True (-not $overlap) "SEMAFORO: back-end e front-end nunca simultaneos (maxConcurrency=1)"
  foreach ($r in (@($beReqs + $feReqs) | Sort-Object startedAt)) {
    $head60 = $r.promptHead.Substring(0, [Math]::Min(60, $r.promptHead.Length))
    Write-Host ("  janela [$($r.startedAt) -> $($r.endedAt)] $head60...")
  }

  # ---------- (h) qa done -> devops gate -> abort -> retry -> demanda done ----------
  $qaOk = Wait-True {
    $d3 = Get-DemandDetail $demandId
    ($null -ne $d3) -and
      (@($d3.tasks | Where-Object { $_.stepKey -eq "qa" -and $_.status -eq "done" }).Count -eq 1) -and
      (@($d3.tasks | Where-Object { $_.stepKey -eq "devops" -and $_.status -eq "waiting_approval" }).Count -eq 1)
  } 120
  Assert-True $qaOk "qa done + devops aguardando aprovacao"

  $devopsId = $taskIds["devops"]
  Clear-Out $apprOut
  $code = curl.exe -s -o $apprOut -w "%{http_code}" --max-time 15 -X POST "http://127.0.0.1:3100/api/tasks/$devopsId/abort"
  Assert-True ($code -eq "200") "abort devops -> 200 (obtido: $code)"
  $aborted = Read-JsonFile $apprOut
  if ($null -ne $aborted) { Assert-True ($aborted.task.status -eq "blocked") "abort em gate devolve blocked (obtido: $($aborted.task.status))" }
  $d4 = Get-DemandDetail $demandId
  if ($null -ne $d4) {
    $tDev = @($d4.tasks | Where-Object { $_.stepKey -eq "devops" })[0]
    Assert-True ($tDev.errorMessage -match "^abortado pelo") "devops errorMessage 'abortado pelo usuario'"
  }

  Clear-Out $apprOut
  $code = curl.exe -s -o $apprOut -w "%{http_code}" --max-time 10 -X POST "http://127.0.0.1:3100/api/tasks/$devopsId/retry"
  Assert-True ($code -eq "200") "retry devops -> 200 (obtido: $code)"
  $retried = Read-JsonFile $apprOut
  if ($null -ne $retried) { Assert-True ($retried.status -eq "queued") "retry devops -> queued (obtido: $($retried.status))" }

  $finOk = Wait-True {
    $d5 = Get-DemandDetail $demandId
    ($null -ne $d5) -and ($d5.demand.status -eq "done")
  } 120
  Assert-True $finOk "demanda completa: status done"
  $dFinal = Get-DemandDetail $demandId
  if ($null -ne $dFinal) {
    Assert-True (@($dFinal.tasks | Where-Object { $_.status -ne "done" }).Count -eq 0) "todas as 6 tasks done"
  }
  $script:e5Done = $true

  # ---------- (i) para a captura SSE e valida os eventos ----------
  Start-Sleep -Seconds 2
  if ($sseProc -and -not $sseProc.HasExited) { Stop-Process -Id $sseProc.Id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  $sseText = ""
  if (Test-Path $sseOut) { $sseText = [System.IO.File]::ReadAllText($sseOut, [System.Text.Encoding]::UTF8) }
  $dataLines = @($sseText -split "`n" | Where-Object { $_.StartsWith("data: ") })
  $events = @()
  foreach ($line in $dataLines) {
    try { $events += ($line.Substring(6) | ConvertFrom-Json) } catch { }
  }
  Assert-True ($events.Count -gt 0) "SSE: eventos capturados ($($events.Count))"
  if ($events.Count -gt 0) {
    Assert-True ($events[0].type -eq "state.snapshot") "SSE: primeiro evento e state.snapshot"
    Assert-True (@($events[0].payload.agents).Count -eq 6) "SSE: snapshot traz os 6 agentes"
    $deltas = @($events | Where-Object { $_.type -eq "chat.delta" -and $_.payload.agentId -eq "tech-lead" })
    Assert-True ($deltas.Count -ge 1) "SSE: chat.delta streaming do tech-lead ($($deltas.Count))"
    $states = @($events | Where-Object { $_.type -eq "agent.state" -and $_.payload.agentId -eq "tech-lead" })
    Assert-True (@($states | Where-Object { $_.payload.state -eq "thinking" }).Count -ge 1) "SSE: agent.state thinking (tech-lead)"
    Assert-True (@($states | Where-Object { $_.payload.state -eq "idle" }).Count -ge 1) "SSE: agent.state idle (tech-lead)"
    $chatDoneEv = @($events | Where-Object { $_.type -eq "chat.done" -and $_.payload.agentId -eq "tech-lead" })
    Assert-True ($chatDoneEv.Count -ge 1 -and $chatDoneEv[0].payload.ok -eq $true) "SSE: chat.done ok=true (tech-lead)"
    $handoffs = @($events | Where-Object { $_.type -eq "handoff" })
    $pairs = @(
      @("produto", "tech-lead"), @("tech-lead", "back-end"), @("tech-lead", "front-end"),
      @("back-end", "qa"), @("front-end", "qa"), @("qa", "devops")
    )
    foreach ($p in $pairs) {
      $hit = @($handoffs | Where-Object { $_.payload.fromAgentId -eq $p[0] -and $_.payload.toAgentId -eq $p[1] }).Count
      Assert-True ($hit -ge 1) "SSE: handoff $($p[0]) -> $($p[1])"
    }
    $devBlockedEv = @($events | Where-Object { $_.type -eq "task.updated" -and $_.payload.taskId -eq $devopsId -and $_.payload.status -eq "blocked" }).Count
    Assert-True ($devBlockedEv -ge 1) "SSE: task.updated blocked (devops abortado)"
    $devDoneEv = @($events | Where-Object { $_.type -eq "task.updated" -and $_.payload.taskId -eq $devopsId -and $_.payload.status -eq "done" }).Count
    Assert-True ($devDoneEv -ge 1) "SSE: task.updated done (devops reexecutado)"
  }

  # ---------- DELETE custom (adiado): affectedAgents=6 + agentes resetados ----------
  $delOut = Join-Path $root "data\smoke-delete.json"
  Clear-Out $delOut
  $code = curl.exe -s -o $delOut -w "%{http_code}" --max-time 150 -X DELETE "http://127.0.0.1:3100/api/providers/smoke-custom"
  Assert-True ($code -eq "200") "DELETE custom -> 200 (obtido: $code)"
  if ($code -eq "200") {
    $del = Read-JsonFile $delOut
    Write-Host ("delete: " + (Get-Content $delOut -Raw))
    Assert-True ($del.deleted -eq $true) "delete retorna deleted=true"
    Assert-True ($del.affectedAgents -eq 6) "delete: affectedAgents=6 (todos vinculados na Etapa 5)"
  }
  Clear-Out $agentOut
  curl.exe -s --max-time 10 -o $agentOut "http://127.0.0.1:3100/api/agents/tech-lead" | Out-Null
  $agent2 = Read-JsonFile $agentOut
  if ($null -ne $agent2) {
    Assert-True ($null -eq $agent2.providerId) "tech-lead.providerId resetado p/ null"
    Assert-True ($null -eq $agent2.modelId) "tech-lead.modelId resetado p/ null"
    Assert-True ($null -eq $agent2.reasoningEffort) "tech-lead.reasoningEffort resetado p/ null"
  } else {
    Assert-True $false "GET /api/agents/tech-lead pos-delete"
  }
  # DELETE inexistente -> 404
  Clear-Out $delOut
  $code = curl.exe -s -o $delOut -w "%{http_code}" --max-time 10 -X DELETE "http://127.0.0.1:3100/api/providers/smoke-custom"
  Assert-True ($code -eq "404") "DELETE custom inexistente -> 404 (obtido: $code)"
  # config isolada pos-delete: smoke-custom saiu
  $isoRaw2 = Read-Raw $isoCfg
  Assert-True ($isoRaw2 -notmatch "smoke-custom") "config isolada pos-delete sem smoke-custom"
  # side-car pronto apos o reinicio controlado do delete (applyCustomChange awaited)
  Clear-Out $statusOut
  curl.exe -s --max-time 5 -o $statusOut "http://127.0.0.1:3100/api/sidecar/status" | Out-Null
  $status3 = Read-JsonFile $statusOut
  Assert-True ($null -ne $status3 -and $status3.ready -eq $true) "side-car ready apos DELETE custom"

  # ---------- isolamento: log do side-car sem home real ----------
  # Padrao 'Users[\\/]+marco' cobre barra simples e escape JSON (\\).
  if (Test-Path $oclog) {
    $homeHits = @(Get-Content $oclog | Select-String 'Users[\\/]+marco')
    Assert-True ($homeHits.Count -eq 0) "log do side-car sem C:\Users\marco"
    if ($homeHits.Count -gt 0) { $homeHits | Select-Object -First 5 | ForEach-Object { Write-Host ("  hit: " + $_) } }
  } else {
    Assert-True $false "log do side-car existe ($oclog)"
  }

  # ---------- isolamento: config carregada sem dir do usuario ----------
  $cfgOut = Join-Path $root "data\smoke-config.json"
  Clear-Out $cfgOut
  curl.exe -s --max-time 15 -o $cfgOut -H $authSide "http://127.0.0.1:4097/api/config?location%5Bdirectory%5D=$enc" | Out-Null
  $cfgRaw = Read-Raw $cfgOut
  Assert-True ($cfgRaw -notmatch 'Users[\\/]+marco') "/api/config sem refs ao home real"
} finally {
  Write-Host "--- encerramento ---"
  if ($sseProc -and -not $sseProc.HasExited) { Stop-Process -Id $sseProc.Id -Force -ErrorAction SilentlyContinue }
  Stop-Server
  Stop-Mock
  # Limpeza dos dados de teste no banco (server ja descido: sem lock WAL):
  # apaga demands/tasks/events/chat_messages e reseta provider/sessao/estado
  # dos agentes. A contagem 'pre' prova que os eventos persistiram.
  $dbFile = Join-Path $root "data\orq-open.db"
  if (Test-Path $dbFile) {
    # Guarda: sob EAP=Stop, stderr de comando nativo mesclado (2>&1) vira
    # erro fatal no PS 5.1; o cleanup roda com Continue.
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $cleanupOut = ((node (Join-Path $root "smoke\cleanup-db.mjs") 2>&1) -join " ")
    $ErrorActionPreference = $prevEap
    Write-Host "cleanup-db: $cleanupOut"
    if ($script:e5Done) {
      Assert-True ($cleanupOut -match "pre demands=1 tasks=6 events=[1-9][0-9]* chat=2") "cleanup: pre-contagem coerente (1 demanda, 6 tasks, events>0, 2 mensagens)"
      Assert-True ($cleanupOut -match "post demands=0 tasks=0 events=0 chat=0") "cleanup: tabelas de teste zeradas"
      Assert-True ($cleanupOut -match "agentesComProvider=0") "cleanup: agentes sem provider"
    }
  }
  # Seguranca contra orfaos: o opencode.exe real pode ter se desacoplado da
  # arvore do server; mata qualquer listener nas portas antes de conferir.
  Clear-Port 3100
  Clear-Port 4097
  Clear-Port 4599
  $free3100 = Wait-Port 3100 10
  $free4097 = Wait-Port 4097 10
  $free4599 = Wait-Port 4599 10
  Write-Host "porta 3100 livre: $free3100"
  Write-Host "porta 4097 livre: $free4097"
  Write-Host "porta 4599 livre: $free4599"
  if (-not $free3100 -or -not $free4097 -or -not $free4599) { $script:failures++ }
  if ($script:failures -gt 0) { Show-Diagnostics }
  # cleanup final dos artefatos temporarios
  Get-ChildItem $dataDir -Filter "smoke-*.json" -ErrorAction SilentlyContinue | Remove-Item -Force
  Clear-Out $bodyFile
  Clear-Out $sseOut
  if (Test-Path $repoDir) { Remove-Item $repoDir -Recurse -Force }
  Write-Host "=== smoke: falhas=$($script:failures) ==="
}
if ($script:failures -gt 0) { exit 1 }
exit 0