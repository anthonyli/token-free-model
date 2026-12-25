# Run only on a disposable Windows runner. Setup registers shortcuts and an
# uninstaller for the current user. Never install over a developer's copy.
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Requires a GitHub-hosted Windows runner' }
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$base = Join-Path $PWD "dist/installers/$version/TFM-$version-windows-amd64"
$temp = Join-Path $env:RUNNER_TEMP "TF 验证 $([guid]::NewGuid())"
$portable = Join-Path $temp 'Portable'
$installed = Join-Path $temp 'Installed'
$work = Join-Path $temp 'User settings'
New-Item -Type Directory $portable,$work | Out-Null
$env:TOKEN_FREE_MODEL_HOME = $work
$env:PUBLIC_CATALOG = '0'
$env:KILO_FREE = '0'
$env:OLLAMA_BASE_URL = 'off'
$env:LMSTUDIO_BASE_URL = 'off'
$env:LOCAL_BASE_URL = 'off'
$env:GATEWAY_LOCAL_NO_KEY = '1'

function Test-Desktop([string]$dir) {
    $exe = Join-Path $dir 'TF.exe'
    $node = Join-Path $dir 'runtime/node.exe'
    if ((Get-Content "$dir/gateway/package.json" -Raw | ConvertFrom-Json).version -ne $version) { throw 'Wrong version' }
    if ((& $node -p 'process.platform + "/" + process.arch') -ne 'win32/x64') { throw 'Wrong runtime' }
    & $node "$dir/runtime/node_modules/npm/bin/npm-cli.js" --version
    if ($LASTEXITCODE) { throw 'Bundled npm did not start' }
    & $node "$dir/gateway/bin/server.js" offers | Out-Null
    if ($LASTEXITCODE) { throw 'Bundled gateway failed' }
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $env:PORT = [string]$listener.LocalEndpoint.Port
    $listener.Stop()
    $url = "http://127.0.0.1:$env:PORT"
    $app = Start-Process -FilePath $exe -WorkingDirectory $temp -PassThru
    try {
        $deadline = [DateTime]::UtcNow.AddSeconds(45)
        do {
            Start-Sleep -Milliseconds 500
            $app.Refresh()
            if ($app.HasExited) { throw "TF exited with code $($app.ExitCode)" }
            $health = $null
            try { $health = Invoke-RestMethod "$url/healthz" -TimeoutSec 2 -NoProxy } catch {}
            if ($health.status -eq 'ok' -and $app.MainWindowHandle -ne 0 -and $app.Responding) { break }
            if ([DateTime]::UtcNow -gt $deadline) { throw "TF not ready. Window '$($app.MainWindowTitle)' health '$($health.status)'" }
        } while ($true)
        $catalog = Invoke-RestMethod "$url/v1/models" -TimeoutSec 5 -NoProxy
        if ($catalog.data.id -notcontains 'auto') { throw 'Missing auto model' }
        $child = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($app.Id) AND Name='node.exe'"
        if ($child.ExecutablePath -notcontains $node) { throw 'Gateway did not use the bundled runtime' }
        Write-Host "TF $version started and served /v1/models from $dir"
        if (!$app.CloseMainWindow() -or !$app.WaitForExit(15000)) { throw 'TF did not exit normally' }
        if ($app.ExitCode -ne 0) { throw "Unexpected exit code $($app.ExitCode)" }
        if (Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue) { throw 'Orphaned gateway' }
    } finally {
        if (!$app.HasExited) { taskkill /PID $app.Id /T /F }
    }
}

# Windows tar may replace Chinese characters in -C paths with question marks.
[IO.Compression.ZipFile]::ExtractToDirectory("$base.zip", $portable)
Test-Desktop $portable
$setup = Start-Process -FilePath "$base-setup.exe" -ArgumentList "/S /D=$installed" -PassThru -Wait
if ($setup.ExitCode) { throw "Setup failed: $($setup.ExitCode)" }
foreach ($file in 'TF.exe','gateway/bin/server.js','runtime/node.exe') {
    if ((Get-FileHash "$installed/$file").Hash -ne (Get-FileHash "$portable/$file").Hash) { throw "Different copies of $file" }
}
Test-Desktop $installed
$uninstall = Start-Process "$installed/Uninstall.exe" -ArgumentList '/S' -PassThru -Wait
if ($uninstall.ExitCode -or (Test-Path "$installed/TF.exe")) { throw 'Uninstall failed' }
if (!(Test-Path "$work/.tfm")) { throw 'Missing user settings after uninstall' }
foreach ($file in (Get-Item "$base-setup.exe","$base.zip")) {
    $hash = (Get-FileHash $file.FullName).Hash.ToLowerInvariant()
    "$($file.Name) ($($file.Length) bytes) SHA256 $hash" | Tee-Object -FilePath $env:GITHUB_STEP_SUMMARY -Append
}
