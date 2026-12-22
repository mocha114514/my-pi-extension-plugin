import { spawn } from "node:child_process";

/** A detached helper process to launch, e.g. powershell.exe or notify-send. */
export interface NotificationCommand {
	command: string;
	args: string[];
}

/**
 * Builds the native notification commands for a platform (zero dependencies).
 * When soundPath points to the synthesized chime, it is played with the
 * platform's built-in player and the popup itself is silenced; otherwise the
 * platform's default notification sound is used.
 */
export function buildNotificationCommands(
	title: string,
	body: string,
	soundPath?: string,
	platform: NodeJS.Platform = process.platform,
): NotificationCommand[] {
	switch (platform) {
		case "win32": return [windowsCommand(title, body, soundPath)];
		case "darwin": return macOSCommands(title, body, soundPath);
		default: return linuxCommands(title, body, soundPath);
	}
}

/**
 * Fire a native notification. Only an unsuccessful audio path falls back
 * to the terminal bell; popup-only failures must not double the chime.
 */
export function notifyTurnComplete(title: string, body: string, soundPath?: string): void {
	dispatchNotification(buildNotificationCommands(title, body, soundPath));
}

type Helper = Pick<ReturnType<typeof spawn>, "once" | "unref">;
type Launch = (command: string, args: string[]) => Helper;

function launch(command: string, args: string[]): Helper {
	// DETACHED_PROCESS can make PowerShell exit before showing the toast.
	return spawn(command, args, { detached: process.platform !== "win32", stdio: "ignore", windowsHide: true });
}

/** A single helper owns sound, or the last command is a separate player and
 * the popup is silent. A failed popup must not ring over a successful player.
 * Spawn errors and close can both fire for one failure; settle only once. */
export function dispatchNotification(
	commands: NotificationCommand[],
	start: Launch = launch,
	bell: () => void = ringBell,
): void {
	let settled = false;
	const finishSound = (success: boolean) => {
		if (settled) return;
		settled = true;
		if (!success) bell();
	};
	commands.forEach(({ command, args }, index) => {
		const audible = index === commands.length - 1;
		try {
			const child = start(command, args);
			child.once("error", () => { if (audible) finishSound(false); });
			if (audible) child.once("close", code => finishSound(code === 0));
			child.unref();
		} catch {
			if (audible) finishSound(false);
		}
	});
}

/** Last-resort audible signal when no native notifier is available. */
function ringBell(): void {
	try { process.stderr.write("\u0007"); } catch { /* best effort */ }
}

/**
 * Windows toast via WinRT, using the built-in PowerShell AppID so no AppUserModelID
 * registration is required. With a custom soundPath the toast is silenced and the
 * WAV is played via System.Media.SoundPlayer (falling back to a system sound);
 * without one the toast XML carries the default notification sound. If the WinRT
 * path fails entirely, the script falls back to a NotifyIcon balloon plus a system
 * sound. The script is passed base64-encoded (UTF-16LE) via -EncodedCommand, which
 * avoids quoting issues and bypasses the execution policy. Title, body and sound
 * path are embedded as single-quoted literals (single quotes doubled): -EncodedCommand
 * accepts no trailing arguments, so this escaping is the only injection boundary.
 */
function windowsCommand(title: string, body: string, soundPath?: string): NotificationCommand {
	const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;
	const script = [
		"$ErrorActionPreference = 'Stop'",
		`$title = ${literal(title)}; $body = ${literal(body)}`,
		`$soundPath = ${soundPath ? literal(soundPath) : "$null"}`,
		"try {",
		"\t[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
		"\t[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null",
		"\t$escape = { [System.Security.SecurityElement]::Escape($args[0]) }",
		"\t$audio = if ($soundPath) { '<audio silent=\"true\"/>' } else { '<audio src=\"ms-winsoundevent:Notification.Default\"/>' }",
		"\t$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
		"\t$xml.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text>' + (& $escape $title) + '</text><text>' + (& $escape $body) + '</text></binding></visual>' + $audio + '</toast>')",
		"\t$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
		"\t[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($toast)",
		"\tif ($soundPath) {",
		"\t\ttry { (New-Object System.Media.SoundPlayer $soundPath).PlaySync() }",
		"\t\tcatch { [System.Media.SystemSounds]::Asterisk.Play() }",
		"\t}",
		"} catch {",
		"\tAdd-Type -AssemblyName System.Windows.Forms",
		"\tAdd-Type -AssemblyName System.Drawing",
		"\t$icon = New-Object System.Windows.Forms.NotifyIcon",
		"\t$icon.Icon = [System.Drawing.SystemIcons]::Information",
		"\t$icon.BalloonTipTitle = $title",
		"\t$icon.BalloonTipText = $body",
		"\t$icon.Visible = $true",
		"\t$icon.ShowBalloonTip(4000)",
		"\t[System.Media.SystemSounds]::Asterisk.Play()",
		"\ttry { Start-Sleep -Seconds 5; $icon.Dispose() } catch {}",
		"\texit 0",
		"}",
	].join("\n");
	const encoded = Buffer.from(script, "utf16le").toString("base64");
	return {
		command: "powershell.exe",
		args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
	};
}

/**
 * macOS notification via AppleScript. With a custom soundPath the popup omits its
 * sound and afplay (built-in) plays the WAV instead; without one the notification
 * carries the built-in "Glass" sound.
 */
function macOSCommands(title: string, body: string, soundPath?: string): NotificationCommand[] {
	const escape = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	const sound = soundPath ? "" : ' sound name "Glass"';
	const popup: NotificationCommand = {
		command: "osascript",
		args: ["-e", `display notification "${escape(body)}" with title "${escape(title)}"${sound}`],
	};
	return soundPath ? [popup, { command: "afplay", args: [soundPath] }] : [popup];
}

/**
 * Linux: paplay owns the only audible path, including the default chime.
 * Suppress the desktop daemon's own sound to avoid a second notification.
 */
function linuxCommands(title: string, body: string, soundPath?: string): NotificationCommand[] {
	const popup: NotificationCommand = {
		command: "notify-send",
		args: ["--app-name=Pi", "--hint=boolean:suppress-sound:true", title, body],
	};
	const sound: NotificationCommand = soundPath
		? { command: "paplay", args: [soundPath] }
		: { command: "paplay", args: ["/usr/share/sounds/freedesktop/stereo/complete.oga"] };
	return [popup, sound];
}
