[CmdletBinding()]
param(
    [ValidateSet('Gui', 'Scan', 'Apply', 'Auto', 'SelfTest')]
    [string]$Mode = 'Gui',

    [switch]$Json,
    [switch]$DryRun,
    [switch]$RestartProton,
    [switch]$EnableSplitTunnel,
    [switch]$SetIncludeMode,
    [switch]$IncludeChatGptClassic,
    [switch]$CodexOnly,
    [switch]$CoreOnly,
    [switch]$Watch,
    [switch]$KeepStale,
    [string]$SettingsPath,
    [string]$TestRoot
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:AppName = 'CodexProtonVpn'
$script:SettingsCandidates = @(
    'SplitTunnelingInverseAppsList',
    'SplitTunnelingIncludedAppsList',
    'SplitTunnelingIncludedApplications'
)

function Normalize-PathString {
    param([Parameter(Mandatory)][string]$Path)

    try {
        return [System.IO.Path]::GetFullPath($Path).TrimEnd('\').ToLowerInvariant()
    }
    catch {
        return $Path.TrimEnd('\').ToLowerInvariant()
    }
}

function Add-UniquePath {
    param(
        [Parameter(Mandatory)][AllowEmptyCollection()][System.Collections.Generic.List[string]]$List,
        [Parameter(Mandatory)][string]$Path
    )

    if ([string]::IsNullOrWhiteSpace($Path)) {
        return
    }

    $normalized = Normalize-PathString -Path $Path
    foreach ($existing in $List) {
        if ((Normalize-PathString -Path $existing) -eq $normalized) {
            return
        }
    }

    [void]$List.Add($Path)
}

function Test-CoreClient {
    param([string]$Path)
    return $Path -match '\\OpenAI\.Codex_[^\\]+\\app\\(ChatGPT|Codex|resources\\codex)\.exe$' -or
        $Path -match '\\OpenAI\\Codex\\bin\\([^\\]+\\)?codex\.exe$' -or
        $Path -match '\\node_modules\\@openai\\codex\\.+\\codex\.exe$' -or
        $Path -match '\\\.vscode(-insiders)?\\extensions\\openai\.chatgpt-[^\\]+\\bin\\[^\\]+\\codex\.exe$'
}

function Get-CodexExecutables {
    param([switch]$IncludeChatGptClassic)

    $paths = [System.Collections.Generic.List[string]]::new()
    $sources = [System.Collections.Generic.List[string]]::new()
    $rootCandidates = [System.Collections.Generic.List[string]]::new()

    $localCodexRoot = Join-Path $env:LOCALAPPDATA 'OpenAI\Codex'
    $localOmpRoot = Join-Path $env:LOCALAPPDATA 'omp'
    $windowsAppsRoot = Join-Path $env:ProgramFiles 'WindowsApps'
    $codexHome = Join-Path $env:USERPROFILE '.codex'
    $primaryRuntimeRoot = Join-Path $env:USERPROFILE '.cache\codex-runtimes'
    # Both stable launchers directly in bin and versioned subfolders are used.
    foreach ($folder in @('bin', 'runtimes')) {
        $root = Join-Path $localCodexRoot $folder
        if (Test-Path -LiteralPath $root -PathType Container) {
            Add-UniquePath -List $rootCandidates -Path $root
            Add-UniquePath -List $sources -Path "per-user Codex $folder"
        }
    }
    if (-not $CodexOnly) {
        Add-UniquePath -List $rootCandidates -Path $primaryRuntimeRoot
    }
    foreach ($extensionRoot in @('.vscode\extensions', '.vscode-insiders\extensions')) {
        Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE $extensionRoot) -Directory -Filter 'openai.chatgpt-*' -ErrorAction SilentlyContinue |
            ForEach-Object { Add-UniquePath -List $rootCandidates -Path $_.FullName }
    }
    # Recursive enumeration skips junctions; include stable plugin aliases explicitly.
    Get-ChildItem -LiteralPath (Join-Path $codexHome 'plugins\cache') -Directory -ErrorAction SilentlyContinue |
        Where-Object { -not $CodexOnly -or $_.Name -eq 'openai-bundled' } |
        ForEach-Object { Get-ChildItem -LiteralPath $_.FullName -Directory -ErrorAction SilentlyContinue } |
        ForEach-Object { Add-UniquePath -List $rootCandidates -Path (Join-Path $_.FullName 'latest') }
    # The package manager can locate the current app even when WindowsApps
    # cannot be listed and Codex is closed.
    $storeApps = @()
    $runtimeRoots = @((Join-Path $primaryRuntimeRoot 'codex-primary-runtime'))
    try {
        foreach ($package in Get-AppxPackage -Name 'OpenAI.Codex*' -ErrorAction Stop) {
            if (-not $package.InstallLocation) { continue }
            if ($package.Name -eq 'OpenAI.Codex') {
                $storeApps += Join-Path $package.InstallLocation 'app'
            }
            elseif ($package.Name -like 'OpenAI.CodexPrimaryRuntime.*') {
                $runtimeRoots += $package.InstallLocation
            }
        }
    }
    catch { Write-Verbose "Package lookup unavailable: $($_.Exception.Message)" }
    foreach ($app in $storeApps) { Add-UniquePath -List $rootCandidates -Path $app }
    # Runtime packages update independently. The running version can lag the newest one.
    foreach ($runtime in $runtimeRoots) {
        foreach ($relative in @('node\bin\node.exe', 'python\python.exe', 'python\pythonw.exe', 'native\powershell\pwsh.exe')) {
            Add-UniquePath -List $paths -Path (Join-Path $runtime "dependencies\$relative")
        }
    }

    if ($CodexOnly) {
        if (-not $storeApps.Count) {
            $storeApps = @(Get-ChildItem -LiteralPath $windowsAppsRoot -Directory -Filter 'OpenAI.Codex_*' -Force -ErrorAction SilentlyContinue |
                ForEach-Object { Join-Path $_.FullName 'app' } |
                Where-Object { Test-Path -LiteralPath (Join-Path $_ 'ChatGPT.exe') -PathType Leaf })
            foreach ($app in $storeApps) { Add-UniquePath -List $rootCandidates -Path $app }
        }
        foreach ($folder in @('.sandbox-bin', 'plugins\.plugin-appserver', 'plugins\cache\openai-bundled')) {
            Add-UniquePath -List $rootCandidates -Path (Join-Path $codexHome $folder)
        }
        # npm launches its native client via a shim. Cover both the NVM link
        # and its target without adding every global Node application.
        $npmRoots = @((Join-Path $env:APPDATA 'npm'), $env:NVM_SYMLINK)
        if ($env:NVM_SYMLINK) {
            $link = Get-Item -LiteralPath $env:NVM_SYMLINK -Force -ErrorAction SilentlyContinue
            if ($link -and $link.Target) { $npmRoots += @($link.Target) }
        }
        $npmRoots += @(Get-Command codex.cmd -All -CommandType Application -ErrorAction SilentlyContinue |
            ForEach-Object { Split-Path -Parent $_.Source })
        foreach ($prefix in $npmRoots) {
            if ($prefix) { Add-UniquePath -List $rootCandidates -Path (Join-Path $prefix 'node_modules\@openai\codex') }
        }
        Get-Process -Name 'ChatGPT','codex','node','pwsh','python','pythonw' -ErrorAction SilentlyContinue | ForEach-Object {
            if ($_.Path -match '^(.*\\OpenAI\.Codex_[^\\]+\\app)\\') {
                if ($Matches[1] -notin $storeApps) { $storeApps += $Matches[1] }
                Add-UniquePath -List $rootCandidates -Path $Matches[1]
            }
            elseif ($_.Path -and ($_.ProcessName -eq 'codex' -or $_.Path -match '\\WindowsApps\\OpenAI\.CodexPrimaryRuntime\.[^\\]+\\dependencies\\')) {
                Add-UniquePath -List $paths -Path $_.Path
            }
        }
        Add-UniquePath -List $sources -Path 'Codex only'
        $discovered = Get-DiscoveredFiles -Roots $rootCandidates -Paths $paths -Sources $sources
        foreach ($app in $storeApps) {
            foreach ($required in @('ChatGPT.exe', 'resources\codex.exe')) {
                if ((Join-Path $app $required) -notin $discovered.Paths) {
                    throw "Incomplete Codex Store scan: $app\$required missing. Proton settings were not changed."
                }
            }
        }
        if ($CoreOnly) {
            $discovered.Paths = @($discovered.Paths | Where-Object { Test-CoreClient $_ })
            if (-not $discovered.Paths.Count) { throw 'No supported Codex client found. No rules changed.' }
        }
        return $discovered
    }

    $routerRoots = @(
        (Join-Path $env:LOCALAPPDATA 'codex-router'),
        (Join-Path $env:USERPROFILE '.codex\codex-router')
    )
    $ompExecutableCandidates = [System.Collections.Generic.List[string]]::new()
    Add-UniquePath -List $ompExecutableCandidates -Path (Join-Path $localOmpRoot 'omp.exe')
    Add-UniquePath -List $ompExecutableCandidates -Path (Join-Path $env:USERPROFILE '.bun\bin\omp.exe')
    Add-UniquePath -List $ompExecutableCandidates -Path (Join-Path $env:APPDATA 'npm\omp.exe')
    if ($env:PI_INSTALL_DIR) {
        Add-UniquePath -List $ompExecutableCandidates -Path (Join-Path $env:PI_INSTALL_DIR 'omp.exe')
    }
    try {
        Get-Command omp -All -CommandType Application -ErrorAction SilentlyContinue |
            Where-Object { $_.Source -and [System.IO.Path]::GetExtension([string]$_.Source) -ieq '.exe' } |
            ForEach-Object { Add-UniquePath -List $ompExecutableCandidates -Path ([string]$_.Source) }
    }
    catch {
        Write-Verbose "OMP command discovery skipped: $($_.Exception.Message)"
    }

    $localOpencodeDesktopRoot = Join-Path $env:LOCALAPPDATA 'Programs\@opencode-aidesktop'
    $opencodeExecutableCandidates = [System.Collections.Generic.List[string]]::new()
    Add-UniquePath -List $opencodeExecutableCandidates -Path (Join-Path $localOpencodeDesktopRoot 'OpenCode.exe')
    Add-UniquePath -List $opencodeExecutableCandidates -Path (Join-Path $localOpencodeDesktopRoot 'resources\elevate.exe')
    Add-UniquePath -List $opencodeExecutableCandidates -Path (Join-Path $env:APPDATA 'npm\opencode.exe')
    Add-UniquePath -List $opencodeExecutableCandidates -Path (Join-Path $env:USERPROFILE '.bun\bin\opencode.exe')
    Add-UniquePath -List $opencodeExecutableCandidates -Path (Join-Path $env:USERPROFILE '.opencode\bin\opencode.exe')
    if ($env:NVM_SYMLINK) {
        Add-UniquePath -List $opencodeExecutableCandidates -Path (Join-Path $env:NVM_SYMLINK 'node_modules\opencode-ai\bin\opencode.exe')
        Add-UniquePath -List $opencodeExecutableCandidates -Path (Join-Path $env:NVM_SYMLINK 'node_modules\opencode-ai\node_modules\opencode-windows-x64\bin\opencode.exe')
        Add-UniquePath -List $opencodeExecutableCandidates -Path (Join-Path $env:NVM_SYMLINK 'node_modules\opencode-ai\node_modules\opencode-windows-x64-baseline\bin\opencode.exe')
        Add-UniquePath -List $opencodeExecutableCandidates -Path (Join-Path $env:NVM_SYMLINK 'opencode.exe')
    }
    try {
        Get-Command opencode, OpenCode -All -CommandType Application -ErrorAction SilentlyContinue |
            Where-Object { $_.Source -and [System.IO.Path]::GetExtension([string]$_.Source) -ieq '.exe' } |
            ForEach-Object { Add-UniquePath -List $opencodeExecutableCandidates -Path ([string]$_.Source) }
    }
    catch {
        Write-Verbose "OpenCode command discovery skipped: $($_.Exception.Message)"
    }

    $processNames = @('codex', 'Codex', 'node', 'Node', 'omp', 'opencode', 'OpenCode')
    if ($IncludeChatGptClassic) {
        $processNames += 'ChatGPT'
    }

    # The current process path is the most reliable fallback when WindowsApps
    # directory enumeration is restricted by Windows ACLs.
    try {
        Get-Process -Name $processNames -ErrorAction SilentlyContinue |
            ForEach-Object {
                if ($_.Path -and (Test-Path -LiteralPath $_.Path -PathType Leaf)) {
                    Add-UniquePath -List $paths -Path $_.Path
                    Add-UniquePath -List $sources -Path 'running process'
                    $appRoot = Split-Path -Parent $_.Path
                    if ((Split-Path -Leaf $appRoot) -eq 'resources') {
                        $appRoot = Split-Path -Parent $appRoot
                    }
                    Add-UniquePath -List $rootCandidates -Path $appRoot
                }
            }
    }
    catch {
        Write-Verbose "Process discovery skipped: $($_.Exception.Message)"
    }

    # The Codex Windows app is named ChatGPT.exe, and codex-router runs its
    # network workers as Node, Python, and Electron processes. Match their
    # executable paths/command lines so those processes are included without
    # accidentally including the unrelated ChatGPT Classic app.
    # OpenCode desktop (OpenCode.exe) and the opencode CLI are matched
    # explicitly via Test-OpencodePath.
    try {
        Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
            Where-Object {
                $_.ExecutablePath -and (
                    ([string]$_.ExecutablePath -match '(?i)\\OpenAI\.Codex_[^\\]+\\app\\') -or
                    ([string]$_.ExecutablePath -match '(?i)\\AppData\\Local\\OpenAI\\Codex\\') -or
                    ([string]$_.ExecutablePath -match '(?i)\\\.codex\\') -or
                    ([string]$_.ExecutablePath -match '(?i)\\codex-router\\') -or
                    ([string]$_.CommandLine -match '(?i)codex-router') -or
                    (Test-OmpPath -Path ([string]$_.ExecutablePath)) -or
                    (Test-OpencodePath -Path ([string]$_.ExecutablePath)) -or
                    ([string]$_.CommandLine -match '(?i)@oh-my-pi[\\/]pi-coding-agent')
                )
            } |
            ForEach-Object {
                if (Test-Path -LiteralPath $_.ExecutablePath -PathType Leaf) {
                    Add-UniquePath -List $paths -Path $_.ExecutablePath
                    Add-UniquePath -List $sources -Path 'managed process command line'
                }
            }
    }
    catch {
        Write-Verbose "Command-line process discovery skipped: $($_.Exception.Message)"
    }

    # Microsoft Store installs use a versioned OpenAI.Codex_* folder.
    if (Test-Path -LiteralPath $windowsAppsRoot -PathType Container) {
        try {
            Get-ChildItem -LiteralPath $windowsAppsRoot -Directory -Filter 'OpenAI.Codex_*' -Force -ErrorAction SilentlyContinue |
                ForEach-Object { Add-UniquePath -List $rootCandidates -Path (Join-Path $_.FullName 'app') }
        }
        catch {
            Write-Verbose "WindowsApps discovery skipped: $($_.Exception.Message)"
        }
    }

    # ChatGPT Classic is installed from the Microsoft Store under a versioned
    # OpenAI.ChatGPT-Desktop_* folder. Include its main app and helper
    # executables only when the user explicitly selects the option.
    if ($IncludeChatGptClassic -and (Test-Path -LiteralPath $windowsAppsRoot -PathType Container)) {
        try {
            $chatGptRoots = @(Get-ChildItem -LiteralPath $windowsAppsRoot -Directory -Filter 'OpenAI.ChatGPT-Desktop_*' -Force -ErrorAction SilentlyContinue |
                ForEach-Object { Join-Path $_.FullName 'app' })
            foreach ($chatGptRoot in $chatGptRoots) {
                Add-UniquePath -List $rootCandidates -Path $chatGptRoot
            }
            if ($chatGptRoots.Count -gt 0) {
                Add-UniquePath -List $sources -Path 'Microsoft Store ChatGPT Classic'
            }
        }
        catch {
            Write-Verbose "ChatGPT Classic discovery skipped: $($_.Exception.Message)"
        }
    }

    foreach ($routerRoot in $routerRoots) {
        if (Test-Path -LiteralPath $routerRoot -PathType Container) {
            $routerExecutableCandidates = @(
                (Join-Path $routerRoot '.venv\Scripts\python.exe'),
                (Join-Path $routerRoot '.venv\Scripts\litellm.exe'),
                (Join-Path $routerRoot 'apps\electron\node_modules\electron\dist\electron.exe')
            )
            $routerFound = $false
            foreach ($routerExecutable in $routerExecutableCandidates) {
                if (Test-Path -LiteralPath $routerExecutable -PathType Leaf) {
                    Add-UniquePath -List $paths -Path $routerExecutable
                    $routerFound = $true
                }
            }

            # A Python virtualenv can launch the base interpreter rather than
            # its Scripts\python.exe. Include the exact interpreter recorded
            # by pyvenv.cfg so the router remains covered after a restart.
            $venvConfig = Join-Path $routerRoot '.venv\pyvenv.cfg'
            if (Test-Path -LiteralPath $venvConfig -PathType Leaf) {
                try {
                    $executableLine = @(Get-Content -LiteralPath $venvConfig -ErrorAction Stop |
                        Where-Object { $_ -match '^\s*executable\s*=\s*' } |
                        Select-Object -First 1)
                    if ($executableLine -and $executableLine[0] -match '^\s*executable\s*=\s*(.+)$') {
                        $basePython = $Matches[1].Trim()
                        if (Test-Path -LiteralPath $basePython -PathType Leaf) {
                            Add-UniquePath -List $paths -Path $basePython
                            $routerFound = $true
                        }
                    }
                }
                catch {
                    Write-Verbose "Router virtualenv discovery skipped: $($_.Exception.Message)"
                }
            }

            if ($routerFound) {
                Add-UniquePath -List $sources -Path 'codex-router installation'
            }
        }
    }

    # The codex-router proxy is commonly launched with the system Node.js
    # runtime. NVM for Windows uses an active-version symlink, so include that
    # exact node.exe rather than trying to route unrelated installed versions.
    if ($env:NVM_SYMLINK) {
        Add-UniquePath -List $paths -Path (Join-Path $env:NVM_SYMLINK 'node.exe')
        Add-UniquePath -List $rootCandidates -Path $env:NVM_SYMLINK
        Add-UniquePath -List $sources -Path 'NVM active Node.js runtime'
    }

    $ompFound = $false
    foreach ($ompExecutable in $ompExecutableCandidates) {
        if (Test-Path -LiteralPath $ompExecutable -PathType Leaf) {
            Add-UniquePath -List $paths -Path $ompExecutable
            $ompFound = $true
        }
    }
    if ($ompFound) {
        Add-UniquePath -List $sources -Path 'Oh My Pi (OMP) installation'
    }

    $opencodeFound = $false
    foreach ($opencodeExecutable in $opencodeExecutableCandidates) {
        if (Test-Path -LiteralPath $opencodeExecutable -PathType Leaf) {
            Add-UniquePath -List $paths -Path $opencodeExecutable
            $opencodeFound = $true
        }
    }
    # The OpenCode desktop app ships helpers (elevate, conpty) alongside
    # OpenCode.exe. Recurse the install folder so those helpers are covered
    # after updates, matching how the Codex Store app is handled.
    if (Test-Path -LiteralPath $localOpencodeDesktopRoot -PathType Container) {
        Add-UniquePath -List $rootCandidates -Path $localOpencodeDesktopRoot
        $opencodeFound = $true
    }
    if ($opencodeFound) {
        Add-UniquePath -List $sources -Path 'OpenCode installation'
    }

    # Codex keeps sandbox runners, plugin hosts, and other helper executables
    # under the per-user .codex runtime directory.
    if (Test-Path -LiteralPath $codexHome -PathType Container) {
        Add-UniquePath -List $rootCandidates -Path $codexHome
        Add-UniquePath -List $sources -Path 'per-user Codex runtime'
    }

    return Get-DiscoveredFiles -Roots $rootCandidates -Paths $paths -Sources $sources
}

function Get-DiscoveredFiles {
    param($Roots, $Paths, $Sources)

    foreach ($root in $Roots) {
        if (-not (Test-Path -LiteralPath $root -PathType Container)) {
            continue
        }

        try {
            Get-ChildItem -LiteralPath $root -Recurse -File -Filter '*.exe' -Force -ErrorAction SilentlyContinue |
                ForEach-Object { Add-UniquePath -List $paths -Path $_.FullName }
        }
        catch {
            # One inaccessible install must not hide another discoverable one.
        }
    }

    $files = @($paths | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Sort-Object)
    if ($CodexOnly -and -not ($files -match '\\codex\.exe$' -notmatch '\\\.codex\\(?:\.sandbox-bin|plugins)\\')) {
        throw 'No Codex client was found. Start Codex and scan again. Proton settings were not changed.'
    }
    if ($files.Count -eq 0) {
        $rootsForMessage = @($Roots) -join '; '
        $pathsForMessage = @($paths) -join '; '
        throw "No managed application executables were found. Start Codex, OMP, or OpenCode once, or check that one is installed for this Windows user. Roots=$rootsForMessage Paths=$pathsForMessage"
    }

    [pscustomobject]@{
        Paths   = $files
        Sources = @($sources | Sort-Object -Unique)
    }
}

function Find-ProtonSettingsFile {
    param([string]$ExplicitPath)

    if ($ExplicitPath) {
        if (-not (Test-Path -LiteralPath $ExplicitPath -PathType Leaf)) {
            throw "The supplied Proton VPN settings file does not exist: $ExplicitPath"
        }
        return (Resolve-Path -LiteralPath $ExplicitPath).Path
    }

    $storage = Join-Path $env:LOCALAPPDATA 'Proton\Proton VPN\Storage'
    if (-not (Test-Path -LiteralPath $storage -PathType Container)) {
        throw "Proton VPN storage was not found at $storage"
    }

    try {
        $settings = Get-ChildItem -LiteralPath $storage -File -Filter 'UserSettings*.json' -Force -ErrorAction Stop |
            Where-Object { $_.Name -notmatch '(?i)\.codex-backup-' } |
            Sort-Object LastWriteTime -Descending |
            Select-Object -First 1
    }
    catch {
        if ($_.Exception.Message -match '(?i)access is denied|unauthorized') {
            throw "Proton VPN settings are protected at $storage. Run this script as Administrator; the .cmd launcher does this automatically."
        }
        throw "Could not enumerate Proton VPN settings in ${storage}: $($_.Exception.Message)"
    }
    if (-not $settings) {
        throw "No Proton VPN UserSettings*.json file was found in $storage"
    }

    return $settings.FullName
}

function Read-ProtonSettings {
    param([Parameter(Mandatory)][string]$Path)

    try {
        $raw = [System.IO.File]::ReadAllText($Path)
        $settings = $raw | ConvertFrom-Json
    }
    catch {
        if ($_.Exception.Message -match '(?i)access is denied|unauthorized') {
            throw 'Proton VPN settings are protected. Run this script as Administrator, then retry.'
        }
        throw "Could not read Proton VPN settings: $($_.Exception.Message)"
    }

    $listProperty = $null
    foreach ($candidate in $script:SettingsCandidates) {
        if ($settings.PSObject.Properties.Name -contains $candidate) {
            $listProperty = $candidate
            break
        }
    }
    if (-not $listProperty) {
        throw 'This Proton VPN build does not expose a recognized include-app list in UserSettings.json. Use Proton VPN''s own Add button, then try again.'
    }

    $rawList = $settings.$listProperty
    if ($rawList -is [string]) {
        try {
            # PowerShell 5.1 captures a JSON array as one nested array unless
            # it is flattened through a pipeline.
            $apps = @($rawList | ConvertFrom-Json | ForEach-Object { $_ })
        }
        catch {
            throw "The Proton VPN include-app list is not valid JSON: $($_.Exception.Message)"
        }
    }
    elseif ($null -eq $rawList) {
        $apps = @()
    }
    else {
        $apps = @($rawList | ForEach-Object { $_ })
    }

    [pscustomobject]@{
        Settings     = $settings
        ListProperty = $listProperty
        Apps         = $apps
        Raw          = $raw
    }
}

function Test-CodexPath {
    param([Parameter(Mandatory)][string]$Path)

    return $Path -match '(?i)\\OpenAI\.Codex_[^\\]+\\app(\\|$)' -or
        $Path -match '(?i)\\\.cache\\codex-runtimes\\' -or
        $Path -match '(?i)\\\.vscode(?:-insiders)?\\extensions\\openai\.chatgpt-[^\\]+\\' -or
        $Path -match '(?i)\\AppData\\Local\\OpenAI\\Codex\\' -or
        $Path -match '(?i)\\codex-router\\' -or
        $Path -match '(?i)\\nvm4w\\nodejs\\node\.exe$' -or
        $Path -match '(?i)\\\.codex\\'
}

function Test-ChatGptClassicPath {
    param([Parameter(Mandatory)][string]$Path)

    return $Path -match '(?i)\\OpenAI\.ChatGPT-Desktop_[^\\]+\\app(\\|$)'
}

function Test-OmpPath {
    param([Parameter(Mandatory)][string]$Path)

    if ($Path -match '(?i)\\AppData\\Local\\omp\\omp\.exe$' -or
        $Path -match '(?i)\\\.bun\\bin\\omp\.exe$' -or
        $Path -match '(?i)\\AppData\\Roaming\\npm\\omp\.exe$') {
        return $true
    }

    if ($env:PI_INSTALL_DIR) {
        $configuredPath = Join-Path $env:PI_INSTALL_DIR 'omp.exe'
        return (Normalize-PathString -Path $Path) -eq (Normalize-PathString -Path $configuredPath)
    }

    return $false
}

function Test-OpencodePath {
    param([Parameter(Mandatory)][string]$Path)

    if ($Path -match '(?i)\\node_modules\\opencode-ai\\.*opencode\.exe$' -or
        $Path -match '(?i)\\@opencode-aidesktop\\.*\.exe$' -or
        $Path -match '(?i)\\AppData\\(Local|Roaming)\\npm\\opencode\.exe$' -or
        $Path -match '(?i)\\\.bun\\bin\\opencode\.exe$' -or
        $Path -match '(?i)\\\.opencode\\.*opencode\.exe$' -or
        $Path -match '(?i)\\nvm4w\\nodejs\\opencode\.exe$') {
        return $true
    }

    return $false
}

function Test-ManagedAppPath {
    param([Parameter(Mandatory)][string]$Path)

    $isCodex = Test-CodexPath -Path $Path
    $isChatGptClassic = Test-ChatGptClassicPath -Path $Path
    $isOmp = Test-OmpPath -Path $Path
    $isOpencode = Test-OpencodePath -Path $Path
    return $isCodex -or $isChatGptClassic -or $isOmp -or $isOpencode
}

function New-CodexAppEntry {
    param([Parameter(Mandatory)][string]$Path)

    [pscustomobject][ordered]@{
        AppFilePath            = $Path
        AlternateAppFilePaths  = @()
        IsActive               = $true
    }
}

function Merge-CodexApps {
    param(
        [Parameter(Mandatory)][AllowEmptyCollection()][object[]]$ExistingApps,
        [Parameter(Mandatory)][string[]]$DesiredPaths,
        [switch]$PreserveStale
    )

    $desiredByKey = @{}
    foreach ($path in $DesiredPaths) {
        $desiredByKey[(Normalize-PathString -Path $path)] = $path
    }

    $result = [System.Collections.Generic.List[object]]::new()
    $seen = @{}
    $removedStale = 0
    $disabled = 0
    $activated = 0

    foreach ($item in $ExistingApps) {
        if ($CodexOnly) {
            # Keep existing entries, alternate paths and unknown Proton fields intact.
            if ($item.PSObject.Properties.Name -contains 'AppFilePath' -and $item.AppFilePath) {
                $key = Normalize-PathString -Path $item.AppFilePath
                if ($CoreOnly -and -not $desiredByKey.ContainsKey($key) -and $item.IsActive) {
                    $item.IsActive = $false
                    $disabled++
                }
                if ($CoreOnly -and $desiredByKey.ContainsKey($key) -and
                    $item.PSObject.Properties.Name -contains 'AlternateAppFilePaths' -and
                    @($item.AlternateAppFilePaths | Where-Object { $_ -and $_ -notin $DesiredPaths }).Count) {
                    # Keep the mixed rule for recovery; add a separate, clean client rule.
                    if ($item.IsActive) { $item.IsActive = $false; $disabled++ }
                    [void]$result.Add($item)
                    continue
                }
                $seen[$key] = $true
                if ($desiredByKey.ContainsKey($key) -and $item.IsActive -ne $true) {
                    $item.IsActive = $true
                    $activated++
                }
            }
            [void]$result.Add($item)
            continue
        }
        if ($item.PSObject.Properties.Name -notcontains 'AppFilePath') {
            continue
        }

        $path = [string]$item.AppFilePath
        if ([string]::IsNullOrWhiteSpace($path)) {
            continue
        }
        $key = Normalize-PathString -Path $path
        $isManaged = Test-ManagedAppPath -Path $path

        if ($isManaged -and -not $PreserveStale -and -not $desiredByKey.ContainsKey($key)) {
            $removedStale++
            continue
        }

        if ($seen.ContainsKey($key)) {
            continue
        }

        $isActive = $true
        if ($item.PSObject.Properties.Name -contains 'IsActive' -and $null -ne $item.IsActive) {
            $isActive = [bool]$item.IsActive
        }

        $copy = [pscustomobject][ordered]@{
            AppFilePath           = $path
            AlternateAppFilePaths = @()
            IsActive              = $isActive
        }

        if ($isManaged -and $desiredByKey.ContainsKey($key)) {
            if (-not $copy.IsActive) {
                $activated++
            }
            $copy.IsActive = $true
        }

        if ($item.PSObject.Properties.Name -contains 'AlternateAppFilePaths' -and $item.AlternateAppFilePaths) {
            foreach ($alternate in @($item.AlternateAppFilePaths)) {
                if ($alternate -and ($PreserveStale -or -not (Test-ManagedAppPath -Path ([string]$alternate)))) {
                    $copy.AlternateAppFilePaths += [string]$alternate
                }
            }
        }

        [void]$result.Add($copy)
        $seen[$key] = $true
    }

    $added = 0
    foreach ($path in $DesiredPaths) {
        $key = Normalize-PathString -Path $path
        if ($seen.ContainsKey($key)) {
            continue
        }

        [void]$result.Add((New-CodexAppEntry -Path $path))
        $seen[$key] = $true
        $added++
    }

    [pscustomobject]@{
        Apps          = @($result | ForEach-Object { $_ })
        Added         = $added
        Activated     = $activated
        RemovedStale  = $removedStale
        Disabled      = $disabled
        Total         = $result.Count
    }
}

function Set-PropertyString {
    param(
        [Parameter(Mandatory)][object]$Object,
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string]$Value
    )

    if ($Object.PSObject.Properties.Name -contains $Name) {
        $Object.$Name = $Value
    }
}

function Get-BooleanSetting {
    param([Parameter(Mandatory)][object]$Settings, [Parameter(Mandatory)][string]$Name)

    if ($Settings.PSObject.Properties.Name -notcontains $Name) {
        return $false
    }

    $value = [string]$Settings.$Name
    return $value -eq 'true'
}

function Get-IncludeMode {
    param([Parameter(Mandatory)][object]$Settings)

    if ($Settings.PSObject.Properties.Name -notcontains 'SplitTunnelingMode') {
        return $false
    }

    return ([string]$Settings.SplitTunnelingMode) -match '(?i)inverse|include'
}

function Get-CurrentState {
    param([Parameter(Mandatory)][object]$ReadResult)

    $codexApps = @($ReadResult.Apps | Where-Object {
        $_.PSObject.Properties.Name -contains 'AppFilePath' -and
        $_.AppFilePath -and
        (Test-CodexPath -Path ([string]$_.AppFilePath))
    })
    $activeCodexApps = @($codexApps | Where-Object { $_.IsActive -eq $true })

    [pscustomobject]@{
        SettingsPath          = $ReadResult.Path
        ListProperty          = $ReadResult.ListProperty
        SplitTunnelingEnabled = Get-BooleanSetting -Settings $ReadResult.Settings -Name 'IsSplitTunnelingEnabled'
        IncludeMode           = Get-IncludeMode -Settings $ReadResult.Settings
        ExistingCodexCount    = $codexApps.Count
        ActiveCodexCount      = $activeCodexApps.Count
        ExistingAppCount      = @($ReadResult.Apps | ForEach-Object { $_ }).Count
    }
}

function Stop-ProtonVpn {
    $processes = @(Get-Process -Name 'ProtonVPN.Client', 'ProtonVPN' -ErrorAction SilentlyContinue)
    if ($processes.Count -eq 0) {
        return $false
    }

    foreach ($process in $processes) {
        try {
            if ($process.MainWindowHandle -ne 0) {
                [void]$process.CloseMainWindow()
            }
        }
        catch {
            # Fall through to the bounded wait/force-close path.
        }
    }

    $deadline = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $deadline) {
        $remaining = @(Get-Process -Name 'ProtonVPN.Client', 'ProtonVPN' -ErrorAction SilentlyContinue)
        if ($remaining.Count -eq 0) {
            return $true
        }
        Start-Sleep -Milliseconds 250
    }

    $remaining = @(Get-Process -Name 'ProtonVPN.Client', 'ProtonVPN' -ErrorAction SilentlyContinue)
    foreach ($process in $remaining) {
        Stop-Process -Id $process.Id -Force -ErrorAction Stop
    }
    return $true
}

