$ErrorActionPreference = 'Stop'
$secure = Read-Host 'Enter TiDB Cloud password for the NEW dosebuddy database only' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
try {
  $password | & node --experimental-strip-types (Join-Path $PSScriptRoot 'test-tidb-write-smoke.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'TiDB write smoke test stopped. Inspect its cleanup line before retrying.' }
} finally {
  $password = $null
  $secure.Dispose()
}
