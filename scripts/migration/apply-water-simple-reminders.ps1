$ErrorActionPreference = 'Stop'
$secure = Read-Host 'Enter TiDB Cloud password for dosebuddy only (input hidden)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
try {
  $password | & node (Join-Path $PSScriptRoot 'apply-water-simple-reminders.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'Production water reminder migration stopped or failed.' }
} finally {
  $password = $null
  $secure.Dispose()
}
