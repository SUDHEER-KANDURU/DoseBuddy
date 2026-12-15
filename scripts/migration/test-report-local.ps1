$ErrorActionPreference = 'Stop'
$repository = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$secret = Read-Host 'Enter LOCAL MySQL root password for 127.0.0.1:3306 only (input hidden)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try {
    $env:DOSEBUDDY_LOCAL_MYSQL_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    Push-Location $repository
    try {
        & node .\scripts\migration\test-report-local.mjs
        if ($LASTEXITCODE -ne 0) { throw 'Local disposable doctor report integration test failed.' }
    } finally { Pop-Location }
} finally {
    Remove-Item Env:DOSEBUDDY_LOCAL_MYSQL_PASSWORD -ErrorAction SilentlyContinue
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
