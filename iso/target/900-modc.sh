#!/bin/bash
# Adds My Own Data Center to a new Up Linux system. Up's setup.sh runs this as its last step, inside
# the new system, while the ISO is still running. It never runs on a system that is already installed.
#
# Here: MODC's packages, its source, its owner account (your Up name and password) and a one-time
# service. The service finishes the job on the first start, because MODC's own services can only be
# set up on a running system.
set -euo pipefail

STATE=/up-state
here=/root/up/up-modc
lib=/usr/local/lib/up-modc
var=/var/lib/up-modc
ready=/usr/local/share/up-modc/ready
# "server" when there is no desktop (server/setup.sh).
edition=$(cat /etc/modc/edition 2>/dev/null || echo desktop)

# Up copied its folder to /usr/local/share/up. That copy stays exactly Up's own.
rm -rf /usr/local/share/up/up-modc /usr/local/share/up/migrations/900-modc.sh
[ -d "$STATE" ] && [ -d "$here/source/.git" ] || exit 0

say() {
	printf '=== MODC: %s\n' "$*"
	printf 'My Own Data Center: %s\n' "$*" >"$STATE/status.txt" 2>/dev/null || true
}
warn() { printf '!!! MODC: %s\n' "$*"; }

user=$(head -n 1 "$STATE/username.answer")
id -u "$user" >/dev/null
home=$(getent passwd "$user" | cut -d: -f6)
base="$home/.local/share/omarchy-server"
# A clean environment: Up's setup points UP_ROOT at /root, which this account cannot see.
as_user() { runuser -u "$user" -- env -i LANG=C.UTF-8 HOME="$home" USER="$user" LOGNAME="$user" SHELL=/bin/bash PATH=/usr/local/bin:/usr/bin "$@"; }

# First what needs no network, so the first start can finish anything that fails below.
say "copying"
install -d -m 0755 "$lib" "$var"
install -m 0755 "$here/first-start" "$here/welcome" "$lib/"
install -m 0644 "$here/up-modc-setup.service" /etc/systemd/system/up-modc-setup.service
rm -rf "$var/source"
cp -a "$here/source" "$var/source"
chown -R "$user:$user" "$var/source"
printf '%s\n' "$user" >"$var/user"
printf 'waiting\n' >"$var/state"
systemctl enable up-modc-setup.service
if [ "$edition" != server ]; then
	as_user mkdir -p "$home/.config/up/overrides"
	as_user tee "$home/.config/up/overrides/modc.conf" >/dev/null <<EOF
# My Own Data Center: opens its window once, when it is ready after the first start.
exec --no-startup-id $lib/welcome
EOF
	# Its status in the top bar, also while it is being set up.
	as_user tee "$home/.config/up/overrides/modc-bar.conf" >/dev/null <<EOF
# My Own Data Center in the top bar: its status and address. Remove it with: modc widget off
exec --no-startup-id $base/app/bin/modc-bar
EOF
fi

# Some computers forget the boot entry the installer adds. This file is where they look then.
efi=x64
[ "$(uname -m)" != aarch64 ] || efi=aa64
if [ -f "/boot/EFI/GRUB/grub$efi.efi" ] && [ ! -e "/boot/EFI/BOOT/BOOT${efi^^}.EFI" ]; then
	mkdir -p /boot/EFI/BOOT
	cp "/boot/EFI/GRUB/grub$efi.efi" "/boot/EFI/BOOT/BOOT${efi^^}.EFI"
fi

# In a virtual machine, MODC or another host can then see its address and shut it down properly.
# Arch starts the agent by itself when the host offers the channel for it.
case "$(systemd-detect-virt --vm 2>/dev/null)" in
	kvm | qemu) pacman -S --needed --noconfirm qemu-guest-agent || warn "the guest agent was not installed" ;;
esac

ok=1
say "installing its packages"
packages=$(as_user bash "$var/source/install.sh" --packages) || ok=0
if [ -n "$packages" ]; then
	# shellcheck disable=SC2086
	pacman -S --needed --noconfirm $packages || { sleep 5; pacman -Syu --needed --noconfirm $packages; } || ok=0
fi

# In a virtual machine, the QEMU guest agent lets the computer it runs on see its address and put
# My Own Data Center's connector in it, which gives it a terminal there. Real hardware needs none.
# It starts by itself when the machine has the agent's channel, so there is nothing to enable.
if systemd-detect-virt --vm --quiet 2>/dev/null; then
	say "adding the guest agent for virtual machines"
	pacman -S --needed --noconfirm qemu-guest-agent || warn "the guest agent was not added; to add it later: sudo pacman -S qemu-guest-agent"
fi

if [ "$ok" = 1 ]; then
	say "getting its parts"
	as_user mkdir -p "$base"
	as_user git clone --quiet --depth 1 "file://$var/source" "$base/app"
	# They are on the ISO. This only looks whether they still fit, and gets them when they don't.
	if [ -d "$ready/node_modules" ] && [ ! -e "$base/app/node_modules" ]; then
		mv "$ready/node_modules" "$base/app/node_modules"
		chown -R "$user:$user" "$base/app/node_modules"
	fi
	(cd "$base/app" && as_user node scripts/deps.mjs) || { warn "its parts were not downloaded; the first start will try again"; ok=0; }

	missing=$(as_user bash "$var/source/install.sh" --packages) || missing=unknown
	[ -z "$missing" ] || { warn "still missing: ${missing//$'\n'/ }"; ok=0; }

	say "creating your account"
	# Up deletes its password file. The live system hands the password over once, through a pipe.
	if [ -p "$STATE/modc-owner" ]; then
		timeout 20 head -n 1 "$STATE/modc-owner" | as_user node "$base/app/omarchyd/cli.mjs" create-owner --password-stdin --data "$base/omarchyd" ||
			{ warn "the account was not created; you will be asked for it after the first start"; ok=0; }
	else
		warn "the password did not arrive; you will be asked for one after the first start"
		ok=0
	fi
fi
rm -rf "$here" /root/up/migrations/900-modc.sh
if [ "$ok" = 1 ]; then say "ready for the first start"; else warn "some steps are left for the first start"; fi
