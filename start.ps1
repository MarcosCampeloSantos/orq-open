# start.ps1 - reinicia o dev do orq-open (verifica, derruba, sobe de novo).
#
# 1) Descobre o que ja esta rodando:
#    - processos escutando nas portas do projeto: 3100 (API), 5173 (Vite),
#      4097 (side-car opencode serve);
#    - processos com "orq-open" na linha de comando (pnpm/tsx/vite/node do repo).
# 2) Derruba tudo (arvore completa, taskkill /T /F) e espera as portas liberarem.
# 3) Sobe o app:
#    - padrao: "pnpm dev" em primeiro plano (Ctrl+C encerra);
#    - -Prod: modo de producao ("pnpm start" = build + server servindo o web
#      buildado; Web+API em http://127.0.0.1:3100, sem Vite);
#    - -Detach: em background; espera /api/health (dev: + pagina do Vite) e
#      sai (logs em data\dev.log|prod.log / .err).
# Pre-checada: avisa se o motor (OpenCode) nao for encontrado (aponta para
# setup-motor.ps1); nao bloqueia a subida.
#
# Uso:
#   .\start.ps1           # derruba o que estiver rodando e sobe o dev no terminal
#   .\start.ps1 -Detach   # idem, mas em background (aguarda health e sai)
#   .\start.ps1 -Prod     # modo de producao (Web+API na 3100) no terminal
#   .\start.ps1 -Prod -Detach   # producao em background
#   .\start.ps1 -Stop     # apenas derruba (nao sobe nada)
#
# Obs.: a porta 4599 (mock LLM do smoke.ps1) NAO e tocada por este script.

param(
  [switch]$Detach,
  [switch]$Stop,
  [switch]$Prod
)

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $scriptDir) { $scriptDir = (Get-Location).Path }
$root = $scriptDir
$Ports = @(3100, 5173, 4097)
$SelfPid = $PID

# Nomes permitidos para o criterio "linha de comando contem orq-open"
# (evita matar processo aleatorio que cite o path, ex.: editor de texto).
# opencode.exe fica FORA da lista de proposito: o sidecar do projeto e pego
# pela porta 4097, e nao queremos matar outra sessao opencode do usuario.
$CmdlineAllowlist = @("node.exe", "cmd.exe", "conhost.exe", "pnpm.exe", "npm.exe", "sh.exe", "bash.exe")

function Get-PortOwners([int]$port) {
  # Cast p/ [int]: OwningProcess vem UInt32 e, sem o cast, vira chave
  # distinta no hashtable de seeds (int vs uint) -> PID duplicado na lista.
  return @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique |
    ForEach-Object { [int]$_ })
}

# taskkill tolerante: "process not found" e' race inofensiva (outro seed ja
# derrubou a arvore via /T antes). E' preciso rodar com EAP=Continue porque,
# sob EAP=Stop, o stderr do taskkill ("ERROR: ... not found") vira erro
# terminante (NativeCommandError) e aborta o script no meio da derrubada.
function Stop-Tree([int]$procId) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  taskkill /PID $procId /T /F 2>&1 | Out-Null
  $ErrorActionPreference = $prev
}

# ---- 1. descoberta ----
$all = @(Get-CimInstance Win32_Process)
$byPid = @{}
foreach ($p in $all) { $byPid[[int]$p.ProcessId] = $p }

# Ancestrais do proprio script (nunca se matar).
$ancestors = @{}
$cursor = $SelfPid
while ($cursor -and -not $ancestors.ContainsKey($cursor)) {
  $ancestors[$cursor] = $true
  $proc = $byPid[$cursor]
  if (-not $proc) { break }
  $cursor = [int]$proc.ParentProcessId
}

$seeds = @{}
foreach ($p in $all) {
  $pkey = [int]$p.ProcessId
  if ($seeds.ContainsKey($pkey) -or $ancestors.ContainsKey($pkey)) { continue }
  $cl = $p.CommandLine
  if ($cl -and $cl -like "*orq-open*" -and ($CmdlineAllowlist -contains $p.Name)) {
    $seeds[$pkey] = $p.Name
  }
}
foreach ($port in $Ports) {
  foreach ($opid in (Get-PortOwners $port)) {
    if ($seeds.ContainsKey($opid) -or $ancestors.ContainsKey($opid)) { continue }
    $pname = "?"
    if ($byPid.ContainsKey($opid)) { $pname = $byPid[$opid].Name }
    else {
      # PID do lado do processo (ex.: opencode.exe do side-car) pode nao
      # aparecer no Win32_Process; busca o nome via Get-Process.
      $gp = Get-Process -Id $opid -ErrorAction SilentlyContinue
      if ($gp) { $pname = $gp.ProcessName }
    }
    $seeds[$opid] = $pname
  }
}

# ---- 2. derrubada ----
if ($seeds.Count -eq 0) {
  Write-Host "Nada rodando - subindo do zero."
}
else {
  Write-Host "Processos do projeto encontrados:"
  foreach ($k in ($seeds.Keys | Sort-Object)) {
    Write-Host ("  derrubando {0} (pid {1})" -f $seeds[$k], $k)
    Stop-Tree $k
  }
  # Espera as portas liberarem (ate ~10s).
  $deadline = (Get-Date).AddSeconds(10)
  $busy = $true
  while ((Get-Date) -lt $deadline) {
    $busy = $false
    foreach ($port in $Ports) {
      if ((Get-PortOwners $port).Count -gt 0) { $busy = $true }
    }
    if (-not $busy) { break }
    Start-Sleep -Milliseconds 400
  }
  if ($busy) {
    Write-Host "AVISO: porta ainda ocupada apos 10s:"
    foreach ($port in $Ports) {
      foreach ($opid in (Get-PortOwners $port)) { Write-Host "  porta $port -> pid $opid" }
    }
    exit 1
  }
  Write-Host "Portas liberadas."
}

