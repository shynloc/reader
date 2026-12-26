param(
  [Parameter(Mandatory=$true)][ValidateSet('create','verify')][string]$Action,
  [string]$TargetPath
)
$ErrorActionPreference = 'Stop'
try {
  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $root = [IO.Path]::GetFullPath((Join-Path $env:USERPROFILE '.config\reader-workbench'))
  function Assert-PrivateAcl([string]$Path, [bool]$Directory) {
    $item = Get-Item -LiteralPath $Path -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or $item.PSIsContainer -ne $Directory) { throw 'unsafe_path' }
    $acl = if ($Directory) { [IO.Directory]::GetAccessControl($Path) } else { [IO.File]::GetAccessControl($Path) }
    if (!$acl.AreAccessRulesProtected) { throw 'inherited_acl' }
    $owner = (New-Object Security.Principal.NTAccount($acl.Owner)).Translate([Security.Principal.SecurityIdentifier])
    if ($owner.Value -ne $sid.Value) { throw 'wrong_owner' }
    $rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
    if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value -or $rules[0].IsInherited -or $rules[0].AccessControlType -ne 'Allow' -or ($rules[0].FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -ne [Security.AccessControl.FileSystemRights]::FullControl) { throw 'unsafe_acl' }
  }
  Assert-PrivateAcl $root $true
  if ($Action -eq 'create') {
    $directory = Join-Path $root ('owner-claim-' + [Guid]::NewGuid().ToString('N'))
    if (Test-Path -LiteralPath $directory) { throw 'already_exists' }
    $security = New-Object Security.AccessControl.DirectorySecurity
    $security.SetOwner($sid)
    $security.SetAccessRuleProtection($true,$false)
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
    $security.SetAccessRule($rule)
    [void][IO.Directory]::CreateDirectory($directory,$security)
    Assert-PrivateAcl $directory $true
    $TargetPath = Join-Path $directory 'code'
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $code = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
    [Array]::Clear($bytes,0,$bytes.Length)
    $stream = [IO.File]::Open($TargetPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try { $raw = [Text.Encoding]::ASCII.GetBytes($code); $stream.Write($raw,0,$raw.Length); $stream.Flush($true); [Array]::Clear($raw,0,$raw.Length) } finally { $stream.Dispose() }
    $fileAcl = [IO.File]::GetAccessControl($TargetPath)
    $fileAcl.SetAccessRuleProtection($true,$true)
    [IO.File]::SetAccessControl($TargetPath,$fileAcl)
    $code = $null
  }
  if (!$TargetPath -or ![IO.Path]::IsPathRooted($TargetPath)) { throw 'invalid_path' }
  $full = [IO.Path]::GetFullPath($TargetPath)
  $directory = [IO.Path]::GetDirectoryName($full)
  if ([IO.Path]::GetFileName($full) -ne 'code' -or [IO.Path]::GetDirectoryName($directory) -ine $root -or [IO.Path]::GetFileName($directory) -notmatch '^owner-claim-[0-9a-f]{32}$') { throw 'invalid_location' }
  Assert-PrivateAcl $directory $true
  Assert-PrivateAcl $full $false
  if ((Get-Item -LiteralPath $full).Length -ne 43) { throw 'invalid_size' }
  if ($Action -eq 'create') { Write-Output $full }
} catch {
  [Console]::Error.WriteLine('owner_claim_code_refused')
  exit 1
}
