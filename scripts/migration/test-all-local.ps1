$ErrorActionPreference = 'Stop'
$repository = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$checks = @('auth', 'dose', 'emergency', 'report', 'stock', 'streak', 'symptom', 'water')
$previousPassword = [Environment]::GetEnvironmentVariable('DOSEBUDDY_LOCAL_MYSQL_PASSWORD', 'Process')
$secret = Read-Host 'Enter LOCAL MySQL root password for 127.0.0.1:3306 only (input hidden)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try {
    $env:DOSEBUDDY_LOCAL_MYSQL_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    Push-Location $repository
    try {
        $failed = @()
        foreach ($check in $checks) {
            Write-Output "LOCAL_INTEGRATION_START $check"
            & node ".\scripts\migration\test-$check-local.mjs"
            if ($LASTEXITCODE -ne 0) {
                $failed += $check
                Write-Output "LOCAL_INTEGRATION_FAILED $check"
            } else {
                Write-Output "LOCAL_INTEGRATION_PASS $check"
            }
        }
        if ($failed.Count) { throw "LOCAL_INTEGRATION_SUMMARY failed=$($failed -join ',') passed=$($checks.Count - $failed.Count)" }
        Write-Output "LOCAL_INTEGRATION_ALL_PASS count=$($checks.Count)"
    } finally { Pop-Location }
} finally {
    [Environment]::SetEnvironmentVariable('DOSEBUDDY_LOCAL_MYSQL_PASSWORD', $previousPassword, 'Process')
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
