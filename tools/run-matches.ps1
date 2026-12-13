# Double-click friendly launcher for the football-data MATCH loader (fixtures, results, tables, injuries, live events, line-ups).
# Right-click this file > "Run with PowerShell". Turn your VPN OFF first.
# Run it with the argument  setup  once, then leave it running with  live  (the default).
# It asks for your two secrets (typed hidden, never saved to disk), then runs the loader.
param([string]$Mode = 'live')
Set-Location (Join-Path $PSScriptRoot '..')
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host 'Node.js is not installed. Install the LTS version from https://nodejs.org then run this again.' -ForegroundColor Yellow
  Read-Host 'Press Enter to close'; exit 1
}
function Read-Secret($prompt, $check, $hint) {
  while ($true) {
    $s = Read-Host $prompt -AsSecureString
    $v = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
    $v = ($v -replace '[^\x21-\x7E]', '')   # drop stray control characters and spaces
    if ($v.Length -ge 40 -and $v.Length % 2 -eq 0 -and $v.Substring(0, $v.Length / 2) -eq $v.Substring($v.Length / 2)) { $v = $v.Substring(0, $v.Length / 2) }   # pasted twice by accident
    if (& $check $v) { return $v }
    Write-Host "That didn't look right ($($v.Length) characters). $hint" -ForegroundColor Yellow
  }
}
$paste = 'In this window, paste with a RIGHT-CLICK (Ctrl+V does not work here). Nothing shows as you paste, that is normal.'
$env:API_FOOTBALL_KEY = Read-Secret 'Paste your API-Football Pro key, then press Enter' { param($v) $v -match '^[A-Za-z0-9]{24,40}$' } $paste
$env:FOOTBALL_DATABASE_URL = Read-Secret 'Paste the football-data connection string, then press Enter' { param($v) $v -match '^postgres(ql)?://' } $paste
node tools/load-matches.mjs $Mode
Read-Host 'Match loader stopped. Press Enter to close'
