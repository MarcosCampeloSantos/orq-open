# Smoke test da Etapa 4 (ASCII-only): API de provedores + fluxo custom completo.
# Sequencia: limpa portas/home -> sobe mock LLM (4599) -> sobe server (dist) ->
# sidecar ready -> catalogo OpenCode -> connect builtin (chave) -> sync ->
# disconnect builtin (credenciais) -> sync (mirror remove builtin stale) ->
# POST custom (reinicia side-car + valida config) -> teste de connectivity
# (descobre 2 modelos do mock) -> PATCH modelos -> agente aponta p/ custom ->
# DELETE custom (affectedAgents=1, agente resetado) -> provas de isolamento.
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

$script:failures = 0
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
function Clear-Out($path) { if (Test-Path $path) { Remove-Item $path -Force } }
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
  foreach ($f in @($serverLog, "$serverLog.err", $sidecarLog, "$sidecarLog.err", $mockLog, "$mockLog.err")) {
    if (Test-Path $f) { Remove-Item $f -Force }
  }
  New-Item -ItemType Directory -Path (Join-Path $root "data\logs") -Force | Out-Null
  Get-ChildItem $dataDir -Filter "smoke-*.json" -ErrorAction SilentlyContinue | Remove-Item -Force

  # ---------- inits ----------
  Assert-True (-not (Get-NetTCPConnection -LocalPort 3100 -State Listen -ErrorAction SilentlyContinue)) "porta 3100 livre antes do start"
  Assert-True (-not (Get-NetTCPConnection -LocalPort 4097 -State Listen -ErrorAction SilentlyContinue)) "porta 4097 livre antes do start"
  Assert-True (-not (Get-NetTCPConnection -LocalPort 4599 -State Listen -ErrorAction SilentlyContinue)) "porta 4599 livre antes do start"

  # ---------- mock LLM (openai-compatible fake) ----------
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

  # ---------- DELETE custom: affectedAgents=1 + agente resetado ----------
  $delOut = Join-Path $root "data\smoke-delete.json"
  Clear-Out $delOut
  $code = curl.exe -s -o $delOut -w "%{http_code}" --max-time 150 -X DELETE "http://127.0.0.1:3100/api/providers/smoke-custom"
  Assert-True ($code -eq "200") "DELETE custom -> 200 (obtido: $code)"
  if ($code -eq "200") {
    $del = Read-JsonFile $delOut
    Write-Host ("delete: " + (Get-Content $delOut -Raw))
    Assert-True ($del.deleted -eq $true) "delete retorna deleted=true"
    Assert-True ($del.affectedAgents -eq 1) "delete: affectedAgents=1"
  }
  Clear-Out $agentOut
  curl.exe -s --max-time 10 -o $agentOut "http://127.0.0.1:3100/api/agents/tech-lead" | Out-Null
  $agent2 = Read-JsonFile $agentOut
  if ($agent2) {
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
  Stop-Server
  Stop-Mock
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
  Write-Host "=== smoke: falhas=$($script:failures) ==="
}
if ($script:failures -gt 0) { exit 1 }
exit 0