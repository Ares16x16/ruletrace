$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(
    (Join-Path $PSScriptRoot 'CodexProtonVpn.ps1'), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw $errors[0] }
$functionAst = $ast.Find({ param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -eq 'Invoke-AutoRefresh'
}, $true)
Invoke-Expression $functionAst.Extent.Text
$script:running = $true
$script:pending = $true
$script:writes = 0
$DryRun = $false
$CoreOnly = $false
function Test-ProtonVpnRunning { return $script:running }
function Invoke-Refresh {
    param([switch]$PreviewOnly, [switch]$PreserveStale, [switch]$Enable, [switch]$IncludeMode, [string]$ExplicitSettingsPath)
    if ($ExplicitSettingsPath -ne 'fixture.json') { throw 'Unexpected settings target' }
    if (-not $PreviewOnly) {
        if ($script:running) { throw 'Attempted write while Proton is running' }
        if (-not $Enable -or -not $IncludeMode) { throw 'Include mode was not requested' }
        $script:writes++
    }
    [pscustomobject]@{ SettingsPath = $ExplicitSettingsPath; Added = [int]$script:pending; Activated = 0; Disabled = 0;
        IncludeMode = -not $script:pending; SplitTunnelingEnabled = $true; Message = '' }
}
$result = Invoke-AutoRefresh -ExplicitSettingsPath 'fixture.json'
if (-not $result.Pending -or $script:writes) { throw 'Running Proton must defer writes' }
$script:running = $false
$DryRun = $true
$result = Invoke-AutoRefresh -ExplicitSettingsPath 'fixture.json'
if (-not $result.Pending -or $script:writes) { throw 'Dry run must never write' }
$DryRun = $false
$result = Invoke-AutoRefresh -ExplicitSettingsPath 'fixture.json'
if ($result.Pending -or $script:writes -ne 1) { throw 'Closed Proton must apply pending changes' }
$script:pending = $false
$result = Invoke-AutoRefresh -ExplicitSettingsPath 'fixture.json'
if ($result.Pending -or $script:writes -ne 1) { throw 'Current settings must not be rewritten' }
'PASS: automatic refresh defers safely, applies when closed, and avoids redundant writes.'