function Test-ProtonVpnRunning {
    return @(Get-Process -Name 'ProtonVPN.Client', 'ProtonVPN' -ErrorAction SilentlyContinue).Count -gt 0
}

function Start-ProtonVpn {
    $launcher = 'C:\Program Files\Proton\VPN\ProtonVPN.Launcher.exe'
    if (Test-Path -LiteralPath $launcher -PathType Leaf) {
        Start-Process -FilePath $launcher | Out-Null
        return
    }

    $versionRoot = 'C:\Program Files\Proton\VPN'
    $client = Get-ChildItem -LiteralPath $versionRoot -Directory -Filter 'v*' -Force -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending |
        ForEach-Object { Join-Path $_.FullName 'ProtonVPN.Client.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
        Select-Object -First 1
    if (-not $client) {
        throw 'The Proton VPN launcher was not found after updating settings.'
    }

    Start-Process -FilePath $client | Out-Null
}

function Write-AtomicTextFile {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Text
    )

    $temp = "$Path.$([System.Guid]::NewGuid().ToString('N')).tmp"
    try {
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($temp, $Text, $utf8)
        Move-Item -LiteralPath $temp -Destination $Path -Force
    }
    finally {
        if (Test-Path -LiteralPath $temp -PathType Leaf) {
            Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
        }
    }
}

