# setup-motor.ps1 - prepara o binario do motor (OpenCode) para o orq-open.
#
# O SidecarManager resolve o motor nesta ordem:
#   1) runtime/opencode.exe   (portable - preferido)
#   2) %OPENCODE_BIN%
#   3) PATH (opencode.exe / shim npm do pacote @opencode/cli)
#
# Este script encontra o binario (runtime -> OPENCODE_BIN -> PATH, seguindo o
# shim npm ate o opencode.exe real), COPIA para runtime\opencode.exe (deixa o
# projeto portable - runtime/ e ignorado pelo git) e valida com --version.
# Com -NoCopy apenas valida e reporta a origem (nada e copiado).
# Se nada for encontrado, mostra como instalar (npm install -g @opencode/cli).
#
# Uso:
#   .\setup-motor.ps1           # encontra, copia para runtime\ e valida
#   .\setup-motor.ps1 -NoCopy   # apenas valida e reporta a origem

param([switch]$NoCopy)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $root) { $root = (Get-Location).Path }
$runtimeDir = Join-Path $root "runtime"
$runtimeExe = Join-Path $runtimeDir "opencode.exe"

# Valida um executavel do motor rodando --version. EAP=Continue durante a
# chamada: stderr nativo sob EAP=Stop vira erro terminante (NativeCommandError).
function Test-ValidMotor([string]$exe) {
  if (-not $exe -or -not (Test-Path $exe)) { return $false }
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  $out = $null
  try {
    $out = & $exe --version 2>$null
    $ok = ($LASTEXITCODE -eq 0)
  } catch {
    $ok = $false
  } finally {
    $ErrorActionPreference = $prev
  }
  if ($ok -and $out) {
    Write-Host ("  versao: {0}" -f ($out | Select-Object -First 1))
  }
  return $ok
}

# Shim npm (opencode.cmd/.bat sem extension): o exe real fica em
# node_modules\@opencode\cli\bin\opencode.exe ao lado do shim, ou o proprio
# shim referencia o caminho - tenta os dois.
function Resolve-ShimExe([string]$shimPath) {
  $shimDir = Split-Path -Parent $shimPath
  $deterministic = Join-Path $shimDir "node_modules\@opencode\cli\bin\opencode.exe"
  if (Test-Path $deterministic) { return $deterministic }
  $content = Get-Content $shimPath -Raw -ErrorAction SilentlyContinue
  if ($content) {
    $m = [regex]::Match($content, '"([^"]*opencode\.exe)"')
    if ($m.Success) {
      $target = $m.Groups[1].Value -replace '%dp0%', $shimDir
      if (Test-Path $target) { return $target }
    }
  }
  return $null
}

Write-Host "Procurando o motor (OpenCode)..."

# 1) runtime/opencode.exe ja pronto.
if (Test-ValidMotor $runtimeExe) {
  Write-Host "Motor ja pronto em runtime\opencode.exe."
  exit 0
}

# 2) OPENCODE_BIN e 3) PATH (exe direto, depois shims npm).
$candidate = $null
if ($env:OPENCODE_BIN -and (Test-Path $env:OPENCODE_BIN)) {
  $candidate = $env:OPENCODE_BIN
}
if (-not $candidate) {
  $cmdExe = Get-Command "opencode.exe" -ErrorAction SilentlyContinue
  if ($cmdExe) { $candidate = $cmdExe.Source }
}
if (-not $candidate) {
  foreach ($shim in @("opencode.cmd", "opencode.bat", "opencode")) {
    $found = Get-Command $shim -ErrorAction SilentlyContinue
    if ($found) {
      $exe = Resolve-ShimExe $found.Source
      if ($exe) {
        $candidate = $exe
      } else {
        Write-Host ("Shim encontrado em {0}, mas o exe real nao foi derivado." -f $found.Source)
        Write-Host "O app consegue usa-lo via PATH (funciona); para portable, reinstale @opencode/cli."
        if (-not $NoCopy) { Write-Host "(sem copia - nada a fazer)" }
        exit 0
      }
      break
    }
  }
}

if (-not $candidate) {
  Write-Host "Motor (OpenCode) NAO encontrado em runtime\, OPENCODE_BIN nem PATH."
  Write-Host ""
  Write-Host "Instale com:  npm install -g @opencode/cli"
  Write-Host "e rode novamente:  .\setup-motor.ps1"
  exit 1
}

if (-not (Test-ValidMotor $candidate)) {
  Write-Host ("ERRO: candidato {0} nao executou --version com sucesso." -f $candidate)
  exit 1
}

if ($NoCopy) {
  Write-Host ("Motor encontrado em: {0} (modo -NoCopy: nada copiado)." -f $candidate)
  exit 0
}

if (-not (Test-Path $runtimeDir)) { New-Item -ItemType Directory -Path $runtimeDir | Out-Null }
$sizeMb = [math]::Round((Get-Item $candidate).Length / 1MB, 1)
Write-Host ("Copiando {0} MB para runtime\opencode.exe ..." -f $sizeMb)
Copy-Item $candidate $runtimeExe -Force
if (Test-ValidMotor $runtimeExe) {
  Write-Host "Motor pronto: runtime\opencode.exe (origem: $candidate)."
  exit 0
}

Write-Host "ERRO: a copia em runtime\ nao validou - removendo."
Remove-Item $runtimeExe -Force -ErrorAction SilentlyContinue
exit 1
