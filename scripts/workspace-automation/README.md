# Workspace Automation

These scripts synchronize one Tabby profile per workspace project, open all
profiles in Tabby, and provide a launcher for the desktop menu

## Setup

Run once in a terminal:

```bash
scripts/workspace-automation/setup.sh
```

It creates `.env` from `.env.example` (user `admin`) if missing, syncs the
Tabby profiles over SSH, and pins "Open Workspace" to the dock. Rerunning it
keeps the existing `.env`.

The tabs come from `WORKSPACE_TABS` in `.env`, in order, as `name=path`
entries. `ssh` opens an SSH session; other paths are relative to
`WORKSPACE_BASE_DIR` and open a local shell there. Rerun setup after editing it.

No passwords are stored. SSH asks for the password during setup and in each
tab.

## Use

Click "Open Workspace" in the dock, or run `./open-workspaces.sh`.

Linux uses Tabby's XDG configuration directory and `xdg-open` for the
`tabby://` links. macOS keeps the native Tabby URL handling and installs an
`.app` launcher in the Dock. Both platforms require Tabby and OpenSSH; Linux
additionally requires `xdg-open`, `xdg-desktop-menu`, and
`gsettings`.

`pin-to-dock.sh` does not read `.env`. On Linux it writes
`open-workspace.desktop` from `templates/` and appends it to the GNOME dock
favorites; rerunning it is safe. Set `WORKSPACE_DOCK_ICON` to use an icon other
than Tabby's, and `WORKSPACE_AUTOMATION_DIR` if the script is not run from its
own path.
