@echo off
rem ------------------------------------------------------------------
rem  miyoushe.bat -- thin launcher for the Miyoushe check-in tool.
rem  Pure ASCII only (so file encoding never matters). It hands over
rem  to the PowerShell entry script miyoushe.ps1, which:
rem    - detects manual mode (interactive menu: C=checkin, L=login,
rem      D=diag, E=clear all credentials, Q=quit -- five options;
rem      an earlier revision had only four, without E)
rem      vs automatic mode (first arg "auto" / env MIYOUSH_AUTO /
rem      non-interactive stdin, e.g. Task Scheduler)
rem    - checks Node.js availability and offers winget install
rem      only in interactive sessions
rem    - drives miyoushe.js for the selected action
rem  Menu D also runs an API self-check (checkapi): probes each game's sign-in
rem  endpoint for reachability; DS signature pair validity is determined by
rem  actual checkin results (credential-less probes cannot verify the pair).
rem  Offers an interactive fix (checkapi fix) when endpoints are unreachable.
rem  Scheduled tasks should call this script with the argument: auto
rem ------------------------------------------------------------------
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0miyoushe.ps1" %*
exit /b %errorlevel%