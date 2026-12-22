$ErrorActionPreference = 'Stop'
$secure = Read-Host 'Enter TiDB Cloud password for the NEW dosebuddy database only' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
try {
  $password | & node (Join-Path $PSScriptRoot 'test-tidb-serverless.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'TiDB serverless read-only check stopped.' }
} finally {
  $password = $null
  $secure.Dispose()
}
