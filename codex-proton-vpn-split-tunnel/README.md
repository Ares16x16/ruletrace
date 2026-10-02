# Codex, OMP, and OpenCode → Proton VPN

This Windows utility refreshes the Proton VPN split-tunnel include-app list for OpenAI Codex, Oh My Pi (OMP), and OpenCode. It discovers the versioned Microsoft Store app, per-user Codex bundles and runtimes, the executables used by a local `codex-router` installation, OMP installed as a Windows binary or Bun shim, and OpenCode installed as a desktop app or npm CLI. The optional ChatGPT Classic checkbox adds the separate Microsoft Store app.

## One-click use

Double-click `Add-Codex-to-ProtonVPN.cmd`. Proton protects its settings file, so the launcher requests Administrator access automatically.

The window preselects both **Also switch Proton VPN to Include mode** and **Also turn Split Tunneling on**, so Codex, OMP, and OpenCode can be the only selected app group. Select **Also include Microsoft Store ChatGPT Classic** if needed, then apply and reconnect the VPN before starting Codex, OMP, or OpenCode.

The refresh includes active router Node/Python/LiteLLM/Electron processes, installed Codex helpers, OMP-specific executables such as `%LOCALAPPDATA%\omp\omp.exe` and `%USERPROFILE%\.bun\bin\omp.exe`, and OpenCode executables such as `%LOCALAPPDATA%\Programs\@opencode-aidesktop\OpenCode.exe` plus the npm `opencode-ai` CLI binaries. OMP configuration and sessions remain under `%USERPROFILE%\.omp\agent`; that directory is not an application and is not added to Proton VPN.

Generic shared programs such as Git Bash, Git, Node.js, and Chrome are not added for OMP. Adding them would route every use of those programs through the VPN, including sessions unrelated to OMP. Add an external tool manually only when its own network traffic also needs the tunnel.

## Command line

On-demand checks use `-Mode Auto -Json`; no schedule or background watcher is installed. This scans all Codex bundle/runtime executables, cached primary runtimes, installed VS Code Codex extensions, and stable plugin `latest` aliases. It adds missing paths and enables Include mode only when Proton's client is closed. While Proton is running it reports `Pending: true` and leaves settings and the VPN connection untouched. It never closes or restarts Proton. Run the command again after closing Proton yourself when safe, then start Proton yourself after the update has been applied. The `.cmd` launcher still opens the existing GUI; its restart option remains separate from Auto mode.

Run `powershell.exe -NoProfile -File .\Verify-AutoRefresh.ps1` to verify the no-interruption rule without accessing Proton settings.

Run these commands from an elevated PowerShell window (the `.cmd` launcher handles elevation for the GUI):

```powershell
# Preview discovery; no files are changed
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\CodexProtonVpn.ps1 -Mode Scan -IncludeChatGptClassic

# Apply, enable split tunneling, switch to Include mode, and restart Proton VPN
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\CodexProtonVpn.ps1 -Mode Apply -IncludeChatGptClassic -EnableSplitTunnel -SetIncludeMode -RestartProton

# Run the machine-independent self-test
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\CodexProtonVpn.ps1 -Mode SelfTest
```

Each real update creates a timestamped backup beside Proton's settings file. The utility does not change VPN servers, account credentials, kill-switch settings, or firewall policy.

## Requirements

- Windows desktop Proton VPN with split tunneling available.
- OpenAI Codex, OMP, and/or OpenCode installed for the current Windows user.
- Administrator access when reading or updating Proton's protected settings file.

If Proton changes its settings schema, the script stops with an error instead of guessing; Proton VPN's own **Add** button remains the fallback.
