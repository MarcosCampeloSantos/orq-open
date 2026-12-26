@echo off
rem start.bat - atalho para o start.ps1 (verifica, derruba e sobe o dev do orq-open).
rem
rem Uso (duplo clique ou no terminal, na raiz do repo):
rem   start.bat            -> derruba o que estiver rodando e sobe o dev no terminal
rem   start.bat -Detach    -> sobe em background (espera health e a janela fecha)
rem   start.bat -Stop      -> apenas derruba
rem
rem Quaisquer argumentos sao repassados ao start.ps1.

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
exit /b %ERRORLEVEL%
