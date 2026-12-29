$ErrorActionPreference = 'Stop'
$approval = Read-Host 'Type APPLY_DOSEBUDDY_CAREGIVER_HEALTH_SHARING_PRODUCTION to continue'
if ($approval -cne 'APPLY_DOSEBUDDY_CAREGIVER_HEALTH_SHARING_PRODUCTION') {
  throw 'Production approval did not match; no migration ran.'
}
$secure = Read-Host 'Enter TiDB Cloud password for dosebuddy only (input hidden)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
try {
  $password | & node (Join-Path $PSScriptRoot 'apply-caregiver-health-sharing.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'Production caregiver health sharing migration stopped or failed.' }
} finally {
  $password = $null
  $secure.Dispose()
}
