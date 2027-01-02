#!/usr/bin/env bash

set -euo pipefail

# Run as `curl … | bash`, bash reads this script from the pipe a piece at a time while it runs, and
# anything that reads input (pacman, `omarchy update`, sudo's helpers) can swallow the rest of the
# script. Bash then carries on from wherever the pipe had got to: steps are skipped and it fails
# somewhere odd (e.g. "touch: cannot touch …/.widget-offered"). So everything is inside main(),
# which bash reads in full before running any of it, and the steps read the terminal, not the pipe.

main() {
if (: </dev/tty) 2>/dev/null; then exec </dev/tty; else exec </dev/null; fi

usage() {
	cat <<'EOF'
My Own Data Center installer

  install.sh [--zfs] [--private|--public] [--packages] [-h|--help]

Options:
  --zfs       Build and install OpenZFS from the AUR (zfs-utils, zfs-dkms)
  --private   Firewall: only your home network and Tailscale can reach this server
              (the default on a new server; on an older one this closes its open rules)
  --public    Firewall: any address that can reach this server may connect
  --packages  Only print the packages this computer still needs, and change nothing
  -h, --help  Show this help

Environment:
  OMARCHY_SERVER_PORT       Web app port (default 7780)
  OMARCHY_SERVER_REPO       Git repository URL or local clone path
  OMARCHY_SERVER_BRANCH     Branch to install (default main)
  OMARCHY_SERVER_SOURCE     Local My Own Data Center git clone (absolute path)
  OMARCHY_SERVER_APP_STORE  Local app-store git clone (absolute path)
  OMARCHY_SERVER_FROM_APP   Set to 1 when started from the in-app updater
EOF
}

ZFS=0
REACH=
LIST_PACKAGES=0
for arg in "$@"; do
	case "$arg" in
		--zfs) ZFS=1 ;;
		--private) REACH=private ;;
		--public) REACH=public ;;
		--packages) LIST_PACKAGES=1 ;;
		-h | --help) usage; exit 0 ;;
		*) printf 'Unknown option: %s\n\n' "$arg" >&2; usage >&2; exit 2 ;;
	esac
done

INSTALLER_REVISION=13

FROM_APP="${OMARCHY_SERVER_FROM_APP:-0}"

REPO="${OMARCHY_SERVER_REPO:-https://github.com/MyOwnDataCenter/UP-MODC-OS.git}"
BRANCH="${OMARCHY_SERVER_BRANCH:-main}"
PORT="${OMARCHY_SERVER_PORT:-7780}"
BASE="${XDG_DATA_HOME:-$HOME/.local/share}/omarchy-server"
APP="$BASE/app"
UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

trim_env() { printf '%s' "$1" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'; }
require_local_git() {
	local name="$1" path="$2" hint
	case "$name" in
		OMARCHY_SERVER_APP_STORE) hint='use the GitHub app store' ;;
		*) hint='update from GitHub' ;;
	esac
	case "$path" in
		/*) ;;
		*) die "$name is set to \"$path\" but must be an absolute path. Unset it to $hint, or point it at a local clone." ;;
	esac

	if [ ! -e "$path/.git" ] && [ ! -f "$path/HEAD" ]; then
		die "$name is set to \"$path\" but that path is not a git repository. Unset it to $hint, or point it at a local clone."
	fi
}

require_repo() {
	case "$1" in
		/*) require_local_git OMARCHY_SERVER_REPO "$1" ;;
		*://*|*@*:*) ;;
		*) require_local_git OMARCHY_SERVER_REPO "$1" ;;
	esac
}
SOURCE="$(trim_env "${OMARCHY_SERVER_SOURCE-}")"
APP_STORE="$(trim_env "${OMARCHY_SERVER_APP_STORE-}")"
[ -z "$SOURCE" ] || require_local_git OMARCHY_SERVER_SOURCE "$SOURCE"
[ -z "$APP_STORE" ] || require_local_git OMARCHY_SERVER_APP_STORE "$APP_STORE"
if [ -z "${OMARCHY_SERVER_REPO-}" ] && [ -n "$SOURCE" ]; then
	REPO="$SOURCE"
fi
require_repo "$REPO"

check_port() {
	case "$PORT" in
		'' | *[!0-9]*) die "OMARCHY_SERVER_PORT is \"$PORT\" but must be a number from 1 to 65535." ;;
	esac
	if [ "${#PORT}" -gt 5 ] || [ "$((10#$PORT))" -lt 1 ] || [ "$((10#$PORT))" -gt 65535 ]; then
		die "OMARCHY_SERVER_PORT is \"$PORT\" but must be a number from 1 to 65535."
	fi
	PORT=$((10#$PORT))
}
check_port

[ "$(id -u)" -ne 0 ] || die "Run this as your normal user, not with sudo. It asks for sudo only to install packages."
if ! command -v pacman >/dev/null; then
	found=$( (. /etc/os-release 2>/dev/null && echo "${PRETTY_NAME:-$ID}") || uname -s)
	die "This installer is for Up Linux (and Omarchy), but this machine runs $found. Run it on your Up Linux machine."
fi
command -v systemctl >/dev/null || die "systemd is required."

# A terminal opened through MODC's connector can never use sudo: the connector's service has
# NoNewPrivileges, and everything started from it keeps that. A user unit of its own does not, so the
# installer moves there, on this same terminal. sudo still asks for the password.
no_new_privileges() { [ "$(sed -n 's/^NoNewPrivs:[[:space:]]*//p' "${MODC_PROC_STATUS:-/proc/self/status}" 2>/dev/null)" = 1 ]; }
move_out_of_connector() {
	local script how=--pipe name code=0 pass=()
	[ "${MODC_MOVED:-0}" != 1 ] && command -v systemd-run >/dev/null ||
		die "sudo is blocked in this terminal. Open a terminal on the computer itself, or use ssh, and run this again."
	say "This terminal can't use sudo, so the installer continues in one that can"
	script=$(mktemp)
	if [ -f "${BASH_SOURCE[0]:-}" ]; then
		cat "${BASH_SOURCE[0]}" >"$script"
	else
		curl -fsSL "https://raw.githubusercontent.com/MyOwnDataCenter/UP-MODC-OS/$BRANCH/install.sh" >"$script" || die "Couldn't download the installer again."
	fi
	if [ -t 0 ] && [ -t 1 ]; then how=--pty; fi
	for name in $(compgen -e); do
		case "$name" in OMARCHY_SERVER_* | UP_ROOT | PATH | LANG | XDG_DATA_HOME | XDG_CONFIG_HOME) pass+=("--setenv=$name=${!name}") ;; esac
	done
	systemd-run --user --quiet --wait --collect "$how" --same-dir --setenv=MODC_MOVED=1 "${pass[@]}" bash "$script" "$@" || code=$?
	rm -f "$script"
	exit "$code"
}
if [ "$LIST_PACKAGES" != 1 ] && [ "$FROM_APP" != 1 ] && no_new_privileges; then move_out_of_connector "$@"; fi