function Invoke-Refresh {
    param(
        [switch]$PreviewOnly,
        [switch]$Restart,
        [switch]$Enable,
        [switch]$IncludeMode,
        [switch]$IncludeChatGptClassic,
        [switch]$PreserveStale,
        [string]$ExplicitSettingsPath
    )

    if ($CodexOnly -and $Restart) { throw 'Codex-only refresh never restarts Proton VPN.' }
    if ($CodexOnly -and -not $PreviewOnly) {
        $Enable = $true
        $IncludeMode = $true
    }
    $codex = Get-CodexExecutables -IncludeChatGptClassic:$IncludeChatGptClassic
    $settingsPathResolved = Find-ProtonSettingsFile -ExplicitPath $ExplicitSettingsPath

    $read = Read-ProtonSettings -Path $settingsPathResolved
    $readWithPath = [pscustomobject]@{
        Path         = $settingsPathResolved
        Settings     = $read.Settings
        ListProperty = $read.ListProperty
        Apps         = $read.Apps
        Raw          = $read.Raw
    }
    $stateBefore = Get-CurrentState -ReadResult $readWithPath
    if ($CodexOnly -and ($read.Settings.PSObject.Properties.Name -notcontains 'SplitTunnelingMode' -or
        $read.Settings.PSObject.Properties.Name -notcontains 'IsSplitTunnelingEnabled')) {
        throw 'Unrecognized Proton split tunneling settings. No changes made.'
    }
    $merged = Merge-CodexApps -ExistingApps $read.Apps -DesiredPaths $codex.Paths -PreserveStale:$PreserveStale

    if ($IncludeMode) {
        Set-PropertyString -Object $read.Settings -Name 'SplitTunnelingMode' -Value 'Inverse'
    }
    if ($Enable) {
        Set-PropertyString -Object $read.Settings -Name 'IsSplitTunnelingEnabled' -Value 'true'
    }

    $read.Settings.$($read.ListProperty) = ConvertTo-Json -InputObject $merged.Apps -Depth 20 -Compress
    $newText = $read.Settings | ConvertTo-Json -Depth 20

    $changed = $newText -ne $read.Raw
    if ($CodexOnly) {
        $changed = $merged.Added -gt 0 -or $merged.Activated -gt 0 -or $merged.Disabled -gt 0 -or
            -not $stateBefore.IncludeMode -or -not $stateBefore.SplitTunnelingEnabled
    }
    $backup = $null
    $restarted = $false

    if (-not $PreviewOnly -and $changed) {
        $wasRunning = Test-ProtonVpnRunning
        if ($CodexOnly -and $wasRunning) {
            throw 'Proton is still running. No changes made. Keep this window open, quit Proton from the tray when safe, then click Apply again.'
        }
        if ($wasRunning -and -not $Restart) {
            throw 'Proton VPN is running. Close it first, or use the Restart Proton VPN option so it cannot overwrite the update.'
        }

        $stoppedForUpdate = $false
        try {
            if ($Restart -and $wasRunning) {
                [void](Stop-ProtonVpn)
                $stoppedForUpdate = $true
            }

            $timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
            $backup = "$settingsPathResolved.codex-backup-$timestamp.json"
            Copy-Item -LiteralPath $settingsPathResolved -Destination $backup -Force
            Write-AtomicTextFile -Path $settingsPathResolved -Text $newText
            if ($CodexOnly) {
                $saved = Read-ProtonSettings -Path $settingsPathResolved
                $active = @($saved.Apps | Where-Object { $_.IsActive -eq $true } | ForEach-Object { $_.AppFilePath })
                if (-not (Get-IncludeMode -Settings $saved.Settings) -or
                    ($CoreOnly -and @($active | Where-Object { $_ -notin $codex.Paths }).Count) -or
                    -not (Get-BooleanSetting -Settings $saved.Settings -Name 'IsSplitTunnelingEnabled') -or
                    @($codex.Paths | Where-Object { $_ -notin $active }).Count) {
                    throw "Proton settings verification failed. Backup: $backup"
                }
            }
        }
        finally {
            if ($stoppedForUpdate) {
                Start-ProtonVpn
                $restarted = $true
            }
        }
    }

    [pscustomobject]@{
        Changed               = $changed
        DryRun                = [bool]$PreviewOnly
        SettingsPath          = $settingsPathResolved
        BackupPath            = $backup
        ListProperty          = $read.ListProperty
        SplitTunnelingEnabled = if ($Enable) { $true } else { $stateBefore.SplitTunnelingEnabled }
        IncludeMode           = if ($IncludeMode) { $true } else { $stateBefore.IncludeMode }
        IncludeChatGptClassic = [bool]$IncludeChatGptClassic
        Added                 = $merged.Added
        Activated             = $merged.Activated
        RemovedStale          = $merged.RemovedStale
        Disabled              = $merged.Disabled
        TotalIncludedApps     = $merged.Total
        CodexExecutables      = @($codex.Paths)
        OmpExecutables        = @($codex.Paths | Where-Object { Test-OmpPath -Path ([string]$_) })
        OpencodeExecutables   = @($codex.Paths | Where-Object { Test-OpencodePath -Path ([string]$_) })
        ChatGptClassicExecutables = @($codex.Paths | Where-Object { Test-ChatGptClassicPath -Path ([string]$_) })
        DiscoverySources      = @($codex.Sources)
        ProtonRestarted       = $restarted
        Message               = if (-not $changed) { 'Managed app paths are already current.' } elseif ($PreviewOnly) { 'Preview only; no files were changed.' } else { 'Managed app paths were updated.' }
    }
}

