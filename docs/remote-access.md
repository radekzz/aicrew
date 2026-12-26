# Remote access and autostart

How to keep the studio running on a Mac and control it from a phone. All commands are run on the Mac in Terminal, from the studio folder. Nothing here opens the studio to the public internet.

## Which way to use

| You want to | Use | Section |
|---|---|---|
| create and control studio projects | dashboard over Tailscale | [2](#2-dashboard-on-the-phone) |
| continue a project you have open in VS Code or a terminal | Claude Code Remote Control | [4](#4-claude-code-sessions-from-the-phone) |
| do anything else on the Mac | Screen Sharing over Tailscale | [5](#5-the-whole-mac-screen) |

## Before you leave the Mac

```bash
pnpm remote
```

It starts the studio if it is not running, connects Tailscale, sets up the address for the phone, keeps the Mac awake, checks the AI providers, disk space and battery, and ends with **Ready** and the address, or with a list of what is missing. You can run it again at any time. The first time you also need the phone set up: Tailscale (section 1) and the admin token (section 2).

It uses autostart from section 3 when you have it. Without it, the studio runs in the background until you restart the Mac or stop it with `kill $(lsof -tiTCP:4317 -sTCP:LISTEN)`; its log is `~/.aicrew/studio.log`.

The same checks by hand:

1. The Mac is plugged in and its lid is open (or an external display is connected). On battery below 20 % the studio starts no new tasks.
2. You are signed in to the Mac. A locked screen is fine.
3. Tailscale is connected on the Mac and on the phone: `tailscale status` lists both.
4. The studio runs: `curl -s http://127.0.0.1:4317/api/health` answers.
5. `pnpm doctor` shows a signed-in provider, enough free disk space and no missing browser.
6. The dashboard opens on the phone with **mobile data**, not only on the home Wi-Fi.

## 1. Tailscale

Tailscale connects your own devices into a private network (a *tailnet*).

1. Install it on the Mac and on the phone from https://tailscale.com/download and sign in to the **same account** on both.
2. On the Mac, click the Tailscale icon in the menu bar and choose **Connect**. Turn on starting at login in its settings.
3. Check the connection:

```bash
tailscale status
tailscale ip -4
```

If the `tailscale` command is missing, install the command line tool from the settings of the Mac app.

## 2. Dashboard on the phone

The studio keeps listening on `127.0.0.1` only. Tailscale forwards an HTTPS address of your tailnet to it:

```bash
tailscale serve --bg 4317
tailscale serve status
```

The first run may print a link where you allow HTTPS for your tailnet. The second command shows the address, for example `https://my-mac.example-tailnet.ts.net`. The setting survives restarts. The first visit can take a while, because the certificate is being issued.

Copy the admin token to the clipboard without showing it on screen:

```bash
node -p 'JSON.parse(require("fs").readFileSync(require("os").homedir()+"/.aicrew/config.json","utf8")).adminToken' | tr -d '\n' | pbcopy
```

Open the address on the phone and sign in with the token. The browser remembers it. Move the token through a password manager or type it in; do not send it by e-mail or chat. In the phone browser, **Add to Home screen** gives you an icon.

On a small screen the menu is behind the button at the top. You can create a project, watch it, pause it, resume it and add a new wish.

To turn the address off:

```bash
tailscale serve reset
```

This removes every `tailscale serve` setting on the Mac, not only the studio's.

**Rules**

- Never use `tailscale funnel` for the studio. It would publish the dashboard on the internet.
- Every device in your tailnet can open the sign-in page, and whoever has the admin token controls the studio. Keep other people's devices out of the tailnet or limit them with Tailscale access rules.
- HTTPS certificates are listed in public logs, so the Mac's name in the tailnet becomes public. Rename the machine first if its name says too much.

## 3. Autostart on macOS

A LaunchAgent starts the studio when you sign in, starts it again after a crash and keeps the Mac awake while the studio runs. Finish `pnpm run setup` first and stop a studio running in a terminal (Ctrl+C).

Create the agent. Run this in the studio folder, in a terminal where `node`, `claude` and `codex` work, because it stores the current `PATH`:

```bash
LABEL=local.aicrew-studio
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.aicrew"
cat > "$PLIST" <<PLIST_END
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string>
    <string>-is</string>
    <string>$(command -v node)</string>
    <string>--disable-warning=ExperimentalWarning</string>
    <string>$PWD/apps/cli/src/main.ts</string>
    <string>start</string>
    <string>--no-open</string>
  </array>
  <key>WorkingDirectory</key><string>$PWD</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$PATH</string>
    <key>LANG</key><string>en_US.UTF-8</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>ExitTimeOut</key><integer>60</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>Umask</key><integer>63</integer>
  <key>SoftResourceLimits</key><dict><key>NumberOfFiles</key><integer>65536</integer></dict>
  <key>StandardOutPath</key><string>$HOME/.aicrew/studio.log</string>
  <key>StandardErrorPath</key><string>$HOME/.aicrew/studio.log</string>
</dict>
</plist>
PLIST_END
plutil -lint "$PLIST"
launchctl bootstrap gui/$(id -u) "$PLIST"
```

If your tools need other variables (for example `ANDROID_HOME`), add them under `EnvironmentVariables`.

### Everyday commands

Run the first two lines once in each new terminal window. They find your agent whatever its label is.

```bash
PLIST=$(ls "$HOME"/Library/LaunchAgents/*aicrew-studio.plist)
LABEL=$(basename "$PLIST" .plist)
```

| Purpose | Command |
|---|---|
| state | `launchctl print gui/$(id -u)/$LABEL` |
| does it answer | `curl -s http://127.0.0.1:4317/api/health` |
| restart (after an update) | `launchctl kickstart -k gui/$(id -u)/$LABEL` |
| stop until the next login | `launchctl bootout gui/$(id -u)/$LABEL` |
| start again after a stop | `launchctl bootstrap gui/$(id -u) "$PLIST"` |
| follow the log | `tail -f ~/.aicrew/studio.log` |
| is the Mac kept awake | `pmset -g assertions` |

To remove autostart, stop the studio and delete the file: `rm "$PLIST"`.

### Good to know

- The log contains the dashboard address **with the admin token**. The settings above make the file readable only by you; do not share it as it is. It is not rotated.
- The agent keeps the full path to `node`, your `PATH` and the studio folder. Create it again after you change the Node version or move the folder.
- It starts at **login**, not at boot. With FileVault on, somebody has to sign in at the Mac after every restart. Turn off automatic installation of macOS updates (System Settings → General → Software Update) if the Mac should run unattended.
- `caffeinate` prevents idle sleep. It does not stop a laptop from sleeping when you close the lid.
- After a restart the studio continues with unfinished work.

## 4. Claude Code sessions from the phone

For projects outside the studio. It needs a Claude subscription and the Claude app on the phone, signed in to the same account. It does not need Tailscale.

| Where | How |
|---|---|
| VS Code, or a session that already runs | type `/remote-control` |
| new session in a terminal | `claude --remote-control` |
| terminal that waits for sessions from the phone | `claude remote-control` in the project folder |
| always | `/config` → **Enable Remote Control for all sessions** |

On the phone open the Claude app → **Code** and choose the session. For notifications, turn on **Push when actions required** in `/config`.

VS Code or the terminal must stay open and the Mac awake. While connected, the conversation is stored on Anthropic's servers. Details: https://code.claude.com/docs/en/remote-control

## 5. The whole Mac screen

1. On the Mac: System Settings → General → Sharing → turn on **Screen Sharing**, open its details (ⓘ) and allow only your user.
2. For a viewer that is not from Apple, also turn on **VNC viewers may control screen with password** and set a password of **at most 8 characters**; longer ones may be refused by the viewer. Do not reuse a password from elsewhere.
3. On the phone install a VNC viewer (for example RealVNC Viewer) and connect to the address printed by `tailscale ip -4`, port 5900.

Never forward port 5900 on your router. Unlike the dashboard, Screen Sharing also listens on the local network, so turn it off on networks you do not trust.

## Problems

| Symptom | Fix |
|---|---|
| phone cannot open the dashboard | `tailscale status`: if it says stopped, click **Connect** on the Mac; check the phone too |
| Tailscale is connected, the page still fails | `tailscale serve status` must show port 4317, and the health check above must answer on the Mac |
| dashboard asks for the token again | the browser data was deleted or the token changed; copy the token again |
| "port could not be contacted" in the VNC viewer | Screen Sharing is off or Tailscale is not connected |
| VNC password refused | set a new one with at most 8 characters |
| studio does not start | `tail -50 ~/.aicrew/studio.log`; often the Node path in the agent no longer exists |
| tasks wait and nothing runs | the Workers and Providers pages show the reason (battery, disk space, subscription limit) |
| visual checks are blocked | `pnpm run setup` installs the missing browser |
