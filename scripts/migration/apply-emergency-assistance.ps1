$ErrorActionPreference = 'Stop'
$confirmation = Read-Host 'Type APPLY_DOSEBUDDY_EMERGENCY_ASSISTANCE_PRODUCTION to continue'
if ($confirmation -cne 'APPLY_DOSEBUDDY_EMERGENCY_ASSISTANCE_PRODUCTION') { throw 'Emergency migration was not confirmed.' }
$secure = Read-Host 'Enter TiDB Cloud password for dosebuddy only (input hidden)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
try {
  $password | & node (Join-Path $PSScriptRoot 'apply-emergency-assistance.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'Production emergency migration stopped. Do not push the Worker until the database gate passes.' }
} finally {
  $password = $null
  $secure.Dispose()
}