function Invoke-AutoRefresh {
    param([string]$ExplicitSettingsPath)
    $preview = Invoke-Refresh -PreviewOnly -PreserveStale -ExplicitSettingsPath $ExplicitSettingsPath
    $pending = $preview.Added -gt 0 -or $preview.Activated -gt 0 -or $preview.Disabled -gt 0 -or
        -not $preview.IncludeMode -or -not $preview.SplitTunnelingEnabled
    if ($pending -and -not $DryRun -and -not (Test-ProtonVpnRunning)) {
        if ($CoreOnly -and $preview.Disabled -gt 0 -and $Mode -eq 'Gui') {
            $answer = [System.Windows.Forms.MessageBox]::Show(
                "Disable $($preview.Disabled) other active app rules? Other apps may lose VPN protection. A backup will be saved. Keep only these clients:`r`n$($preview.CodexExecutables -join [Environment]::NewLine)",
                'Confirm Codex-only routing', 'YesNo', 'Warning', 'Button2')
            if ($answer -ne 'Yes') { throw 'Cancelled. No settings changed. Use Rescan now to retry.' }
        }
        $result = Invoke-Refresh -Enable -IncludeMode -PreserveStale -ExplicitSettingsPath $preview.SettingsPath
        $result | Add-Member -NotePropertyName Pending -NotePropertyValue $false
        return $result
    }
    $preview | Add-Member -NotePropertyName Pending -NotePropertyValue $pending
    if ($pending -and -not $DryRun) {
        $preview.Message = 'Update pending: Proton VPN is running. No settings changed; close Proton yourself when safe, then run this command again to apply.'
    }
    return $preview
}

