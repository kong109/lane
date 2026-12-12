@echo off
rem pstack-lane-launcher
setlocal DisableDelayedExpansion
for %%I in (node.exe) do set "lane_node=%%~$PATH:I"
if not defined lane_node (
  echo lane: node not found on PATH 1>&2
  exit /b 127
)
"%lane_node%" "%~dp0..\scripts\lane.mjs" %*
exit /b %ERRORLEVEL%
