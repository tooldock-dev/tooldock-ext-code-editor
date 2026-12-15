@echo off
rem devloop 啟動腳本（Windows）。JVM 參數說明見 bin/devloop。
setlocal
set "DIR=%~dp0"
set "JAR=%DIR%devloop.jar"
if not exist "%JAR%" set "JAR=%DIR%..\target\devloop.jar"
if not exist "%JAR%" (
  echo 找不到 devloop.jar，請先在 java-devloop 執行 mvn package 1>&2
  exit /b 1
)
set "JAVA=java"
if defined JAVA_HOME set "JAVA=%JAVA_HOME%\bin\java"
if not defined DEVLOOP_JAVA_OPTS set "DEVLOOP_JAVA_OPTS=-Xms8m -Xmx256m -XX:+UseG1GC -XX:MaxHeapFreeRatio=20 -XX:MinHeapFreeRatio=10 -XX:TieredStopAtLevel=1"
"%JAVA%" %DEVLOOP_JAVA_OPTS% -Dstdout.encoding=UTF-8 -jar "%JAR%" %*