# Up Linux: Arch with X11, i3 and LightDM. Its screen is shared with x11vnc; Omarchy's with wayvnc.
UP_UPDATE="${UP_ROOT:-/usr/local/share/up}/bin/up-update"
on_up() { [ -f "$UP_UPDATE" ] && ! command -v omarchy >/dev/null 2>&1; }
# Up Server: no desktop at all, so nothing of one is installed or started.
on_server() { [ "$(cat "${MODC_EDITION_FILE:-/etc/modc/edition}" 2>/dev/null)" = server ] && ! on_up; }
if on_server; then screen_pkg=""; app_pkgs=""; elif on_up; then screen_pkg=x11vnc; app_pkgs="python-gobject webkit2gtk-4.1 flatpak xdg-desktop-portal-gtk mesa-utils"; else screen_pkg=wayvnc; app_pkgs=""; fi

# Up's own updater, so its snapshot and migrations run. With -y it restarts the computer by itself
# after a kernel update, which would cut this installer off, so the restart is asked for at the end
# of the package step instead.
up_system_update() { sudo env UP_FINISH_REBOOT_CMD=/usr/bin/true bash "$UP_UPDATE" -y; }
kernel_modules() { [ -d "/usr/lib/modules/$(uname -r)" ]; }

arch=$(uname -m)
case "$arch" in
x86_64) vm_pkgs="qemu-base edk2-ovmf" ;;
aarch64)
	vm_fw=edk2-aarch64
	pacman -Si "$vm_fw" >/dev/null 2>&1 || pacman -Qi "$vm_fw" >/dev/null 2>&1 || vm_fw=qemu-system-arm-firmware

	vm_pkgs="qemu-base qemu-system-aarch64 $vm_fw qemu-hw-display-virtio-gpu qemu-hw-display-virtio-gpu-pci"
	;;
*) die "My Own Data Center needs a 64-bit Intel, AMD or ARM computer; this one is $arch." ;;
esac

