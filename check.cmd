@echo off
rem Builds the Rust part and writes all messages to build.log (so Claude can read the errors).
set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
where cargo >nul 2>nul
if errorlevel 1 (
  echo Rust is not installed: %USERPROFILE%\.cargo\bin\cargo.exe not found > "%~dp0build.log"
  echo RUST NOT FOUND - install it from https://rustup.rs
  pause
  exit /b 1
)
cd /d "%~dp0"
node scripts\authlib.mjs
if errorlevel 1 (echo AUTHLIB DOWNLOAD FAILED & pause & exit /b 1)
cd /d "%~dp0src-tauri"
cargo build > "%~dp0build.log" 2>&1
if errorlevel 1 (echo BUILD FAILED - see build.log) else (echo BUILD OK)
pause
