$ErrorActionPreference = 'Stop'
$repository = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$previousPassword = [Environment]::GetEnvironmentVariable('DOSEBUDDY_LOCAL_MYSQL_PASSWORD', 'Process')
$secret = Read-Host 'Enter LOCAL MySQL root password for 127.0.0.1:3306 only (input hidden)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try {
    $env:DOSEBUDDY_LOCAL_MYSQL_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    Push-Location $repository
    try {
        & node .\scripts\migration\test-water-local.mjs
        if ($LASTEXITCODE -ne 0) { throw 'Local disposable water integration test failed.' }
    } finally { Pop-Location }
} finally {
    [Environment]::SetEnvironmentVariable('DOSEBUDDY_LOCAL_MYSQL_PASSWORD', $previousPassword, 'Process')
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
