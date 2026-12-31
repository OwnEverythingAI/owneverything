param(
  [Parameter(Mandatory = $true, Position = 0)]
  [string]$FilePath
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $FilePath)) {
  throw "Signing target does not exist: $FilePath"
}

function Find-SignTool {
  if ($env:SIGNTOOL_PATH -and (Test-Path -LiteralPath $env:SIGNTOOL_PATH)) {
    return $env:SIGNTOOL_PATH
  }
  $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }

  $kitsRoot = "${env:ProgramFiles(x86)}\Windows Kits\10\bin"
  if (Test-Path -LiteralPath $kitsRoot) {
    $found = Get-ChildItem -Path $kitsRoot -Recurse -Filter "signtool.exe" -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -match "\\x64\\signtool\.exe$" } |
      Sort-Object FullName -Descending |
      Select-Object -First 1
    if ($found) { return $found.FullName }
  }
  throw "signtool.exe not found; install Windows 10/11 SDK or set SIGNTOOL_PATH"
}

$signTool = Find-SignTool
$timestampUrl = if ($env:WINDOWS_TIMESTAMP_URL) {
  $env:WINDOWS_TIMESTAMP_URL
} else {
  "http://timestamp.acs.microsoft.com"
}

$endpoint = $env:AZURE_SIGNING_ENDPOINT
$account = $env:AZURE_SIGNING_ACCOUNT
$certProfile = $env:AZURE_SIGNING_CERT_PROFILE
$dlibPath = $env:AZURE_SIGNING_DLIB_PATH

if (-not $endpoint -or -not $account -or -not $certProfile) {
  throw "AZURE_SIGNING_ENDPOINT, AZURE_SIGNING_ACCOUNT, and AZURE_SIGNING_CERT_PROFILE are required for Microsoft Artifact Signing"
}
if (-not $dlibPath -or -not (Test-Path -LiteralPath $dlibPath)) {
  throw "AZURE_SIGNING_DLIB_PATH must point to Azure.CodeSigning.Dlib.dll"
}

$metadataFile = Join-Path ([System.IO.Path]::GetTempPath()) ("oe-sign-meta-" + [System.Guid]::NewGuid().ToString("N") + ".json")
try {
  $metadata = @{
    Endpoint               = $endpoint
    CodeSigningAccountName = $account
    CertificateProfileName = $certProfile
    CorrelationId          = [System.Guid]::NewGuid().ToString()
  }
  if ($env:WINDOWS_SIGNING_EXCLUDE_CREDENTIALS) {
    $metadata["ExcludeCredentials"] = $env:WINDOWS_SIGNING_EXCLUDE_CREDENTIALS.Split(",")
  }
  $metadata | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $metadataFile -Encoding UTF8

  $maxAttempts = 3
  for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
    & $signTool sign /v /debug /fd SHA256 /tr $timestampUrl /td SHA256 /dlib $dlibPath /dmdf $metadataFile $FilePath
    if ($LASTEXITCODE -eq 0) {
      break
    }
    if ($attempt -eq $maxAttempts) {
      throw "signtool sign failed after $maxAttempts attempts for $FilePath (exit=$LASTEXITCODE)"
    }
    Start-Sleep -Seconds (5 * $attempt)
  }

  & $signTool verify /pa /v $FilePath
  if ($LASTEXITCODE -ne 0) {
    throw "signtool verify /pa /v failed for $FilePath (exit=$LASTEXITCODE)"
  }
} finally {
  Remove-Item -LiteralPath $metadataFile -Force -ErrorAction SilentlyContinue
}
