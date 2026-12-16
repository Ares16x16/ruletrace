# Codex, OMP, and OpenCode → Proton VPN

This Windows utility refreshes the Proton VPN split-tunnel include-app list for OpenAI Codex, Oh My Pi (OMP), and OpenCode. It discovers the versioned Microsoft Store app, per-user Codex bundles and runtimes, the executables used by a local `codex-router` installation, OMP installed as a Windows binary or Bun shim, and OpenCode installed as a desktop app or npm CLI. The optional ChatGPT Classic checkbox adds the separate Microsoft Store app.

## One-click use

Double-click `Add-Codex-to-ProtonVPN.cmd` and approve the Administrator prompt. The launcher uses `-Mode Gui -CodexOnly -CoreOnly -Watch`. It scans immediately and listens for Store deployments while open or minimized. Closing it ends monitoring; nothing runs at login or on a schedule.

If Proton is closed, the launcher automatically adds and activates missing rules and enables Split Tunneling in Include mode. If Proton is running it waits. When a brief interruption is safe, quit Proton from the tray, **wait for the tool to confirm the save**, then reopen Proton and connect. The tool never stops or restarts Proton. It backs up the settings and checks the saved mode, enabled flag and active paths. This does not test the VPN connection.

Use **Rescan now** for standalone npm or VS Code updates, if Windows deployment events are unavailable, or to retry a failed scan. For a manual preview and Apply button, use `-Mode Gui -CodexOnly` without `-Watch`.

The launcher keeps only the desktop client and native Codex executables (Store, per-user, npm/NVM and VS Code extensions) active. When other app rules need disabling, confirm the list after quitting Proton. This includes manually selected apps: they may lose VPN protection. Disabled entries remain available to reselect. Tools launched by Codex, such as Python, Node and shells, are outside this list. DNS, LAN and IP settings are unchanged.

Preview with `-Mode Scan -CodexOnly -CoreOnly -Json`. Command-line Apply/Auto with both switches disables other app rules without a dialog. Omit `-CoreOnly` to keep existing rules and include Codex helpers.

For the original multi-app window, run `powershell.exe -NoProfile -File .\CodexProtonVpn.ps1 -Mode Gui` without `-CodexOnly`. That window has separate restart and cleanup options.

The refresh includes active router Node/Python/LiteLLM/Electron processes, installed Codex helpers, OMP-specific executables such as `%LOCALAPPDATA%\omp\omp.exe` and `%USERPROFILE%\.bun\bin\omp.exe`, and OpenCode executables such as `%LOCALAPPDATA%\Programs\@opencode-aidesktop\OpenCode.exe` plus the npm `opencode-ai` CLI binaries. OMP configuration and sessions remain under `%USERPROFILE%\.omp\agent`; that directory is not an application and is not added to Proton VPN.

Generic shared programs such as Git Bash, Git, Node.js, and Chrome are not added for OMP. Adding them would route every use of those programs through the VPN, including sessions unrelated to OMP. Add an external tool manually only when its own network traffic also needs the tunnel.

## Command line

Use `-Mode Scan -CodexOnly -Json` for a read-only check or `-Mode Auto -CodexOnly -Json` for an on-demand refresh. Auto returns `Pending: true` if changes are needed while Proton is running. Run it again after quitting Proton yourself when safe, then reopen and connect. Without `-CodexOnly` the command line retains multi-app discovery.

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