need=()
for pkg in nodejs npm git openssl bubblewrap $screen_pkg $app_pkgs $vm_pkgs libvirt passt libisoburn podman docker-compose btrfs-progs smartmontools ndctl hdparm samba rsync openssh tmux; do pacman -Qi "$pkg" >/dev/null 2>&1 || need+=("$pkg"); done
node_bin_ok() { [ -n "$1" ] && [ -x "$1" ] && "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 26 ? 0 : 1)'; }
node_ok() { command -v node >/dev/null 2>&1 && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 26 ? 0 : 1)'; }
system_node_ok() { node_bin_ok /usr/bin/node; }
lts_node_installed() { pacman -Q nodejs-lts-jod 2>/dev/null | grep -q '^nodejs-lts-jod ' || pacman -Q nodejs-lts-krypton 2>/dev/null | grep -q '^nodejs-lts-krypton '; }
need_pkg() {
	local pkg=$1 p
	for p in "${need[@]}"; do [ "$p" = "$pkg" ] && return; done
	need+=("$pkg")
}
replace_lts_node() {
	lts_node_installed || return 0
	sudo pacman -S --noconfirm nodejs npm
}
if ! node_ok || ! system_node_ok || lts_node_installed; then
	need_pkg nodejs
	need_pkg npm
fi
if [ "$LIST_PACKAGES" = 1 ]; then
	[ ${#need[@]} -eq 0 ] || printf '%s\n' "${need[@]}"
	exit 0
fi

samba_in_step() { [ "$(pacman -Q samba smbclient libwbclient 2>/dev/null | awk '{print $2}' | sort -u | wc -l)" -le 1 ]; }
if [ ${#need[@]} -gt 0 ] || ! samba_in_step; then
	if [ ${#need[@]} -gt 0 ]; then
		say "Installing ${need[*]}. Updating the system first, so everything stays in step (sudo needed)"
	else
		say "Samba's parts are different versions (a partial update); updating the system to bring them in step (sudo needed)"
	fi
	if command -v omarchy >/dev/null 2>&1; then

		if [ -z "${OMARCHY_PATH:-}" ] && [ -d /usr/share/omarchy ]; then export OMARCHY_PATH=/usr/share/omarchy; fi

		[ -t 0 ] || die "The system update needs a terminal to confirm in. Run this from a terminal (ssh -t), or install ${need[*]:-the missing packages} first."
		omarchy update || die "The system update didn't finish. Run 'omarchy update' (or Omarchy menu → Update), then run this installer again."
		replace_lts_node
		[ ${#need[@]} -eq 0 ] || sudo pacman -S --needed --noconfirm "${need[@]}"
	elif on_up; then
		say "Up Linux takes a snapshot first, so this can take a while"
		had_modules=0
		if kernel_modules; then had_modules=1; fi
		update_log=$(mktemp)
		if up_system_update 2>&1 | tee "$update_log"; then
			replace_lts_node
			[ ${#need[@]} -eq 0 ] || sudo pacman -S --needed --noconfirm "${need[@]}"
		elif grep -q '^Snapshot failed' "$update_log"; then
			rm -f "$update_log"
			die "Up couldn't make its snapshot, so nothing was installed. The reason is above; a full drive is the usual one. Fix that, then run this installer again."
		elif ! sudo -v; then
			rm -f "$update_log"
			die "sudo didn't accept the password, so nothing was installed. Run this installer again."
		else
			say "Up's updater stopped before its end (see above). Your system is still usable; going on with MODC's own packages"
			replace_lts_node
			sudo pacman -Syu --needed --noconfirm "${need[@]}" || die "The packages couldn't be installed (see above). Run 'up-update', then run this installer again."
		fi
		rm -f "$update_log"
		# Up's updater works on your settings as root, and can leave the cache folder root's. Every program
		# that keeps something there then fails, starting with the terminal's prompt.
		if [ -d "$HOME/.cache" ] && [ ! -O "$HOME/.cache" ]; then sudo chown -R "$(id -u):$(id -g)" "$HOME/.cache" || true; fi
		if [ "$had_modules" = 1 ] && ! kernel_modules; then
			say "Linux itself was updated. Restart this computer, then run this installer again to finish."
			exit 0
		fi
	else
		replace_lts_node
		sudo pacman -Syu --needed --noconfirm "${need[@]}"
	fi
	samba_in_step || die "Samba's parts are still different versions. Check with: pacman -Q samba smbclient libwbclient"
fi
if ! node_ok || ! system_node_ok || lts_node_installed; then
	say "Upgrading Node.js to 26 or newer (sudo needed)"
	replace_lts_node
	sudo pacman -S --noconfirm nodejs npm
fi
if ! node_ok && system_node_ok; then
	PATH="$(dirname /usr/bin/node):$PATH"
	hash -r
fi
node_ok && system_node_ok || die "Node.js 26 or newer is required."

mkdir -p "$BASE"
local_repo() { [ -e "$1/.git" ]; }
if [ -d "$APP/.git" ]; then
	say "Updating My Own Data Center"

	if [ "$(git -C "$APP" remote get-url origin 2>/dev/null)" != "$REPO" ]; then
		say "Switching to $REPO"
		git -C "$APP" remote set-url origin "$REPO"
	fi
	if local_repo "$REPO"; then
		git -C "$APP" fetch --depth 1 "$REPO" HEAD
		git -C "$APP" reset --hard FETCH_HEAD
	else

		git -C "$APP" fetch --depth 1 origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
		git -C "$APP" reset --hard "origin/$BRANCH"
	fi
else
	say "Downloading My Own Data Center"
	if local_repo "$REPO"; then
		git clone --depth 1 "$REPO" "$APP"
		git -C "$APP" fetch --depth 1 "$REPO" HEAD
		git -C "$APP" reset --hard FETCH_HEAD
	else
		git clone --depth 1 --branch "$BRANCH" "$REPO" "$APP"
	fi
fi

say "Building (a minute or two the first time)"
cd "$APP"
LOG="$BASE/install.log"

BUILD_SWAP=""
remove_build_swap() {
	if [ -n "$BUILD_SWAP" ]; then
		sudo swapoff "$BUILD_SWAP" 2>/dev/null || true
		sudo rm -f "$BUILD_SWAP" || true
		BUILD_SWAP=""
	fi
}
trap remove_build_swap EXIT
avail_mb=$(awk '/MemAvailable/ {print int($2 / 1024)}' /proc/meminfo)
if [ "${avail_mb:-0}" -lt 1536 ]; then
	say "Only ${avail_mb} MB of memory free: adding temporary swap for the build (sudo needed)"
	swap=/var/tmp/omarchy-server-build.swap
	sudo rm -f "$swap"
	if [ "$(stat -f -c %T /var/tmp)" = btrfs ]; then
		made=$(sudo btrfs filesystem mkswapfile --size 2g "$swap" >/dev/null 2>&1 && echo yes || echo no)
	else
		made=$(sudo fallocate -l 2G "$swap" && sudo chmod 600 "$swap" && sudo mkswap "$swap" >/dev/null 2>&1 && echo yes || echo no)
	fi
	if [ "$made" = yes ] && sudo swapon "$swap"; then
		BUILD_SWAP="$swap"
	else
		sudo rm -f "$swap" || true
		say "Couldn't add swap; trying the build anyway"
	fi
fi

if ! { node scripts/deps.mjs && NODE_OPTIONS=--max-old-space-size=1024 npm run build; } >"$LOG" 2>&1; then
	tail -n 30 "$LOG" >&2
	if grep -q "ran out of memory\|Killed\|heap out of memory" "$LOG"; then
		die "The build ran out of memory. Stop a few apps (or give this computer more memory), then run the installer again. Full log: $LOG"
	fi
	die "The build failed. Full log: $LOG"
fi
remove_build_swap

remove_stale_archzfs() {
	local conf="$1"
	[ -f "$conf" ] || return 0
	awk 'BEGIN { found=0; simple=1; ins=0; arch=0 } /^\[archzfs\]$/ { found=1; ins=1; next } ins && /^\[/ { ins=0; next } ins { if ($0 ~ /^[[:space:]]*$/) next; if ($0 ~ /^Server = /) { if ($0 ~ /archzfs/) arch=1; next } simple=0 } END { exit (found && simple && arch) ? 0 : 1 }' "$conf" || return 0
	say "Removing the outdated archzfs.com repository from pacman.conf"
	if [ "$conf" = /etc/pacman.conf ]; then
		sudo cp -a -- "$conf" "$conf.bak"
		sudo sed -i -- '/^\[archzfs\]$/,/^\[/{/^\[archzfs\]$/d;/^\[/!d}' "$conf"
	else
		cp -a -- "$conf" "$conf.bak"
		sed -i -- '/^\[archzfs\]$/,/^\[/{/^\[archzfs\]$/d;/^\[/!d}' "$conf"
	fi
}

if [ "$ZFS" = 1 ]; then
	command -v yay >/dev/null 2>&1 || die "ZFS is built from the AUR and needs yay (Omarchy includes it; on Up Linux, installing any AUR package with up-pkg-aur-install adds it). Install yay, then run this again with --zfs."

	remove_stale_archzfs /etc/pacman.conf

	if command -v omarchy >/dev/null 2>&1; then
		say "Updating the system with 'omarchy update' first (Omarchy's own way)"
		omarchy update || die "'omarchy update' didn't finish. Run it yourself, then run this installer again with --zfs."
	elif on_up; then
		up_system_update || die "'up-update' didn't finish. Run it yourself, then run this installer again with --zfs."
	else
		sudo pacman -Syu --noconfirm || die "Updating the system failed (see above)"
	fi

	kernel=$(pacman -Qqo "/usr/lib/modules/$(uname -r)/vmlinuz" 2>/dev/null || true)
	[ -n "$kernel" ] || die "Your kernel was updated. Restart the computer, then run this installer again with --zfs."
	kver=$(pacman -Q "$kernel" | awk '{print $2}')
	sudo pacman -S --needed --noconfirm "${kernel}-headers" || die "Couldn't install ${kernel}-headers"
	hver=$(pacman -Q "${kernel}-headers" | awk '{print $2}')
	if [ "$kver" != "$hver" ]; then
		repo_kver=$(pacman -Si "$kernel" 2>/dev/null | awk -F': ' '/^Version/{print $2; exit}')
		if [ "$repo_kver" = "$hver" ]; then
			say "Your kernel ($kver) is older than its headers ($hver): installing kernel $hver to match"
			sudo pacman -S --noconfirm "$kernel" || die "Couldn't update $kernel"
			say "Kernel updated. Restart the computer, then run this installer again with --zfs."
			exit 0
		fi
		die "Kernel $kernel is $kver but its headers are $hver, and no matching pair is available yet. Try again after the next system update."
	fi

	say "Building ZFS from the AUR (zfs-utils, zfs-dkms). This takes several minutes."
	yay -S --needed --noconfirm --answerclean None --answerdiff None --pgpfetch zfs-utils zfs-dkms || die "Building ZFS failed (see above)"
	if ! sudo modprobe zfs 2>/dev/null; then
		dkms status zfs 2>/dev/null || true
		die "ZFS was built, but its module didn't load for kernel $(uname -r). Your kernel may be newer than OpenZFS supports yet; the lines above show what DKMS built."
	fi
	sudo systemctl enable zfs-import-cache.service zfs-mount.service zfs-import.target zfs.target >/dev/null 2>&1 || true
	say "ZFS $(zfs version 2>/dev/null | head -1) is ready"
fi

if ! grep -q "^$USER:" /etc/subuid 2>/dev/null || ! grep -q "^$USER:" /etc/subgid 2>/dev/null; then
	say "Giving your user a container ID range (sudo needed)"
	sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 "$USER"
	podman system migrate >/dev/null 2>&1 || true
fi
REG="${XDG_CONFIG_HOME:-$HOME/.config}/containers/registries.conf"
if [ ! -f "$REG" ]; then
	mkdir -p "$(dirname "$REG")"
	printf 'unqualified-search-registries = ["docker.io"]\n' >"$REG"
fi
systemctl --user enable --now podman.socket >/dev/null

systemctl --user enable podman-restart.service >/dev/null 2>&1 || true
# Up doesn't wait for the network at startup, and an app started before there is one can't reach
# the internet until it restarts. Give the network a minute; without one, apps start anyway.
if on_up || on_server; then
	mkdir -p "$UNITS/podman-restart.service.d"
	cat >"$UNITS/podman-restart.service.d/modc-network.conf" <<'EOF'
[Service]
ExecStartPre=/bin/sh -c 'n=0; while [ $n -lt 60 ] && [ -z "$(ip -4 route show default; ip -6 route show default)" ]; do n=$((n + 1)); sleep 1; done'
EOF
	systemctl --user daemon-reload
fi

say "Installing the storage helper (sudo needed)"
sudo install -d -o root -g root -m 0755 /usr/local/libexec/omarchy-server
sudo install -o root -g root -m 0755 "$APP/helper/helper.mjs" /usr/local/libexec/omarchy-server/helper.mjs

for helper_mod in "$APP/helper/"*.mjs; do
	[ -f "$helper_mod" ] || continue
	helper_name=${helper_mod##*/}
	[ "$helper_name" = helper.mjs ] && continue
	sudo install -o root -g root -m 0644 "$helper_mod" "/usr/local/libexec/omarchy-server/$helper_name"
done
rule="$USER ALL=(root) NOPASSWD: /usr/local/libexec/omarchy-server/helper.mjs"
tmp=$(mktemp)
printf '%s\n' "$rule" >"$tmp"
if sudo visudo -cf "$tmp" >/dev/null; then
	# sudo reads these files by name and the last match wins. Up has a "wheel" file that asks for a
	# password, so this rule has to come after it.
	sudo install -o root -g root -m 0440 "$tmp" /etc/sudoers.d/zz-omarchy-server
	sudo rm -f /etc/sudoers.d/omarchy-server
else
	say "Skipped the sudoers rule (it didn't validate); storage management will be unavailable."
fi
rm -f "$tmp"
mkdir -p "$HOME/Pools"

# Omarchy's colours in Up's own theme list. Up's updater resets its folder to exactly what Joe
# publishes, and leaves files alone that git is told to ignore.
up_dir=$(dirname "$(dirname "$UP_UPDATE")")
if on_up && [ -d "$up_dir/configs/themes" ] && [ -d "$APP/themes/up" ]; then
	say "Adding Omarchy's colour themes to Up (sudo needed)"
	for theme in "$APP"/themes/up/*.toml; do
		theme_name=${theme##*/}
		git -c safe.directory='*' -C "$up_dir" ls-files --error-unmatch "configs/themes/$theme_name" >/dev/null 2>&1 && continue
		sudo install -m 0644 "$theme" "$up_dir/configs/themes/$theme_name"
		if [ -d "$up_dir/.git/info" ] && ! grep -qxF "/configs/themes/$theme_name" "$up_dir/.git/info/exclude" 2>/dev/null; then
			printf '/configs/themes/%s\n' "$theme_name" | sudo tee -a "$up_dir/.git/info/exclude" >/dev/null
		fi
	done
fi

mkdir -p "$HOME/.local/bin" "${XDG_DATA_HOME:-$HOME/.local/share}/applications"
chmod +x "$APP/bin/modc" "$APP/bin/omarchy-server"
ln -sf "$APP/bin/modc" "$HOME/.local/bin/modc"
ln -sf "$APP/bin/omarchy-server" "$HOME/.local/bin/omarchy-server"
ln -sf "$APP/bin/machines-add-lxc" "$HOME/.local/bin/machines-add-lxc"
# Up's shell doesn't look in ~/.local/bin.
if { on_up || on_server; } && [ ! -e /usr/local/bin/modc ]; then sudo ln -s "$HOME/.local/bin/modc" /usr/local/bin/modc; fi
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
for size in 192 512; do
	icons="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/${size}x${size}/apps"
	mkdir -p "$icons"
	cp "$APP/web/public/icon-$size.png" "$icons/modc.png" 2>/dev/null || true
done
# Up has the app window's packages. Elsewhere the launcher opens the browser, as before.
if on_up; then open_with=app; else open_with=open; fi
cat >"$APPS/omarchy-server.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=My Own Data Center
Comment=Your server, in its own window
Keywords=modc;homelab;server;
Exec=$HOME/.local/bin/modc $open_with
Icon=modc
Terminal=false
StartupWMClass=modc
Categories=System;
EOF
if on_up; then
	cat >"$APPS/omarchy-server-browser.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=My Own Data Center (browser)
Comment=Open this server in your web browser
Exec=$HOME/.local/bin/modc open
Icon=modc
Terminal=false
Categories=System;
EOF
fi
if on_up; then
	chmod +x "$APP/bin/modc-get" "$APP/bin/modc-mode" "$APP/bin/modc-bar"
	cat >"$APPS/modc-get.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Get Apps
Comment=Find, install and remove Linux apps
Keywords=install;software;package;store;flatpak;appimage;aur;
Exec=$HOME/.local/bin/modc get %f
Icon=system-software-install
Terminal=false
StartupWMClass=modc-get
Categories=System;PackageManager;
MimeType=application/vnd.appimage;application/x-iso9660-appimage;application/x-alpm-package;application/vnd.flatpak.ref;application/vnd.flatpak;application/vnd.debian.binary-package;application/x-rpm;
EOF
	cat >"$APPS/modc-mode.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Mouse or Keyboard Mode
Comment=Choose how the desktop works
Keywords=mouse;keyboard;tiling;taskbar;
Exec=$HOME/.local/bin/modc mode
Icon=preferences-desktop
Terminal=false
Categories=Settings;
EOF
	# Opening a downloaded Arch package. The other kinds are known already.
	mime="${XDG_DATA_HOME:-$HOME/.local/share}/mime"
	mkdir -p "$mime/packages"
	cat >"$mime/packages/modc-get.xml" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">
	<mime-type type="application/x-alpm-package">
		<comment>Arch Linux package</comment>
		<glob pattern="*.pkg.tar.zst" weight="80"/>
		<glob pattern="*.pkg.tar.xz" weight="80"/>
	</mime-type>
</mime-info>
EOF
	update-mime-database "$mime" >/dev/null 2>&1 || true
	update-desktop-database "$APPS" >/dev/null 2>&1 || true
	for kind in application/vnd.appimage application/x-iso9660-appimage application/x-alpm-package application/vnd.flatpak.ref application/vnd.flatpak application/vnd.debian.binary-package application/x-rpm; do
		[ -n "$(xdg-mime query default "$kind" 2>/dev/null)" ] || xdg-mime default modc-get.desktop "$kind" >/dev/null 2>&1 || true
	done
	# Up looks for software graphics with glxinfo, from mesa-utils, and doesn't bring it. Without it a virtual
	# machine gets effects that leave windows half painted. This lets Up look again, once, at the next sign-in.
	if command -v glxinfo >/dev/null 2>&1 && [ ! -e "$BASE/.compositor-checked" ]; then
		rm -f "$HOME/.config/up/compositor-capability"
		touch "$BASE/.compositor-checked"
	fi
	# Shortcuts for My Own Data Center and Get Apps. A mode that was chosen before stays.
	/usr/bin/python3 "$APP/bin/modc-mode" --init || true
	i3-msg reload >/dev/null 2>&1 || true
fi
cat >"$APPS/omarchy-server-restart.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Restart My Own Data Center
Comment=Restart this server
Keywords=modc;homelab;server;
Exec=$HOME/.local/bin/modc restart
Icon=view-refresh
Terminal=false
Categories=System;
EOF

offer_top_bar_widget() {
	local out
	if out=$("$HOME/.local/bin/modc" widget on 2>&1); then
		[ -z "$out" ] || printf '%s\n' "$out"
		touch "$BASE/.widget-offered"
	fi
}
# On Up again at each update, so the new version is the one that runs. Taken away with "widget off", it stays away.
if ! on_server && { [ ! -e "$BASE/.widget-offered" ] || { on_up && [ -e "${XDG_CONFIG_HOME:-$HOME/.config}/up/overrides/modc-bar.conf" ]; }; }; then
	offer_top_bar_widget
fi

if ! node "$APP/omarchyd/cli.mjs" has-owner --data "$BASE/omarchyd" >/dev/null 2>&1; then
	say "Create your account"
	if (: </dev/tty) 2>/dev/null; then

		owner_name=$(id -un)
		owner_args=()
		account_name_ok() { node -e 'const n=process.argv[1]??""; process.exit(/^[\p{L}\p{N} ._-]{1,40}$/u.test(n)?0:1)' "$1"; }
		if ! account_name_ok "$owner_name"; then
			printf 'The login name "%s" cannot be the account name. Use 1-40 letters, numbers, spaces, dots, dashes or underscores, or pass --name.\n' "$owner_name" >&2
			cleaned=$(node -e 'const n=process.argv[1]??""; process.stdout.write([...n].filter((ch)=>/^[\p{L}\p{N} ._-]$/u.test(ch)).join("").slice(0,40))' "$owner_name")
			if account_name_ok "$cleaned"; then
				printf 'Using "%s" instead.\n' "$cleaned" >&2
				owner_name=$cleaned
			else
				printf 'Account name: ' >/dev/tty
				read -r chosen </dev/tty
				account_name_ok "$chosen" || die "That name is not allowed. Use 1-40 letters, numbers, spaces, dots, dashes or underscores, or pass --name."
				owner_name=$chosen
			fi
			owner_args=(--name "$owner_name")
		fi
		node "$APP/omarchyd/cli.mjs" create-owner "${owner_args[@]}" --data "$BASE/omarchyd" </dev/tty
	else
		die "No terminal to type a password in. Run this installer again from a terminal (ssh -t): the services are created only by a full run."
	fi
fi

mkdir -p "$UNITS"
NODE="$(command -v node)"

SOURCE_ENV=""
if [ -n "$SOURCE" ]; then SOURCE_ENV="${SOURCE_ENV}Environment=\"OMARCHY_SERVER_SOURCE=$SOURCE\"
"; fi
if [ -n "$APP_STORE" ]; then SOURCE_ENV="${SOURCE_ENV}Environment=\"OMARCHY_SERVER_APP_STORE=$APP_STORE\"
"; fi
cat >"$UNITS/omarchyd.service" <<EOF
[Unit]
Description=MODC backend (localhost only)
After=network-online.target
StartLimitIntervalSec=0

[Service]
$SOURCE_ENV
ExecStart=$NODE $APP/omarchyd/cli.mjs serve --port 2021 --web-port $PORT --data $BASE/omarchyd
Restart=on-failure
RestartSec=3
TimeoutStopSec=10
# virsh/qemu/passt stay in this cgroup; kill only node so guests survive a restart.
KillMode=process

[Install]
WantedBy=default.target
EOF
cat >"$UNITS/omarchy-server-web.service" <<EOF
[Unit]
Description=MODC web app
After=omarchyd.service
Wants=omarchyd.service
StartLimitIntervalSec=0

[Service]
ExecStart=$NODE $APP/server/cli.mjs --port $PORT --data $BASE/web --backend http://127.0.0.1:2021
Restart=on-failure
RestartSec=3
TimeoutStopSec=10
NoNewPrivileges=yes

[Install]
WantedBy=default.target
EOF

# On Up the server starts screen sharing itself, when someone opens the desktop.
DESKTOP_UNITS=()
if on_up || on_server; then
	systemctl --user disable omarchy-server-desktop.service >/dev/null 2>&1 || true
	rm -f "$UNITS/omarchy-server-desktop.service"
else
DESKTOP_UNITS=(omarchy-server-desktop.service)
cat >"$UNITS/omarchy-server-desktop.service" <<'EOF'
[Unit]
Description=MODC: share this Omarchy desktop with the web app (private socket)
PartOf=graphical-session.target
After=graphical-session.target

[Service]
ExecStartPre=/usr/bin/mkdir -p -m 0700 %t/omarchy-server
ExecStartPre=/usr/bin/rm -f %t/omarchy-server/desktop-vnc.sock
ExecStart=/usr/bin/wayvnc --max-fps=30 -S %t/omarchy-server/wayvncctl --unix-socket %t/omarchy-server/desktop-vnc.sock
Restart=on-failure
RestartSec=3

[Install]
WantedBy=graphical-session.target
EOF
fi
systemctl --user daemon-reload
systemctl --user enable omarchyd.service omarchy-server-web.service "${DESKTOP_UNITS[@]}" >/dev/null
[ "$FROM_APP" = 1 ] || systemctl --user restart omarchyd.service omarchy-server-web.service

systemctl --user is-active --quiet graphical-session.target && systemctl --user restart omarchy-server-desktop.service >/dev/null 2>&1 || true

backup_firewall_rules() {
	local root="${OMARCHY_FIREWALL_ROOT:-/etc/ufw}"
	local dir="${OMARCHY_FIREWALL_BACKUP_DIR:-/var/lib/omarchy-server/firewall-backups}"
	local stamp="${1:-$(date -u +%Y%m%dT%H%M%SZ)}"
	local dest n=0 copied=0 f
	mkdir -p -m 0700 "$dir"
	while true; do
		if [ "$n" -eq 0 ]; then dest="$dir/$stamp"; else dest="$dir/${stamp}-$n"; fi
		if mkdir -m 0700 "$dest" 2>/dev/null; then break; fi
		n=$((n + 1))
		[ "$n" -lt 100 ] || return 1
	done
	for f in user.rules user6.rules; do
		if [ -f "$root/$f" ]; then
			cp -p "$root/$f" "$dest/$f"
			copied=1
		fi
	done
	if [ "$copied" -eq 0 ]; then
		printf '%s\n' 'No user rules were stored yet.' >"$dest/none"
	fi
	printf '%s\n' "$dest"
}
if command -v ufw >/dev/null 2>&1; then
	say "Saving a copy of the firewall rules already on this machine"
	backup_script=$(declare -f backup_firewall_rules; printf '\n%s\n' backup_firewall_rules)
	backup_file=$(mktemp)
	printf '%s\n' "$backup_script" >"$backup_file"
	if ! backup=$(sudo bash "$backup_file"); then
		rm -f "$backup_file"
		die "Couldn't save a copy of the firewall rules, so this install did not change them."
	fi
	rm -f "$backup_file"
	if [ -n "$backup" ]; then
		say "That copy is in $backup. Installing again leaves it there and writes a new one."
	fi

	PRIVATE_NETS="10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fe80::/10 fc00::/7"
	if [ -z "$REACH" ]; then
		if sudo ufw show added 2>/dev/null | grep -q "^ufw allow $PORT/tcp\( \|\$\)"; then REACH=open-before; else REACH=private; fi
	fi
	say "Allowing this server through the firewall (sudo needed)"

	for rule in "$PORT tcp MODC" "40000:49999 tcp MODC machine forwards" "40000:49999 udp MODC machine forwards" "7800:7899 tcp MODC app windows"; do
		read -r ports proto comment <<<"$rule"
		if [ "$REACH" = private ]; then
			for net in $PRIVATE_NETS; do
				case "$net" in

					*:*) sudo ufw allow from "$net" to any port "$ports" proto "$proto" comment "$comment" >/dev/null 2>&1 || true ;;
					*) sudo ufw allow from "$net" to any port "$ports" proto "$proto" comment "$comment" >/dev/null ;;
				esac
			done
			sudo ufw delete allow "$ports/$proto" >/dev/null 2>&1 || true
		else
			sudo ufw allow "$ports/$proto" comment "$comment" >/dev/null
			[ "$REACH" != public ] || for net in $PRIVATE_NETS; do sudo ufw delete allow from "$net" to any port "$ports" proto "$proto" >/dev/null 2>&1 || true; done
		fi
	done
	case "$REACH" in
		private) say "Only your home network and Tailscale can reach this server. To open it to any address, run the installer again with --public." ;;
		open-before) say "Any address that can reach this server may connect, as before. To limit that to your home network and Tailscale, run the installer again with --private." ;;
	esac
fi

if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != "yes" ]; then
	say "Letting this server start at boot and run while you're logged out"
	loginctl enable-linger "$USER" 2>/dev/null ||
		{ if [ "$FROM_APP" = 1 ]; then sudo -n loginctl enable-linger "$USER" 2>/dev/null; else sudo loginctl enable-linger "$USER"; fi; } ||
		true
	if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != "yes" ]; then
		say "Couldn't turn that on: after a restart this server stays off until you sign in. To fix it, run: sudo loginctl enable-linger $USER"
	fi
fi

MODC_KEYFILE=/crypto_keyfile.bin
MODC_INITCPIO_CONF=/etc/mkinitcpio.conf.d/zz-modc-unattended.conf
MODC_SDDM_CONF=/etc/sddm.conf.d/zz-modc-login.conf
MODC_GREETD_CONF=/etc/greetd/config.toml
MODC_AUTOLOGIN_WAS=""

modc_root_luks() {
	local src
	src=$(findmnt -no SOURCE / 2>/dev/null | sed 's/\[.*//') || return 0
	case "$src" in /dev/*) ;; *) return 0 ;; esac
	lsblk -s -rno PATH,FSTYPE "$src" 2>/dev/null | awk '$2 == "crypto_LUKS" { print $1; exit }' || true
}

modc_unlocks_itself() {
	grep -qE 'tpm2-device|fido2-device' /proc/cmdline /etc/crypttab /etc/crypttab.initramfs 2>/dev/null && return 0
	[ -e /usr/lib/initcpio/install/clevis ] && return 0
	[ -f "$MODC_INITCPIO_CONF" ] && return 0
	return 1
}

modc_rebuild_boot_image() {
	if command -v limine-mkinitcpio >/dev/null 2>&1; then sudo limine-mkinitcpio; else sudo mkinitcpio -P; fi
}

modc_greetd_signs_in() { grep -qE '^[[:space:]]*\[initial_session\]' "$MODC_GREETD_CONF" 2>/dev/null; }

modc_ask_password_at_sign_in() {
	if [ -d /etc/sddm.conf.d ]; then
		printf '[Autologin]\nUser=\nSession=\n' | sudo tee "$MODC_SDDM_CONF" >/dev/null || return 1
	fi
	if modc_greetd_signs_in; then
		MODC_AUTOLOGIN_WAS=$(sed -n '/^[[:space:]]*\[initial_session\]/,$ s/^[[:space:]]*user[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$MODC_GREETD_CONF" | head -n 1)
		sudo omarchy-system-login --no-autologin || return 1

		if modc_greetd_signs_in; then return 1; fi
	fi
	return 0
}

modc_undo_ask_password() {
	if [ -d /etc/sddm.conf.d ]; then sudo rm -f "$MODC_SDDM_CONF" || true; fi
	if [ -n "$MODC_AUTOLOGIN_WAS" ] && ! modc_greetd_signs_in; then sudo omarchy-system-login "$MODC_AUTOLOGIN_WAS" --autologin || true; fi
}

modc_enable_unattended_boot() {
	local luks="$1"
	if sudo test -e "$MODC_KEYFILE"; then
		say "Skipping: $MODC_KEYFILE already exists but isn't set up by My Own Data Center. Leaving it alone."
		return 0
	fi

	if ! modc_ask_password_at_sign_in; then
		modc_undo_ask_password
		say "Couldn't make the screen ask for your password, so unattended boot was not turned on."
		return 0
	fi
	say "Creating a disk key for unattended boot"
	sudo sh -c "umask 077 && dd if=/dev/random of='$MODC_KEYFILE' bs=512 count=4 iflag=fullblock status=none" || {
		modc_undo_ask_password
		say "Couldn't create the key file. Unattended boot was not turned on."
		return 0
	}
	say "Type your disk password (the one you enter at boot) to add the new key"
	if ! sudo cryptsetup luksAddKey "$luks" "$MODC_KEYFILE"; then
		sudo rm -f "$MODC_KEYFILE"
		modc_undo_ask_password
		say "The disk password wasn't accepted. Unattended boot was not turned on; nothing changed."
		return 0
	fi
	echo "FILES+=($MODC_KEYFILE)" | sudo tee "$MODC_INITCPIO_CONF" >/dev/null
	say "Rebuilding the boot image (this can take a minute)"
	if ! modc_rebuild_boot_image; then
		say "Rebuilding the boot image failed. Undoing the change."
		sudo rm -f "$MODC_INITCPIO_CONF"
		sudo cryptsetup luksRemoveKey "$luks" "$MODC_KEYFILE" || true
		sudo rm -f "$MODC_KEYFILE"
		modc_undo_ask_password
		if ! modc_rebuild_boot_image; then
			say "WARNING: the boot image could not be rebuilt. Do not restart this computer. Run 'sudo limine-mkinitcpio' and fix the errors it shows first."
		fi
		return 0
	fi
	say "Unattended boot is on: after a restart or power cut this server starts by itself."
	say "The screen now asks for your Linux password. Your disk password still works if the key is ever missing."
	say "One more step only you can do: in the BIOS, set 'Restore on AC power loss' to 'Power On'."
}

MODC_LUKS="$(modc_root_luks)"
if [ -n "$MODC_LUKS" ] && ! modc_unlocks_itself; then
	if [ "$FROM_APP" = 1 ]; then
		:
	elif ! grep -q 'cryptdevice=' /proc/cmdline; then
		say "Your disk is encrypted with a boot setup this installer doesn't handle yet, so it will keep asking for the disk password at boot."
	else
		printf '\n'
		say "Your disk is encrypted, so after a restart or power cut this server waits until someone types the disk password at the computer."
		printf '    Turn on unattended boot? The disk unlocks by itself and the server starts on its own.\n'
		printf '    The screen will ask for your Linux password instead of logging in automatically.\n'
		printf '    Trade-off: anyone who takes the computer or its drive could read the data.\n'
		MODC_ANSWER=""
		read -r -p "    Turn it on? [y/N] " MODC_ANSWER || MODC_ANSWER=""
		case "$MODC_ANSWER" in
			[yY] | [yY][eE][sS]) modc_enable_unattended_boot "$MODC_LUKS" ;;
			*) say "Left as is. Run the installer again any time to turn this on." ;;
		esac
	fi
fi

if [ "$FROM_APP" != 1 ] && [ -f "$MODC_INITCPIO_CONF" ] && modc_greetd_signs_in; then
	say "This server's disk unlocks by itself, and its desktop was signing in without a password. Making the screen ask for your password (sudo needed)"
	modc_ask_password_at_sign_in || say "Couldn't change that. To do it yourself, run: sudo omarchy-system-login --no-autologin"
fi

mkdir -p "$BASE/omarchyd"
printf '%s\n' "$INSTALLER_REVISION" >"$BASE/omarchyd/installer-revision"

if [ "$FROM_APP" = 1 ]; then

	systemd-run --user --collect --on-active=5s --unit="omarchy-server-installer-restart-$(date +%s)" \
		systemctl --user restart omarchyd.service omarchy-server-web.service >/dev/null
	say "Done. This server restarts in a few seconds; the page reconnects by itself."
	exit 0
fi

sleep 2

lan_urls() {
	local port="$1" ip private_only=yes ips
	ips=$(ip -4 -o addr show scope global 2>/dev/null | awk '$2 ~ /^(docker0|podman.*|cni.*|virbr.*|br-.*)$/ { next } { split($4, a, "/"); if (a[1] != "") print a[1] }' || true)
	say "My Own Data Center is running."
	for ip in $ips; do
		printf '    http://%s:%s\n' "$ip" "$port"
		if [[ "$ip" =~ ^10\.0\.2\.([0-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5])$ ]]; then
			:
		else
			private_only=no
		fi
	done
	if [ "$private_only" = yes ] && [ -n "$ips" ]; then
		printf '\n    Note: this machine only has a private address (a VM behind NAT), so other devices reach it\n'
		printf '    through a port forward on the VM host to port %s. If you already set one up, it still\n' "$port"
		printf '    works after updates and restarts: keep using http://<host-ip>:<forwarded port>.\n\n'
	fi
}
if systemctl --user is-active --quiet omarchy-server-web.service && systemctl --user is-active --quiet omarchyd.service; then
	lan_urls "$PORT"
	printf '    Logs: journalctl --user -u omarchyd -u omarchy-server-web -f\n'
else
	die "A service didn't start. See: journalctl --user -u omarchyd -u omarchy-server-web -n 50"
fi
}

main "$@"; exit
