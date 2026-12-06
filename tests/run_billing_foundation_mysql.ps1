param(
    [Parameter(Mandatory = $true)]
    [string]$MySqlExecutable,
    [ValidateSet('foundation','backend','ui')]
    [string]$Suite = 'foundation'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$mysql = (Resolve-Path -LiteralPath $MySqlExecutable).Path
$client = Join-Path (Split-Path -Parent $mysql) 'mysql.exe'
if (!(Test-Path -LiteralPath $client -PathType Leaf)) {
    throw 'The mysql.exe client beside the approved mysqld.exe is required for isolation preflight.'
}
$versionOutput = (& $mysql --no-defaults --version 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $versionOutput -notmatch 'Ver 8\.4\.') {
    throw 'The isolated fixture requires a MySQL 8.4 LTS server binary.'
}
$pathTrimChars = [char[]]@([char]92, [char]47)
$approvedTempRoot = [IO.Path]::GetFullPath('E:\EchoTrace-RC-v8-verification\temp').TrimEnd($pathTrimChars)
$fixtureRoot = [IO.Path]::GetTempPath()
$fixtureRootFull = [IO.Path]::GetFullPath($fixtureRoot).TrimEnd($pathTrimChars)
$tempRootMatches = [string]::Equals($fixtureRootFull, $approvedTempRoot, [StringComparison]::OrdinalIgnoreCase)
if (-not $tempRootMatches) {
    throw "Fixture temp root is not the approved E: directory: $fixtureRootFull"
}
foreach ($variable in @('TEMP','TMP','TMPDIR')) {
    $configured = [Environment]::GetEnvironmentVariable($variable)
    $configuredMatches = $configured -and [string]::Equals(
        [IO.Path]::GetFullPath($configured).TrimEnd($pathTrimChars),
        $approvedTempRoot, [StringComparison]::OrdinalIgnoreCase)
    if (-not $configuredMatches) {
        throw "Process $variable does not resolve to the approved E: temp directory."
    }
}
$fixture = Join-Path $fixtureRoot ('echotrace-billing-' + [Guid]::NewGuid().ToString('N'))
if (Test-Path -LiteralPath $fixture) { throw 'Generated fixture path already exists; refusing to reuse it.' }
if ($fixture -notmatch '^E:\\EchoTrace-RC-v8-verification\\temp\\echotrace-billing-[a-f0-9]{32}$') {
    throw 'Generated fixture path is outside the approved unique E: fixture namespace.'
}
New-Item -ItemType Directory -Path $fixture | Out-Null
$datadir = Join-Path $fixture 'data'
$log = Join-Path $fixture 'mysql.log'

$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
try { $port = $listener.LocalEndpoint.Port } finally { $listener.Stop() }
if ($port -lt 20000) { throw 'Unexpected fixture port' }

$fixtureOptions = @('--innodb-buffer-pool-size=32M', '--performance-schema=OFF', '--max-connections=16')
& $mysql --no-defaults --initialize-insecure @fixtureOptions "--datadir=$datadir" "--log-error=$fixture/init.log"
if ($LASTEXITCODE -ne 0) { throw "Fixture initialization failed. See $fixture/init.log." }
$server = Start-Process -FilePath $mysql -ArgumentList (@(
    '--no-defaults', '--no-monitor', "--datadir=`"$datadir`"", "--log-error=`"$log`"",
    "--port=$port", '--bind-address=127.0.0.1', '--mysqlx=OFF'
) + $fixtureOptions) -PassThru -WindowStyle Hidden

$previousPort = $env:ECHOTRACE_BILLING_FIXTURE_PORT
$previousDatadir = $env:ECHOTRACE_BILLING_FIXTURE_DATADIR
$previousBrowser = $env:ECHOTRACE_BILLING_FIXTURE_UI
try {
    $ready = $false
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        $server.Refresh()
        if ($server.HasExited) { break }
        if ((Test-Path -LiteralPath $log) -and
            (Select-String -LiteralPath $log -Pattern "ready for connections.*port: $port" -Quiet)) {
            $ready = $true
            break
        }
        Start-Sleep -Milliseconds 250
    }
    if (!$ready) { throw "Disposable MySQL did not bind to its loopback port. See $log." }

    $server.Refresh()
    if ($server.HasExited) { throw 'Disposable MySQL exited before the isolation preflight.' }
    $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $($server.Id)"
    $processMatches = $processInfo -and (Test-Path -LiteralPath $processInfo.ExecutablePath -PathType Leaf) `
        -and [string]::Equals((Resolve-Path -LiteralPath $processInfo.ExecutablePath).Path, $mysql,
            [StringComparison]::OrdinalIgnoreCase)
    if (-not $processMatches) {
        throw 'Running process image does not match the approved mysqld.exe.'
    }
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction Stop)
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1' -or [int]$listeners[0].OwningProcess -ne [int]$server.Id) {
        throw 'Fixture port is not owned exclusively by this MySQL process on 127.0.0.1.'
    }
    $clientArgs = @('--no-defaults','--protocol=TCP','--host=127.0.0.1',"--port=$port",'--user=root',
        '--batch','--skip-column-names',
        '--execute=SELECT @@datadir, @@port, @@global.bind_address, VERSION(), COALESCE(DATABASE(), "NULL")')
    $probeErrorLog = Join-Path $fixture 'preflight-client-stderr.log'
    $mysqlPwdWasSet = Test-Path Env:MYSQL_PWD
    $mysqlPwd = if ($mysqlPwdWasSet) { $env:MYSQL_PWD } else { $null }
    try {
        Remove-Item Env:MYSQL_PWD -ErrorAction SilentlyContinue
        $probe = @(& $client @clientArgs 2> $probeErrorLog)
        $probeExitCode = $LASTEXITCODE
    } finally {
        if ($mysqlPwdWasSet) { $env:MYSQL_PWD = $mysqlPwd }
        else { Remove-Item Env:MYSQL_PWD -ErrorAction SilentlyContinue }
    }
    if ($probeExitCode -ne 0 -or $probe.Count -ne 1) {
        throw 'Could not verify the isolated MySQL connection target before tests.'
    }
    $target = $probe[0] -split "`t", 5
    $expectedData = [IO.Path]::GetFullPath($datadir).TrimEnd($pathTrimChars)
    $actualData = ([string]$target[0]).Replace('\\', '\').Replace('/', '\').TrimEnd($pathTrimChars)
    $expectedPhysicalData = $expectedData
    $expectedDrive = [IO.Path]::GetPathRoot($expectedData)
    $drivePrefix = $expectedDrive.TrimEnd('\')
    $driveMappingPattern = '^' + [regex]::Escape($drivePrefix) + '\\: =>'
    $driveMapping = (& subst) | Where-Object { $_ -match $driveMappingPattern } | Select-Object -First 1
    if ($driveMapping) {
        # MySQL reports the backing path for SUBST drives while callers and PHP
        # may retain the drive alias. Compare both using the mapping target.
        $mappingTarget = ($driveMapping -replace ($driveMappingPattern + '\s*'), '').TrimEnd($pathTrimChars)
        $relativeData = $expectedData.Substring($expectedDrive.Length)
        $expectedPhysicalData = Join-Path $mappingTarget $relativeData
    }
    $expectedPhysicalData = $expectedPhysicalData.Replace('/', '\').TrimEnd($pathTrimChars)
    $dataMatches = [string]::Equals($actualData, $expectedData, [StringComparison]::OrdinalIgnoreCase) `
        -or [string]::Equals($actualData, $expectedPhysicalData, [StringComparison]::OrdinalIgnoreCase)
    if ($target.Count -ne 5 -or -not $dataMatches -or [int]$target[1] -ne $port -or $target[2] -ne '127.0.0.1' -or $target[3] -notmatch '^8\.4\.' -or $target[4] -ne 'NULL') {
        "Isolation probe: actual_datadir=$actualData; expected_datadir=$expectedPhysicalData; port=$($target[1]); bind=$($target[2]); version=$($target[3]); database=$($target[4])"
        throw 'MySQL datadir, port, bind address, version, or default database failed isolation verification.'
    }
    "Isolation preflight: PID=$($server.Id); executable=$mysql; datadir=$actualData; port=$port; bind=127.0.0.1; version=$($target[3]); database=NULL"

    $env:ECHOTRACE_BILLING_FIXTURE_PORT = "$port"
    $env:ECHOTRACE_BILLING_FIXTURE_DATADIR = $datadir
    "Fixture: $fixture (127.0.0.1:$port)"
    $env:ECHOTRACE_BILLING_FIXTURE_UI = if ($Suite -eq 'ui') { '1' } else { '0' }
    $testFile = if ($Suite -eq 'foundation') { 'billing_foundation_mysql.php' } else { 'billing_backend_mysql.php' }
    php (Join-Path $PSScriptRoot $testFile)
    if ($LASTEXITCODE -ne 0) { throw "Billing fixture failed: PHP exit $LASTEXITCODE." }
    'Billing fixture exit: 0'
} finally {
    $env:ECHOTRACE_BILLING_FIXTURE_PORT = $previousPort
    $env:ECHOTRACE_BILLING_FIXTURE_DATADIR = $previousDatadir
    $env:ECHOTRACE_BILLING_FIXTURE_UI = $previousBrowser
    $server.Refresh()
    if (!$server.HasExited) {
        Stop-Process -InputObject $server
        if (!$server.WaitForExit(8000)) { throw 'Disposable MySQL process did not terminate.' }
    }
}
