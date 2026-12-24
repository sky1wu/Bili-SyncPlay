#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Test-PrivateDirectory([string]$Path, [string]$UserSid) {
    $item = Get-Item -LiteralPath $Path -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        return $false
    }
    $acl = Get-Acl -LiteralPath $Path
    $sidType = [System.Security.Principal.SecurityIdentifier]
    $owners = @('S-1-5-18', 'S-1-5-32-544')
    if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($sidType).Value -notin $owners) {
        return $false
    }
    $required = @{}
    foreach ($sid in $owners) {
        $required[$sid] = [System.Security.AccessControl.FileSystemRights]::FullControl
    }
    $required[$UserSid] = [System.Security.AccessControl.FileSystemRights]::Modify -bor
        [System.Security.AccessControl.FileSystemRights]::Synchronize
    foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
        $sid = $rule.IdentityReference.Value
        if (!$required.ContainsKey($sid) -or
            $rule.AccessControlType -ne 'Allow' -or
            $rule.FileSystemRights -ne $required[$sid] -or
            $rule.PropagationFlags -ne 'None' -or
            $rule.InheritanceFlags -ne 'ContainerInherit, ObjectInherit') {
            return $false
        }
        $required.Remove($sid)
    }
    return $required.Count -eq 0
}

# Dot-sourcing imports the ACL check for the in-memory Windows tests only.
if ($MyInvocation.InvocationName -eq '.') { return }
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
# Do not inspect files or processes under a personal account.
if ($identity.Name -ine "$([Environment]::MachineName)\BiliSyncPlayE2E") {
    return '{"dedicatedLocalUser":false}'
}
# Include deny-only group memberships in a UAC-filtered token.
$groups = & 'C:\Windows\System32\whoami.exe' /groups /fo csv /nh
if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect groups' }
$sids = @($groups | ConvertFrom-Csv -Header Name, Type, Sid, Attributes | ForEach-Object { $_.Sid })
$path = 'C:\BiliSyncPlayE2E'
$private = Test-PrivateDirectory $path $identity.User.Value
$browsers = @(
    'C:\Program Files\Google\Chrome\Application\chrome.exe'
    'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
    'C:\Program Files\Mozilla Firefox\firefox.exe'
)
$processes = Get-Process | Where-Object ProcessName -In chrome, msedge, firefox, chromedriver, msedgedriver, geckodriver
@{
    dedicatedLocalUser = (Get-LocalUser -Name 'BiliSyncPlayE2E').SID.Value -eq $identity.User.Value
    groups = $sids
    isolatedDirectory = $private
    emptyDirectory = $private -and !(Get-ChildItem -LiteralPath $path -Force)
    browsersInstalled = !($browsers | Where-Object { !(Test-Path -LiteralPath $_ -PathType Leaf) })
    noBrowserProcesses = !$processes
} | ConvertTo-Json -Compress
