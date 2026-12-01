@echo off
setlocal enabledelayedexpansion
title Captionist - Install

rem ---------------------------------------------------------------------------
rem  Captionist installer for Windows.
rem  Copies the panel into Premiere's user extension folder and tells CEP that
rem  unsigned extensions are allowed to load. Nothing needs admin rights,
rem  because everything lives under the current user's AppData.
rem
rem  Switches:  /silent    no prompts, no pause at the end
rem ---------------------------------------------------------------------------

set "EXT_ID=com.niterix.captionist"
set "DEST=%APPDATA%\Adobe\CEP\extensions\%EXT_ID%"
set "SILENT=0"

for %%A in (%*) do (
  if /i "%%~A"=="/silent" set "SILENT=1"
)

echo.
echo  ===========================================
echo    Captionist for Premiere Pro
echo  ===========================================
echo.

rem --- locate the payload ----------------------------------------------------
set "SRC="
if exist "%~dp0extension\CSXS\manifest.xml" set "SRC=%~dp0extension"
if not defined SRC if exist "%~dp0..\..\extension\CSXS\manifest.xml" set "SRC=%~dp0..\..\extension"
if not defined SRC if exist "%~dp0..\extension\CSXS\manifest.xml" set "SRC=%~dp0..\extension"

if not defined SRC (
  echo  [X] Could not find the "extension" folder next to this installer.
  echo      Keep Install-Windows.bat in the same folder as "extension".
  goto :fail
)

rem --- is Premiere running? --------------------------------------------------
tasklist /fi "imagename eq Adobe Premiere Pro.exe" 2>nul | find /i "Adobe Premiere Pro.exe" >nul
if not errorlevel 1 (
  echo  [!] Premiere Pro is open. The panel will only appear after you restart it.
  echo.
)

rem --- copy ------------------------------------------------------------------
echo  Installing to:
echo    %DEST%
echo.

rem The speech model (640 MB) is kept across updates: set it aside, replace
rem everything else, put it back.
set "KEEP=%DEST%-model-keep"
if exist "%DEST%\models" (
  if exist "%KEEP%" rd /s /q "%KEEP%" 2>nul
  move "%DEST%\models" "%KEEP%" >nul
)
if exist "%DEST%" (
  rd /s /q "%DEST%" 2>nul
)
mkdir "%DEST%" 2>nul
xcopy "%SRC%\*" "%DEST%\" /e /i /q /y >nul
if errorlevel 1 (
  echo  [X] Copy failed. Close Premiere Pro and run this again.
  if exist "%KEEP%" if not exist "%DEST%\models" move "%KEEP%" "%DEST%\models" >nul
  goto :fail
)
if exist "%KEEP%" (
  if exist "%DEST%\models" rd /s /q "%DEST%\models" 2>nul
  move "%KEEP%" "%DEST%\models" >nul
  echo  [ok] Kept the speech model you already had - nothing to download again.
)
echo  [ok] Panel files copied.

rem --- allow unsigned extensions --------------------------------------------
for %%V in (6 7 8 9 10 11 12) do (
  reg add "HKCU\Software\Adobe\CSXS.%%V" /v PlayerDebugMode /t REG_SZ /d 1 /f >nul 2>&1
)
echo  [ok] Unsigned extensions enabled for CEP 6-12.

rem --- bundled tools ----------------------------------------------------------
rem Both programs ship inside the extension; only the speech model (data, not
rem code) is downloaded later. An installer that fetched an executable into an
rem app folder would look exactly like a dropper to heuristic antivirus.
set "MISSING="
if not exist "%DEST%\bin\ffmpeg.exe"      set "MISSING=!MISSING! ffmpeg"
if not exist "%DEST%\bin\sherpa-onnx-offline.exe" set "MISSING=!MISSING! sherpa-onnx-offline"

if defined MISSING (
  echo  [!] These bundled tools are missing:!MISSING!
  echo      Captionist will not be able to transcribe. Re-download the release
  echo      from https://github.com/NiteRix/Captionist/releases
) else (
  echo  [ok] ffmpeg and the speech engine are bundled.
)

echo.
echo  The first time you open the panel it downloads its speech model
echo  (about 640 MB, once). The Setup.exe does this during installation.

rem ---------------------------------------------------------------------------
:done
echo.
echo  ===========================================
echo    Done.
echo.
echo    Restart Premiere Pro, then open:
echo      Window  ^>  Extensions  ^>  Captionist
echo  ===========================================
echo.
if "%SILENT%"=="0" pause
exit /b 0

:fail
echo.
if "%SILENT%"=="0" pause
exit /b 1
