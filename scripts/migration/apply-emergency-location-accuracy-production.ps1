param([Parameter(Mandatory=$true)][string]$VerifiedBackupTime)
$ErrorActionPreference = 'Stop'
$previousBackup = [Environment]::GetEnvironmentVariable('DOSEBUDDY_VERIFIED_BACKUP_TIME', 'Process')
$secure = Read-Host 'Enter TiDB Cloud password for the dosebuddy database (input hidden)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
try {
  $env:DOSEBUDDY_VERIFIED_BACKUP_TIME = $VerifiedBackupTime
  $password | & node (Join-Path $PSScriptRoot 'apply-emergency-location-accuracy-production.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'Production accuracy migration stopped; review the preflight result before retrying.' }
} finally {
  [Environment]::SetEnvironmentVariable('DOSEBUDDY_VERIFIED_BACKUP_TIME', $previousBackup, 'Process')
  $password = $null
  $secure.Dispose()
}