function Test-CodexDeployment {
    param([object[]]$Values)
    return [bool]($Values -match '^OpenAI\.Codex(?:_|PrimaryRuntime\.)')
}

function Show-ErrorMessage {
    param([Parameter(Mandatory)][string]$Message)

    try {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show($Message, 'Codex, OMP, and OpenCode to Proton VPN', 'OK', 'Error') | Out-Null
    }
    catch {
        Write-Error $Message
    }
}

function New-Label {
    param(
        [Parameter(Mandatory)][string]$Text,
        [Parameter(Mandatory)][int]$X,
        [Parameter(Mandatory)][int]$Y,
        [Parameter(Mandatory)][int]$Width,
        [Parameter(Mandatory)][int]$Height
    )

    $label = New-Object System.Windows.Forms.Label
    $label.Text = $Text
    $label.Location = New-Object System.Drawing.Point($X, $Y)
    $label.Size = New-Object System.Drawing.Size($Width, $Height)
    $label.AutoSize = $false
    return $label
}

function Get-GuiDefaultOptions {
    [pscustomobject]@{
        IncludeMode      = $true
        EnableSplitTunnel = $true
    }
}

function Show-Gui {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing

    [System.Windows.Forms.Application]::EnableVisualStyles()
    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'Codex, OMP, and OpenCode to Proton VPN'
    $form.StartPosition = 'CenterScreen'
    $form.Size = New-Object System.Drawing.Size(700, 620)
    $form.MinimumSize = New-Object System.Drawing.Size(620, 550)
    $form.BackColor = [System.Drawing.Color]::FromArgb(25, 25, 30)
    $form.ForeColor = [System.Drawing.Color]::White
    $guiDefaults = Get-GuiDefaultOptions

    $title = New-Label -Text 'Keep Codex, OMP, and OpenCode inside Proton VPN' -X 28 -Y 22 -Width 620 -Height 36
    $title.Font = New-Object System.Drawing.Font('Segoe UI Semibold', 18)
    $form.Controls.Add($title)

    $subtitle = New-Label -Text 'Refreshes versioned app executable paths after an update.' -X 30 -Y 62 -Width 620 -Height 26
    $subtitle.ForeColor = [System.Drawing.Color]::FromArgb(185, 185, 195)
    $form.Controls.Add($subtitle)

    $status = New-Label -Text 'Scanning Codex, OMP, OpenCode, and Proton VPN...' -X 30 -Y 104 -Width 620 -Height 54
    $status.Font = New-Object System.Drawing.Font('Segoe UI', 10)
    $status.ForeColor = [System.Drawing.Color]::FromArgb(220, 220, 230)
    $form.Controls.Add($status)

    $pathsLabel = New-Label -Text 'Discovered include-app executables' -X 30 -Y 174 -Width 620 -Height 22
    $pathsLabel.Font = New-Object System.Drawing.Font('Segoe UI Semibold', 10)
    $form.Controls.Add($pathsLabel)

    $pathsBox = New-Object System.Windows.Forms.ListBox
    $pathsBox.Location = New-Object System.Drawing.Point(30, 200)
    $pathsBox.Size = New-Object System.Drawing.Size(620, 150)
    $pathsBox.BackColor = [System.Drawing.Color]::FromArgb(39, 39, 47)
    $pathsBox.ForeColor = [System.Drawing.Color]::White
    $pathsBox.BorderStyle = 'FixedSingle'
    $form.Controls.Add($pathsBox)

    $restart = New-Object System.Windows.Forms.CheckBox
    $restart.Text = 'Restart Proton VPN after updating (may briefly disconnect VPN)'
    $restart.Location = New-Object System.Drawing.Point(30, 370)
    $restart.Size = New-Object System.Drawing.Size(620, 28)
    $restart.Checked = $true
    $restart.ForeColor = [System.Drawing.Color]::White
    $form.Controls.Add($restart)

    $includeMode = New-Object System.Windows.Forms.CheckBox
    $includeMode.Text = 'Also switch Proton VPN to Include mode'
    $includeMode.Location = New-Object System.Drawing.Point(30, 402)
    $includeMode.Size = New-Object System.Drawing.Size(620, 28)
    $includeMode.Checked = $guiDefaults.IncludeMode
    $includeMode.ForeColor = [System.Drawing.Color]::White
    $form.Controls.Add($includeMode)

    $enable = New-Object System.Windows.Forms.CheckBox
    $enable.Text = 'Also turn Split Tunneling on'
    $enable.Location = New-Object System.Drawing.Point(30, 434)
    $enable.Size = New-Object System.Drawing.Size(620, 28)
    $enable.Checked = $guiDefaults.EnableSplitTunnel
    $enable.ForeColor = [System.Drawing.Color]::White
    $form.Controls.Add($enable)

    $chatGptClassic = New-Object System.Windows.Forms.CheckBox
    $chatGptClassic.Text = 'Also include Microsoft Store ChatGPT Classic'
    $chatGptClassic.Location = New-Object System.Drawing.Point(30, 466)
    $chatGptClassic.Size = New-Object System.Drawing.Size(620, 28)
    $chatGptClassic.ForeColor = [System.Drawing.Color]::White
    $form.Controls.Add($chatGptClassic)

    $cleanup = New-Object System.Windows.Forms.CheckBox
    $cleanup.Text = 'Remove stale Codex/OMP/OpenCode/ChatGPT paths from previous updates'
    $cleanup.Location = New-Object System.Drawing.Point(30, 498)
    $cleanup.Size = New-Object System.Drawing.Size(620, 28)
    $cleanup.Checked = $true
    $cleanup.ForeColor = [System.Drawing.Color]::White
    $form.Controls.Add($cleanup)

    $apply = New-Object System.Windows.Forms.Button
    $apply.Text = 'Refresh include-app paths'
    $apply.Location = New-Object System.Drawing.Point(490, 537)
    $apply.Size = New-Object System.Drawing.Size(160, 34)
    $apply.BackColor = [System.Drawing.Color]::FromArgb(109, 76, 255)
    $apply.ForeColor = [System.Drawing.Color]::White
    $apply.FlatStyle = 'Flat'
    $form.Controls.Add($apply)
    $form.AcceptButton = $apply

    $close = New-Object System.Windows.Forms.Button
    $close.Text = 'Close'
    $close.Location = New-Object System.Drawing.Point(390, 537)
    $close.Size = New-Object System.Drawing.Size(90, 34)
    $close.BackColor = [System.Drawing.Color]::FromArgb(60, 60, 70)
    $close.ForeColor = [System.Drawing.Color]::White
    $close.FlatStyle = 'Flat'
    $form.Controls.Add($close)
    $close.Add_Click({ $form.Close() })

    if ($CodexOnly) {
        $form.Text = 'Codex to Proton VPN'
        $title.Text = 'Keep Codex inside Proton VPN'
        $subtitle.Text = 'Apply enables Split Tunneling in Include mode. Existing app rules are preserved.'
        $restart.Checked = $false
        $cleanup.Checked = $false
        foreach ($option in @($restart, $cleanup, $chatGptClassic, $enable, $includeMode)) {
            $option.Visible = $false
        }
        $pathsBox.Height = 250
        $pathsBox.HorizontalScrollbar = $true
        $hint = New-Label -Text 'This tool never closes Proton. When safe, quit Proton from the tray, click Apply, then reopen Proton and connect before using Codex.' -X 30 -Y 465 -Width 610 -Height 56
        $form.Controls.Add($hint)
        $apply.Text = 'Apply Include mode'
        if ($Watch) {
            $subtitle.Text = 'Watching Codex Store updates while this window is open. Minimize to keep watching.'
            $hint.Text = 'Changes apply automatically when Proton is closed. This tool never disconnects you. Close this window to stop watching.'
            if ($CoreOnly) {
                $hint.Text = 'Only Codex clients will stay enabled. Quit Proton when safe, then confirm disabling other apps. Reopen Proton and connect after saving.'
            }
            $apply.Text = 'Rescan now'
        }
    }

    $refreshScan = {
        $apply.Enabled = $false
        $pathsBox.Items.Clear()
        try {
            if ($Watch) {
                $scan = Invoke-AutoRefresh
                $monitor.Pending = $scan.Pending
            }
            else {
                $scan = Invoke-Refresh -PreviewOnly -IncludeChatGptClassic:$chatGptClassic.Checked
            }
            foreach ($path in $scan.CodexExecutables) {
                [void]$pathsBox.Items.Add($path)
            }

            $modeText = if ($scan.IncludeMode) { 'Include mode' } else { 'Include mode off' }
            $onText = if ($scan.SplitTunnelingEnabled) { 'on' } else { 'off' }
            $ompText = "; OMP: $($scan.OmpExecutables.Count); OpenCode: $($scan.OpencodeExecutables.Count)"
            $chatGptText = if ($chatGptClassic.Checked) { "; ChatGPT Classic: $($scan.ChatGptClassicExecutables.Count)" } else { '' }
            $status.Text = "Found $($scan.CodexExecutables.Count) executable(s)$ompText$chatGptText. Proton Split Tunneling is $onText; $modeText.\r\n$($scan.SettingsPath)"
            $status.ForeColor = [System.Drawing.Color]::FromArgb(220, 220, 230)
            if ($CodexOnly) {
                $status.Text = "Saved: Split Tunneling $onText; $modeText.`r`nFound $($scan.CodexExecutables.Count) Codex paths. Missing: $($scan.Added). Inactive: $($scan.Activated)."
            }
            else {
                if ($scan.IncludeMode) { $includeMode.Checked = $false }
                if ($scan.SplitTunnelingEnabled) { $enable.Checked = $false }
            }
            if ($Watch) {
                if ($scan.Pending) {
                    $status.Text += "`r`nWaiting for Proton to close. Rules to disable: $($scan.Disabled). No changes made."
                    $form.Text = 'Codex update pending - waiting for Proton to close'
                }
                elseif ($scan.Changed) {
                    $status.Text = "Verified Include mode. Added: $($scan.Added). Activated: $($scan.Activated). Disabled: $($scan.Disabled).`r`nReopen Proton and connect before using Codex."
                    $form.Text = 'Codex rules saved - reconnect Proton'
                }
                else { $form.Text = 'Codex rules current - watching for updates' }
            }
            $apply.Enabled = $true
        }
        catch {
            $status.Text = $_.Exception.Message
            $status.ForeColor = [System.Drawing.Color]::FromArgb(255, 140, 140)
            if ($Watch) {
                $monitor.Pending = $false
                $form.Text = 'Codex refresh failed - rescan required'
                $apply.Enabled = $true
            }
            else { Show-ErrorMessage -Message $_.Exception.Message }
        }
    }

    if ($Watch) {
        $monitor = @{ Pending = $false }
        $source = 'CodexDeployment-' + [guid]::NewGuid()
        $query = [System.Diagnostics.Eventing.Reader.EventLogQuery]::new(
            'Microsoft-Windows-AppXDeploymentServer/Operational',
            [System.Diagnostics.Eventing.Reader.PathType]::LogName, '*[System[EventID=400]]')
        $listener = [System.Diagnostics.Eventing.Reader.EventLogWatcher]::new($query)
        # Drain queued events on the UI thread. Only a deployment or pending
        # client exit triggers a scan; no scheduled scans or background task.
        $timer = New-Object System.Windows.Forms.Timer
        $timer.Interval = 1500
        $timer.Add_Tick({
            $rescan = $monitor.Pending -and -not (Test-ProtonVpnRunning)
            foreach ($eventItem in @(Get-Event -SourceIdentifier $source -ErrorAction SilentlyContinue)) {
                $record = $eventItem.SourceEventArgs.EventRecord
                try {
                    if ($eventItem.SourceEventArgs.EventException) {
                        $subtitle.Text = 'Windows update events unavailable. Use Rescan now or reopen this window.'
                    }
                    elseif (Test-CodexDeployment -Values @($record.Properties | ForEach-Object { $_.Value })) { $rescan = $true }
                }
                finally {
                    if ($record) { $record.Dispose() }
                    Remove-Event -EventIdentifier $eventItem.EventIdentifier
                }
            }
            if ($rescan) { & $refreshScan }
        })
        $apply.Add_Click({ & $refreshScan })
        try {
            try {
                Register-ObjectEvent -InputObject $listener -EventName EventRecordWritten -SourceIdentifier $source
                $listener.Enabled = $true
            }
            catch { $subtitle.Text = 'Windows update events unavailable. Use Rescan now or reopen this window.' }
            & $refreshScan
            $timer.Start()
            [void]$form.ShowDialog()
        }
        finally {
            $timer.Dispose()
            Unregister-Event -SourceIdentifier $source -ErrorAction SilentlyContinue
            $listener.Dispose()
        }
        return
    }

    & $refreshScan
    $chatGptClassic.Add_CheckedChanged({ & $refreshScan })

    $apply.Add_Click({
        $apply.Enabled = $false
        $close.Enabled = $false
        try {
            $result = Invoke-Refresh -Restart:$restart.Checked -Enable:$enable.Checked -IncludeMode:$includeMode.Checked -IncludeChatGptClassic:$chatGptClassic.Checked -PreserveStale:(-not $cleanup.Checked)
            $summary = @(
                $result.Message,
                "Added: $($result.Added)    Activated: $($result.Activated)    Removed stale: $($result.RemovedStale)",
                "Included app entries: $($result.TotalIncludedApps)",
                "Backup: $($result.BackupPath)",
                '',
                'If Proton VPN was connected, reconnect it before starting Codex, OMP, or OpenCode.'
            ) -join "\r\n"
            if ($CodexOnly) {
                $summary = "Verified: Split Tunneling on, Include mode, $($result.CodexExecutables.Count) active Codex paths.`r`nAdded: $($result.Added). Activated: $($result.Activated).`r`nConnect Proton before using Codex."
                if ($result.BackupPath) { $summary += "`r`nBackup: $($result.BackupPath)" }
            }
            [System.Windows.Forms.MessageBox]::Show($summary, $form.Text, 'OK', 'Information') | Out-Null
            $form.Close()
        }
        catch {
            Show-ErrorMessage -Message $_.Exception.Message
            $apply.Enabled = $true
            $close.Enabled = $true
        }
    })

    [void]$form.ShowDialog()
}

