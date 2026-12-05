@echo off
setlocal
node "%~dp0..\scripts\wait-client.mjs" %*
exit /b %ERRORLEVEL%
