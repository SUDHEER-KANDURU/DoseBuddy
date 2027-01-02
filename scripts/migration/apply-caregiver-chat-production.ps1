param([Parameter(Mandatory=$true)][string]$VerifiedBackupTime)
$ErrorActionPreference = 'Stop'
$backup = [DateTimeOffset]::MinValue
if (-not [DateTimeOffset]::TryParse($VerifiedBackupTime, [ref]$backup)) {
  throw 'Enter the completed TiDB backup timestamp with its UTC offset.'
}
$age = [DateTimeOffset]::UtcNow - $backup.ToUniversalTime()
if ($age.TotalSeconds -lt 0 -or $age.TotalHours -gt 24) {
  throw 'Production chat migration stopped: a completed backup within 24 hours is required.'
}
$previousBackup = [Environment]::GetEnvironmentVariable('DOSEBUDDY_VERIFIED_BACKUP_TIME', 'Process')
$secure = Read-Host 'Enter TiDB Cloud password for the dosebuddy database (input hidden)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
try {
  $env:DOSEBUDDY_VERIFIED_BACKUP_TIME = $backup.ToString('o')
  $password | & node (Join-Path $PSScriptRoot 'apply-caregiver-chat-production.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'Production chat migration stopped; inspect the STOP line before retrying.' }
} finally {
  [Environment]::SetEnvironmentVariable('DOSEBUDDY_VERIFIED_BACKUP_TIME', $previousBackup, 'Process')
  $password = $null
  $secure.Dispose()
}
