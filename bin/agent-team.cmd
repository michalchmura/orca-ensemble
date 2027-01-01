@echo off
rem The Agent Team plugin's command for agents whose shell is PowerShell or cmd on Windows; bin\agent-team is the
rem same command for Git Bash and other POSIX shells. See `agent-team help`.
setlocal
set "AGENT_TEAM_SCRIPT=%~dp0..\dist\agent-team.cjs"
where /q node
if not errorlevel 1 goto node
if not defined AGENT_TEAM_NODE goto none
if not exist "%AGENT_TEAM_NODE%" goto none
rem The compiled runtime Orca ships is no Node: it runs a script only through its run-script child.
for %%I in ("%AGENT_TEAM_NODE%") do set "AGENT_TEAM_NODE_NAME=%%~nI"
if /i "%AGENT_TEAM_NODE_NAME:~0,12%"=="orca-runtime" goto runtime
set "ELECTRON_RUN_AS_NODE=1"
"%AGENT_TEAM_NODE%" "%AGENT_TEAM_SCRIPT%" %*
exit /b %errorlevel%
:runtime
"%AGENT_TEAM_NODE%" --orca-internal-child run-script "%AGENT_TEAM_SCRIPT%" %*
exit /b %errorlevel%
:node
node "%AGENT_TEAM_SCRIPT%" %*
exit /b %errorlevel%
:none
echo agent-team: no Node.js found to run the command. 1>&2
exit /b 2