if ($Stop) {
  Write-Host "Stop: nada a subir."
  exit 0
}

# ---- pre-checada do motor (nao bloqueia a subida) ----
# Sem binario do OpenCode o app sobe, mas os agentes ficam offline.
$motorOk = $false
if (Test-Path (Join-Path $root "runtime\opencode.exe")) {
  $motorOk = $true
} elseif ($env:OPENCODE_BIN -and (Test-Path $env:OPENCODE_BIN)) {
  $motorOk = $true
} else {
  foreach ($c in @("opencode.exe", "opencode.cmd", "opencode.bat", "opencode")) {
    if (Get-Command $c -ErrorAction SilentlyContinue) { $motorOk = $true; break }
  }
}
if (-not $motorOk) {
  Write-Host "AVISO: motor (OpenCode) nao encontrado - rode .\setup-motor.ps1."
  Write-Host "       O app sobe, mas os agentes ficarao offline ate la."
}

# ---- 3. subida ----
Set-Location $root
$pnpmCmd = "pnpm.cmd"
if (-not (Get-Command $pnpmCmd -ErrorAction SilentlyContinue)) { $pnpmCmd = "pnpm" }
$pnpmScript = "dev"
if ($Prod) { $pnpmScript = "start" }   # pnpm start = build + server servindo o web

if (-not $Detach) {
  Write-Host "Subindo 'pnpm $pnpmScript' (Ctrl+C para encerrar)..."
  & $pnpmCmd $pnpmScript
  exit $LASTEXITCODE
}

# --- modo Detach ---
$dataDir = Join-Path $root "data"
if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir | Out-Null }
if ($Prod) {
  $logOut = Join-Path $dataDir "prod.log"
  $logErr = Join-Path $dataDir "prod.log.err"
} else {
  $logOut = Join-Path $dataDir "dev.log"
  $logErr = Join-Path $dataDir "dev.log.err"
}
foreach ($f in @($logOut, $logErr)) {
  if (Test-Path $f) { Remove-Item $f -Force }
}

$devProc = Start-Process -FilePath $pnpmCmd -ArgumentList $pnpmScript -WorkingDirectory $root `
  -PassThru -WindowStyle Hidden `
  -RedirectStandardOutput $logOut -RedirectStandardError $logErr

function Wait-Http([string]$url, [int]$timeoutSec, $proc) {
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  while ((Get-Date) -lt $deadline) {
    if ($proc.HasExited) { return $false }
    $code = curl.exe -s --max-time 5 -o NUL -w "%{http_code}" $url 2>$null
    if ($code -eq "200") { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

if ($Prod) {
  # Producao: o proprio server serve o web buildado - Web+API na 3100.
  # O timeout maior cobre o build inicial do "pnpm start".
  Write-Host "Aguardando Web+API em http://127.0.0.1:3100/api/health ..."
  $apiOk = Wait-Http "http://127.0.0.1:3100/api/health" 180 $devProc
  $webOk = $true
} else {
  Write-Host "Aguardando API em http://127.0.0.1:3100/api/health ..."
  $apiOk = Wait-Http "http://127.0.0.1:3100/api/health" 90 $devProc
  # Vite dev sobe em "localhost" que aqui resolve so' para ::1 (IPv6) ->
  # probe via 127.0.0.1 daria connection refused; usar hostname localhost.
  Write-Host "Aguardando Vite em http://localhost:5173 ..."
  $webOk = Wait-Http "http://localhost:5173/" 60 $devProc
}

if ($apiOk -and $webOk) {
  Write-Host ""
  if ($Prod) {
    Write-Host "Producao no ar (background):"
    Write-Host "  Web+API: http://127.0.0.1:3100"
  } else {
    Write-Host "Dev no ar (background):"
    Write-Host "  Web: http://localhost:5173"
    Write-Host "  API: http://127.0.0.1:3100/api/health"
  }
  Write-Host ("  Logs: data\{0} / data\{1}" -f (Split-Path $logOut -Leaf), (Split-Path $logErr -Leaf))
  Write-Host "  Para derrubar/reiniciar: .\start.ps1"
  exit 0
}

# Falhou: derruba o que sobrou (evita half-start) e mostra o log.
Write-Host "Falha ao subir - derrubando processos..."
Stop-Tree $devProc.Id
foreach ($port in $Ports) {
  foreach ($opid in (Get-PortOwners $port)) { Stop-Tree $opid }
}
Write-Host ("--- data\{0} (tail) ---" -f (Split-Path $logOut -Leaf))
if (Test-Path $logOut) { Get-Content $logOut -Tail 20 }
Write-Host ("--- data\{0} (tail) ---" -f (Split-Path $logErr -Leaf))
if (Test-Path $logErr) { Get-Content $logErr -Tail 20 }
exit 1