function Invoke-SelfTest {
    $CoreOnly = $false
    $CodexOnly = $false
    if (-not (Test-CodexDeployment -Values @(6, 'OpenAI.Codex_26.1212.2500.0_x64__example')) -or
        -not (Test-CodexDeployment -Values @(1, 'OpenAI.CodexPrimaryRuntime.v26-1214-906-0_26.1214.906.0_x64__example')) -or
        (Test-CodexDeployment -Values @(1, 'OpenAI.ChatGPT-Desktop_1.0_x64__example'))) {
        throw 'Self-test failed: unexpected Store update selection.'
    }
    $guiDefaults = Get-GuiDefaultOptions
    if (-not $guiDefaults.IncludeMode -or -not $guiDefaults.EnableSplitTunnel) {
        throw 'Self-test failed: GUI defaults must select Include mode and enable Split Tunneling.'
    }

    $base = if ($TestRoot) { $TestRoot } else { Join-Path ([System.IO.Path]::GetTempPath()) ("$($script:AppName)-selftest-" + [System.Guid]::NewGuid().ToString('N')) }
    New-Item -ItemType Directory -Path $base -Force | Out-Null

    $fixture = Join-Path $base 'UserSettings.fixture.json'
    $oldCodex = 'C:\Program Files\WindowsApps\OpenAI.Codex_26.519.3891.0_x64__2p2nqsd0c76g0\app\Codex.exe'
    $oldRuntime = 'C:\Users\Edward\.codex\.sandbox-bin\codex-command-runner-old.exe'
    $oldOmp = 'C:\Users\Edward\AppData\Local\omp\omp.exe'
    $oldOpencodeDesktop = 'C:\Users\Edward\AppData\Local\Programs\@opencode-aidesktop\OpenCode.exe'
    $oldOpencodeCli = 'C:\nvm4w\nodejs\node_modules\opencode-ai\node_modules\opencode-windows-x64\bin\opencode.exe'
    $oldChatGpt = 'C:\Program Files\WindowsApps\OpenAI.ChatGPT-Desktop_1.2026.150.0_x64__2p2nqsd0c76g0\app\ChatGPT Classic.exe'
    $otherApp = 'C:\Program Files\Mozilla Firefox\firefox.exe'
    $fixtureObject = [ordered]@{
        IsSplitTunnelingEnabled      = 'false'
        SplitTunnelingMode           = 'Standard'
        SplitTunnelingInverseAppsList = (@(
            [ordered]@{ AppFilePath = $oldCodex; AlternateAppFilePaths = @(); IsActive = $true },
            [ordered]@{ AppFilePath = $oldRuntime; AlternateAppFilePaths = @(); IsActive = $true },
            [ordered]@{ AppFilePath = $oldOmp; AlternateAppFilePaths = @(); IsActive = $true },
            [ordered]@{ AppFilePath = $oldOpencodeDesktop; AlternateAppFilePaths = @(); IsActive = $true },
            [ordered]@{ AppFilePath = $oldOpencodeCli; AlternateAppFilePaths = @(); IsActive = $true },
            [ordered]@{ AppFilePath = $oldChatGpt; AlternateAppFilePaths = @(); IsActive = $true },
            [ordered]@{ AppFilePath = $otherApp; AlternateAppFilePaths = @(); IsActive = $false }
        ) | ConvertTo-Json -Depth 10 -Compress)
    }
    $fixtureText = $fixtureObject | ConvertTo-Json -Depth 10
    Write-AtomicTextFile -Path $fixture -Text $fixtureText

    $testLocalAppData = Join-Path $base 'LocalAppData'
    $testStorage = Join-Path $testLocalAppData 'Proton\Proton VPN\Storage'
    New-Item -ItemType Directory -Path $testStorage -Force | Out-Null
    $liveSettings = Join-Path $testStorage 'UserSettings.fixture.json'
    $backupSettings = "$liveSettings.codex-backup-20990101-000000.json"
    Write-AtomicTextFile -Path $liveSettings -Text $fixtureText
    Write-AtomicTextFile -Path $backupSettings -Text $fixtureText
    [System.IO.File]::SetLastWriteTime($liveSettings, (Get-Date).AddMinutes(-1))
    [System.IO.File]::SetLastWriteTime($backupSettings, (Get-Date))

    $previousLocalAppData = $env:LOCALAPPDATA
    try {
        $env:LOCALAPPDATA = $testLocalAppData
        $selectedSettings = Find-ProtonSettingsFile
    }
    finally {
        $env:LOCALAPPDATA = $previousLocalAppData
    }
    if ((Normalize-PathString -Path $selectedSettings) -ne (Normalize-PathString -Path $liveSettings)) {
        throw 'Self-test failed: Proton settings discovery selected a backup instead of the live settings file.'
    }

    $newCodex = 'C:\Program Files\WindowsApps\OpenAI.Codex_26.727.6591.0_x64__2p2nqsd0c76g0\app\Codex.exe'
    $newRunner = 'C:\Program Files\WindowsApps\OpenAI.Codex_26.727.6591.0_x64__2p2nqsd0c76g0\app\resources\cua_node\bin\node.exe'
    $newOmp = 'C:\Users\Edward\.bun\bin\omp.exe'
    $newOpencodeDesktop = 'C:\Users\Edward\AppData\Local\Programs\@opencode-aidesktop\OpenCode.exe'
    $newOpencodeCli = 'C:\nvm4w\nodejs\node_modules\opencode-ai\node_modules\opencode-windows-x64-baseline\bin\opencode.exe'
    $newOpencodeHelper = 'C:\Users\Edward\AppData\Local\Programs\@opencode-aidesktop\resources\elevate.exe'
    $newChatGpt = 'C:\Program Files\WindowsApps\OpenAI.ChatGPT-Desktop_1.2026.190.0_x64__2p2nqsd0c76g0\app\ChatGPT Classic.exe'
    $raw = Read-ProtonSettings -Path $fixture
    $merge = Merge-CodexApps -ExistingApps $raw.Apps -DesiredPaths @($newCodex, $newRunner, $newOmp, $newOpencodeDesktop, $newOpencodeCli, $newOpencodeHelper, $newChatGpt)

    if ($merge.Added -ne 6 -or $merge.RemovedStale -ne 5 -or
        @($merge.Apps | Where-Object { $_.AppFilePath -eq $otherApp }).Count -ne 1 -or
        @($merge.Apps | Where-Object { $_.AppFilePath -eq $newOmp }).Count -ne 1 -or
        @($merge.Apps | Where-Object { $_.AppFilePath -eq $newOpencodeDesktop }).Count -ne 1 -or
        @($merge.Apps | Where-Object { $_.AppFilePath -eq $newOpencodeCli }).Count -ne 1 -or
        @($merge.Apps | Where-Object { $_.AppFilePath -eq $newOpencodeHelper }).Count -ne 1 -or
        @($merge.Apps | Where-Object { $_.AppFilePath -eq $newChatGpt }).Count -ne 1) {
        $paths = @($merge.Apps | ForEach-Object { $_.AppFilePath }) -join '; '
        throw 'Self-test failed: stale managed-app replacement or non-managed-app preservation is incorrect.'
    }

    if (-not (Test-CodexPath -Path 'C:\Users\Edward\AppData\Local\codex-router\.venv\Scripts\python.exe') -or
        -not (Test-CodexPath -Path 'C:\Users\Edward\AppData\Local\OpenAI\Codex\runtimes\cua_node\current\bin\node.exe')) {
        throw 'Self-test failed: Codex-router and per-user runtime paths were not classified as managed.'
    }

    if (-not (Test-OmpPath -Path $oldOmp) -or -not (Test-OmpPath -Path $newOmp)) {
        throw 'Self-test failed: OMP binary and Bun shim paths were not classified as managed.'
    }

    if (-not (Test-OpencodePath -Path $oldOpencodeDesktop) -or
        -not (Test-OpencodePath -Path $oldOpencodeCli) -or
        -not (Test-OpencodePath -Path $newOpencodeCli) -or
        -not (Test-OpencodePath -Path $newOpencodeHelper) -or
        -not (Test-ManagedAppPath -Path $newOpencodeDesktop)) {
        throw 'Self-test failed: OpenCode desktop and CLI paths were not classified as managed.'
    }

    Set-PropertyString -Object $raw.Settings -Name 'SplitTunnelingMode' -Value 'Inverse'
    Set-PropertyString -Object $raw.Settings -Name 'IsSplitTunnelingEnabled' -Value 'true'
    $raw.Settings.$($raw.ListProperty) = ($merge.Apps | ConvertTo-Json -Depth 20 -Compress)
    Write-AtomicTextFile -Path $fixture -Text ($raw.Settings | ConvertTo-Json -Depth 20)
    $roundTrip = Read-ProtonSettings -Path $fixture

    if ($roundTrip.Settings.IsSplitTunnelingEnabled -ne 'true' -or
        $roundTrip.Settings.SplitTunnelingMode -ne 'Inverse' -or
        @($roundTrip.Apps | Where-Object { $_.AppFilePath -eq $newCodex }).Count -ne 1) {
        throw 'Self-test failed: JSON round-trip did not preserve the updated include list.'
    }

    # Exercise the launcher's actual merge/write path against the fixture only.
    $CodexOnly = $true
    $fixtureBin = Join-Path $testLocalAppData ("fixture-" + [guid]::NewGuid().ToString('N') + '\OpenAI\Codex\bin')
    $direct = Join-Path $fixtureBin 'codex.exe'
    $versioned = Join-Path $fixtureBin 'new-version\codex.exe'
    New-Item -ItemType Directory -Path (Split-Path $versioned) -Force | Out-Null
    foreach ($path in @($direct, $versioned)) {
        New-Item -ItemType File -Path $path | Out-Null
    }
    function Get-CodexExecutables {
        param([switch]$IncludeChatGptClassic)
        Get-DiscoveredFiles -Roots @((Split-Path $direct)) -Paths ([System.Collections.Generic.List[string]]::new()) -Sources @('fixture')
    }
    $fixtureObject.SplitTunnelingInverseAppsList = (@(
        [ordered]@{ AppFilePath = $direct; AlternateAppFilePaths = @(); IsActive = $false },
        [ordered]@{ AppFilePath = $otherApp; AlternateAppFilePaths = @('other'); IsActive = $false; Extra = 1 }
    ) | ConvertTo-Json -Depth 10 -Compress)
    $before = $fixtureObject | ConvertTo-Json -Depth 10
    Write-AtomicTextFile -Path $fixture -Text $before
    function Test-ProtonVpnRunning { return $running }
    $running = $true
    try {
        $null = Invoke-Refresh -ExplicitSettingsPath $fixture
        throw 'Self-test failed: running Proton should block changes.'
    }
    catch { if ($_.Exception.Message -notlike 'Proton is still running*') { throw } }
    $pendingScan = Invoke-AutoRefresh -ExplicitSettingsPath $fixture
    if (-not $pendingScan.Pending -or [IO.File]::ReadAllText($fixture) -cne $before) {
        throw 'Automatic refresh did not defer while Proton was running.'
    }
    # A second release can arrive before the user quits Proton.
    $nextVersion = Join-Path $fixtureBin 'next-version\codex.exe'
    New-Item -ItemType Directory -Path (Split-Path $nextVersion) | Out-Null
    New-Item -ItemType File -Path $nextVersion | Out-Null
    $running = $false
    $updated = Invoke-AutoRefresh -ExplicitSettingsPath $fixture
    $again = Invoke-AutoRefresh -ExplicitSettingsPath $fixture
    $saved = Read-ProtonSettings -Path $fixture
    if ($updated.Pending -or $updated.Added -ne 2 -or $updated.Activated -ne 1 -or $again.Changed -or
        $nextVersion -notin $saved.Apps.AppFilePath -or
        [IO.File]::ReadAllText($updated.BackupPath) -cne $before -or
        $saved.Settings.SplitTunnelingMode -ne 'Inverse' -or $saved.Settings.IsSplitTunnelingEnabled -ne 'true' -or
        $saved.Apps[1].IsActive -or $saved.Apps[1].Extra -ne 1 -or $saved.Apps[1].AlternateAppFilePaths[0] -ne 'other') {
        throw 'Self-test failed: Codex-only Include refresh, backup, or preservation.'
    }

    $CoreOnly = $true
    if (-not (Test-CoreClient $newCodex) -or (Test-CoreClient $newRunner) -or
        (Test-CoreClient 'C:\nvm4w\nodejs\node.exe') -or (Test-CoreClient $otherApp)) {
        throw 'Core client selection failed.'
    }
    $saved.Apps[1].IsActive = $true
    $saved.Apps[0].AlternateAppFilePaths = @('C:\Windows\System32\cmd.exe')
    $strictFixture = Join-Path $base 'UserSettings.core.json'
    $saved.Settings.SplitTunnelingInverseAppsList = ConvertTo-Json -InputObject $saved.Apps -Depth 10 -Compress
    Write-AtomicTextFile -Path $strictFixture -Text ($saved.Settings | ConvertTo-Json -Depth 10)
    $strict = Invoke-AutoRefresh -ExplicitSettingsPath $strictFixture
    $clean = Read-ProtonSettings -Path $strictFixture
    $repeat = Invoke-AutoRefresh -ExplicitSettingsPath $strictFixture
    if ($strict.Disabled -ne 2 -or $clean.Apps[0].IsActive -or $clean.Apps[1].IsActive -or
        $clean.Apps[1].Extra -ne 1 -or $repeat.Changed -or $repeat.Pending) {
        throw 'Core-only cleanup or repeat check failed.'
    }

    [pscustomobject]@{
        Passed       = $true
        Fixture      = $fixture
        Added        = $merge.Added
        RemovedStale = $merge.RemovedStale
        Message      = 'All CodexProtonVpn self-tests passed, including GUI defaults, OMP, OpenCode, and ChatGPT Classic handling.'
    }
}

