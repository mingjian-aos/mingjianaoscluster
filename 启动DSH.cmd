@echo off
title DSH Cluster - CLOSE THIS WINDOW TO STOP
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo ============================================================
  echo  Node.js not found in PATH.
  echo  Install Node.js 24.9+ first, then double-click this script again.
  echo ============================================================
  pause
  exit /b 1
)

node "%~dp0run.mjs" %*
echo.
echo DSH stopped.
pause >nul
