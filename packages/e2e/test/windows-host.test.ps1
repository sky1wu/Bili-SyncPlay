#Requires -Version 5.1
# Exercise the real ACL evaluation with in-memory security descriptors.
. "$PSScriptRoot\..\src\windows-host.ps1"

$user = [Security.Principal.SecurityIdentifier]::new('S-1-5-21-1-2-3-1001')
$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$admins = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($admins)
$acl.SetAccessRuleProtection($true, $false)
$attributes = [IO.FileAttributes]::Directory
function Get-Item { [pscustomobject]@{ PSIsContainer = $true; Attributes = $attributes } }
function Get-Acl { $acl }

function Assert-Private([bool]$Expected, [string]$Case) {
    if ((Test-PrivateDirectory 'fixture' $user.Value) -ne $Expected) { throw $Case }
}

function Set-Permission($Sid, $Rights) {
    $acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $Sid, $Rights, 'ContainerInherit, ObjectInherit', 'None', 'Allow'
    ))
}

Set-Permission $user 'Modify'
Set-Permission $admins 'FullControl'
Assert-Private $false 'missing SYSTEM permission'
Set-Permission $system 'Read'
Assert-Private $false 'partial SYSTEM permission'
Set-Permission $system 'FullControl'
Set-Permission $admins 'Read'
Assert-Private $false 'partial Administrators permission'
Set-Permission $admins 'FullControl'
Set-Permission $user 'Read'
Assert-Private $false 'missing runner permission'
Set-Permission $user 'Modify'
Assert-Private $true 'dedicated directory'
$attributes = [IO.FileAttributes]::ReparsePoint
Assert-Private $false 'junction'
$attributes = [IO.FileAttributes]::Directory
$acl.SetOwner($user)
Assert-Private $false 'runner owns root'
$acl.SetOwner($admins)
$acl.SetAccessRuleProtection($false, $false)
Assert-Private $false 'inherits permissions'
$acl.SetAccessRuleProtection($true, $false)
Set-Permission $user 'FullControl'
Assert-Private $false 'runner can change ACL'
Set-Permission $user 'Modify'
Assert-Private $true 'restored baseline'
Set-Permission ([Security.Principal.SecurityIdentifier]::new('S-1-1-0')) 'Read'
Assert-Private $false 'world-readable'
Write-Output 'Windows ACL fixtures passed'