function Test-IsAdministrator {
    try {
        $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
        return $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
    }
    catch {
        return $false
    }
}

function Start-ElevatedGui {
    $hostPath = (Get-Process -Id $PID -ErrorAction SilentlyContinue).Path
    if (-not $hostPath) {
        $hostPath = 'powershell.exe'
    }

    $arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Mode Gui'
    if ($CodexOnly) { $arguments += ' -CodexOnly' }
    if ($Watch) { $arguments += ' -Watch' }
    if ($CoreOnly) { $arguments += ' -CoreOnly' }
    Start-Process -FilePath $hostPath -ArgumentList $arguments -Verb RunAs | Out-Null
}

if ($CoreOnly -and (-not $CodexOnly -or ($Mode -eq 'Gui' -and -not $Watch))) {
    throw 'Use -CoreOnly with -CodexOnly and, for the GUI, -Watch.'
}
if ($Watch -and ($Mode -ne 'Gui' -or -not $CodexOnly -or $DryRun -or $RestartProton -or $SettingsPath)) {
    throw 'Watch requires -Mode Gui -CodexOnly without restart, dry-run or settings overrides.'
}

if ($Mode -eq 'Gui' -and -not (Test-IsAdministrator)) {
    Start-ElevatedGui
    exit 0
}

