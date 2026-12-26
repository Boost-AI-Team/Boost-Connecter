import { spawn } from 'node:child_process'

/**
 * Windows desktop helper: bring the DSH window to the foreground and pin it
 * topmost while a phone -> PC file offer is waiting for an answer, so the user
 * sees the receive prompt even if DSH was minimized or in the background.
 * On other platforms (or when PowerShell is unavailable) this is a no-op.
 */
const CS = [
  'using System;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public static class BoostWin {',
  '  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);',
  '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);',
  '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
  '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);',
  '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
  '  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int cmd);',
  '  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);',
  '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);',
  '  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool altTab);',
  '}',
].join('\n')

export function buildWindowScript(mode) {
  const action = mode === 'show'
    ? [
      '  [void][BoostWin]::ShowWindowAsync($script:found, 9)',
      '  [void][BoostWin]::SetWindowPos($script:found, [System.IntPtr]::new(-1), 0, 0, 0, 0, 0x0043)',
      '  $fg = [BoostWin]::GetForegroundWindow()',
      '  $fgPid = [uint32]0',
      '  $fgThread = [BoostWin]::GetWindowThreadProcessId($fg, [ref]$fgPid)',
      '  $targetPid = [uint32]0',
      '  $targetThread = [BoostWin]::GetWindowThreadProcessId($script:found, [ref]$targetPid)',
      '  if ($fgThread -ne $targetThread) { [void][BoostWin]::AttachThreadInput($fgThread, $targetThread, $true) }',
      '  [void][BoostWin]::BringWindowToTop($script:found)',
      '  [void][BoostWin]::SetForegroundWindow($script:found)',
      '  [void][BoostWin]::SetFocus($script:found)',
      '  [BoostWin]::SwitchToThisWindow($script:found, $true)',
      '  if ($fgThread -ne $targetThread) { [void][BoostWin]::AttachThreadInput($fgThread, $targetThread, $false) }',
    ].join('\n')
    : '  [void][BoostWin]::SetWindowPos($script:found, [System.IntPtr]::new(-2), 0, 0, 0, 0, 0x0013)'
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `Add-Type -TypeDefinition @'\n${CS}\n'@`,
    '$script:found = [IntPtr]::Zero',
    '$callback = [BoostWin+EnumProc]{',
    '  param([IntPtr]$h, [IntPtr]$l)',
    '  if (-not [BoostWin]::IsWindowVisible($h)) { return $true }',
    '  $className = New-Object System.Text.StringBuilder 256',
    '  [void][BoostWin]::GetClassName($h, $className, 256)',
    "  if ($className.ToString() -ne 'Chrome_WidgetWin_1') { return $true }",
    '  $title = New-Object System.Text.StringBuilder 512',
    '  [void][BoostWin]::GetWindowText($h, $title, 512)',
    '  $procId = [uint32]0',
    '  [void][BoostWin]::GetWindowThreadProcessId($h, [ref]$procId)',
    '  $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue',
    "  if (($proc -and $proc.ProcessName -like 'DeepSeek*') -or ($title.ToString() -like '*DeepSeek Harness*')) { $script:found = $h; return $false }",
    '  return $true',
    '}',
    '[void][BoostWin]::EnumWindows($callback, [System.IntPtr]::Zero)',
    'if ($script:found -ne [System.IntPtr]::Zero) {',
    action,
    '}',
  ].join('\n')
}

export function pinDshWindow(mode, { spawnImpl = spawn, platform = process.platform } = {}) {
  if (platform !== 'win32') return false
  try {
    const encoded = Buffer.from(buildWindowScript(mode), 'utf16le').toString('base64')
    const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: 'ignore',
    })
    child.on?.('error', () => {})
    child.unref?.()
    return true
  } catch { return false }
}

/** AppUserModelID of the installed DeepSeek Harness shortcut (toasts show as the DSH app). */
export const DSH_TOAST_APP_ID = 'com.deepseek.dsh'

/** PowerShell script for a native Windows toast notification (Windows PowerShell 5.1 WinRT). */
export function buildToastScript() {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    '$title = [System.Security.SecurityElement]::Escape([string]$env:BOOST_TOAST_TITLE)',
    '$body = [System.Security.SecurityElement]::Escape([string]$env:BOOST_TOAST_BODY)',
    "$xmlText = '<toast duration=\"long\"><visual><binding template=\"ToastGeneric\"><text>' + $title + '</text><text>' + $body + '</text></binding></visual></toast>'",
    '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
    '$xml.LoadXml($xmlText)',
    '$toast = New-Object Windows.UI.Notifications.ToastNotification $xml',
    '$appId = [string]$env:BOOST_TOAST_APPID',
    "if ([string]::IsNullOrWhiteSpace($appId)) { $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe' }",
    '$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)',
    '$notifier.Show($toast)',
  ].join('\n')
}

/** Show a Windows toast notification as "DeepSeek Harness" (best effort, Windows only). */
export function showDesktopToast(title, body, { spawnImpl = spawn, platform = process.platform, appId = DSH_TOAST_APP_ID } = {}) {
  if (platform !== 'win32') return false
  try {
    const encoded = Buffer.from(buildToastScript(), 'utf16le').toString('base64')
    const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: 'ignore',
      env: { ...process.env, BOOST_TOAST_TITLE: String(title ?? '').slice(0, 120), BOOST_TOAST_BODY: String(body ?? '').slice(0, 300), BOOST_TOAST_APPID: appId },
    })
    child.on?.('error', () => {})
    child.unref?.()
    return true
  } catch { return false }
}

/** Debounced last-state dispatcher; only spawns on a real transition. */
export function createWindowPin(options = {}) {
  let last = ''
  return {
    set(mode) {
      const next = mode === 'show' ? 'show' : 'release'
      if (next === last) return
      last = next
      if (!pinDshWindow(next, options)) last = ''
    },
  }
}
