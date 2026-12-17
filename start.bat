@echo off
rem Starts the GLM host. Double-click this file, or run it from a terminal.
cd /d "%~dp0"
where uv >nul 2>nul
if errorlevel 1 (
  echo uv is not installed. Follow step 1 in README.md, then open a new terminal.
  pause
  exit /b 1
)
uv run python run.py
pause