try {
    switch ($Mode) {
        'Gui' {
            Show-Gui
        }
        'Scan' {
            $result = Invoke-Refresh -PreviewOnly -IncludeChatGptClassic:$IncludeChatGptClassic -PreserveStale:$KeepStale -ExplicitSettingsPath $SettingsPath
            if ($Json) { $result | ConvertTo-Json -Depth 10 } else { $result | Format-List }
        }
        'Apply' {
            $result = Invoke-Refresh -PreviewOnly:$DryRun -Restart:$RestartProton -Enable:$EnableSplitTunnel -IncludeMode:$SetIncludeMode -IncludeChatGptClassic:$IncludeChatGptClassic -PreserveStale:$KeepStale -ExplicitSettingsPath $SettingsPath
            if ($Json) { $result | ConvertTo-Json -Depth 10 } else { $result | Format-List }
        }
        'Auto' {
            $result = Invoke-AutoRefresh -ExplicitSettingsPath $SettingsPath
            if ($Json) { $result | ConvertTo-Json -Depth 10 } else { $result | Format-List }
        }
        'SelfTest' {
            $result = Invoke-SelfTest
            if ($Json) { $result | ConvertTo-Json -Depth 10 } else { $result | Format-List }
        }
    }
}
catch {
    if ($Mode -eq 'Gui') {
        Show-ErrorMessage -Message $_.Exception.Message
        exit 1
    }
    throw
}
