@echo off
setlocal
cd /d "%~dp0" || goto fail
if not exist "public\index.html" if exist "LG+\server.js" cd /d "%~dp0LG+"
echo Project: %CD%
for %%F in (public\index.html public\lg.svg public\logo.png server.js market.js auth.js store.js games.txt apps.txt smoke.cjs package.json) do (
 if not exist "%%F" (
  echo Missing %%F - put Publish.cmd next to server.js and public.
  goto fail
 )
)
if /I "%~1"=="--check" (
 tar.exe -czf NUL public server.js market.js auth.js store.js games.txt apps.txt smoke.cjs package.json
 if errorlevel 1 goto fail
 echo Archive check OK. Nothing uploaded.
 exit /b 0
)
echo Lutrix Game - publish THIS folder to lutrixgame.ru
echo The site will restart; beta access will need a new login.
choice /C YN /M "Publish now"
if errorlevel 2 exit /b 0
for /f "delims=" %%A in ('powershell.exe -NoProfile -Command "(Get-NetIPAddress -InterfaceAlias Ethernet -AddressFamily IPv4 -AddressState Preferred | Select-Object -First 1).IPAddress"') do set "BIND=%%A"
if not defined BIND goto fail
if not exist "%USERPROFILE%\.ssh\lutrix_nano" goto fail
set "BASE=%TEMP%\lutrix-%RANDOM%-%RANDOM%"
tar.exe -czf "%BASE%.tgz" public server.js market.js auth.js store.js games.txt apps.txt smoke.cjs package.json
if errorlevel 1 goto fail
pushd "%TEMP%"
echo 81.29.131.7 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ6pSh5FsQ3PNNrniVHEuinjRuv7p/UIGAeoA8SRgh0F>"%BASE%.host"
for %%H in ("%BASE%.host") do set "HOSTS=%%~nxH"
set "OPTS=-o BindAddress=%BIND% -o UserKnownHostsFile=%HOSTS% -o StrictHostKeyChecking=yes -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=10"
scp.exe %OPTS% -i "%USERPROFILE%\.ssh\lutrix_nano" "%BASE%.tgz" root@81.29.131.7:/root/lutrix-upload.tar.gz
if errorlevel 1 goto fail
ssh.exe %OPTS% -i "%USERPROFILE%\.ssh\lutrix_nano" root@81.29.131.7 bash /root/lutrix-deploy.sh
if errorlevel 1 goto fail
popd
echo SUCCESS
pause
exit /b 0
:fail
echo FAILED - check the output above.
pause
exit /b 1
