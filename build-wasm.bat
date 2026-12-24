@echo off
setlocal
cd /d "%~dp0rust"
where cargo >nul 2>nul
if errorlevel 1 (
  echo Error: Rust/Cargo belum terpasang. Pasang Rust stable terlebih dahulu.
  exit /b 1
)
rustup target add wasm32-unknown-unknown
if errorlevel 1 exit /b 1
set "RUSTFLAGS=%RUSTFLAGS% -C link-arg=--export-memory"
cargo build --release --target wasm32-unknown-unknown
if errorlevel 1 exit /b 1
copy /Y "target\wasm32-unknown-unknown\release\bds_decoder.wasm" "%~dp0web\bds_decoder.wasm" >nul
if errorlevel 1 exit /b 1
echo WASM dibuat di web\bds_decoder.wasm
endlocal
