$ErrorActionPreference = 'Stop'
$email = (Read-Host 'Enter the signed-in DoseBuddy email address').Trim().ToLowerInvariant()
if ($email -notmatch '^[^\s@]+@[^\s@]+\.[^\s@]+$') { throw 'Enter a valid account email.' }
$secure = Read-Host 'Enter TiDB password for the existing dosebuddy instance (hidden)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
try {
  @{ email = $email; password = $password } | ConvertTo-Json -Compress | & node (Join-Path $PSScriptRoot 'check-tidb-production-push.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'Production push check stopped; it made no database changes.' }
} finally {
  $password = $null
  $secure.Dispose()
}
