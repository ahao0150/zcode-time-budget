: << 'CMDBLOCK'
@echo off
REM Cross-platform launcher for the time-budget hooks (same trick as the official design plugin).
REM On Windows cmd.exe runs the batch part below. On macOS and Linux the shell treats the first
REM line as a no-op, skips the block, and runs the POSIX part at the bottom of this file.
REM The launcher only locates a Node runtime and runs time-budget.mjs. If none is found it
REM exits 0 quietly, so a missing runtime never blocks the session or a tool call.
REM
REM Usage: run-hook.cmd rules, prompt, pretool, tool, toolfail or doctor
REM Runtime lookup order:
REM   1. ZCODE_TIME_BUDGET_NODE    a node executable you chose (path)
REM   2. node on PATH
REM   3. ZCode's bundled runtime, Windows only. Set ZCODE_TIME_BUDGET_NO_BUNDLED to skip it.

if "%~1"=="" exit /b 0
set "TB_SCRIPT=%~dp0time-budget.mjs"
set "TB_MODE=%~1"

if defined ZCODE_TIME_BUDGET_NODE if exist "%ZCODE_TIME_BUDGET_NODE%" (
    "%ZCODE_TIME_BUDGET_NODE%" "%TB_SCRIPT%" %TB_MODE%
    exit /b 0
)

where node >nul 2>nul
if not errorlevel 1 (
    node "%TB_SCRIPT%" %TB_MODE%
    exit /b 0
)

if defined ZCODE_TIME_BUDGET_NO_BUNDLED exit /b 0

set "TB_ZCODE="
if exist "%LOCALAPPDATA%\Programs\ZCode\ZCode.exe" set "TB_ZCODE=%LOCALAPPDATA%\Programs\ZCode\ZCode.exe"
if not defined TB_ZCODE if exist "%ProgramFiles%\ZCode\ZCode.exe" set "TB_ZCODE=%ProgramFiles%\ZCode\ZCode.exe"
if defined TB_ZCODE (
    set "ELECTRON_RUN_AS_NODE=1"
    "%TB_ZCODE%" "%TB_SCRIPT%" %TB_MODE%
    exit /b 0
)
exit /b 0
CMDBLOCK

# POSIX part (macOS, Linux, or Git Bash on Windows). Same lookup order minus the bundled runtime.
launcher=$0
mode=$1
[ -n "$mode" ] || exit 0
# Backslashes (Git Bash passes Windows paths) confuse dirname, so normalize them first.
launcher=$(printf '%s' "$launcher" | tr '\\' '/') || exit 0
script_dir=$(CDPATH= cd -- "$(dirname -- "$launcher")" && pwd) || exit 0
script="$script_dir/time-budget.mjs"

run_with() {
    [ -n "$1" ] && [ -x "$1" ] || return 1
    "$1" "$script" "$mode"
    return 0
}

if [ -n "$ZCODE_TIME_BUDGET_NODE" ] && run_with "$ZCODE_TIME_BUDGET_NODE"; then exit 0; fi
if command -v node >/dev/null 2>&1 && run_with "$(command -v node)"; then exit 0; fi
exit 0
