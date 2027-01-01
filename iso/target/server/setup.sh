#!/bin/bash
# Up Server: the same start as Up's own setup.sh, without a desktop. up-modc-install puts this in
# setup.sh's place when "Server" is chosen, so Up's bootstrap.sh runs it inside the new system after it
# has made the partitions, the encryption and the base system. It uses Up's own functions for those.
set -euo pipefail
: "${UP_ROOT:?}"
export UP_ROOT
for f in logging error-handling colors package-groups state-utils; do
	# shellcheck disable=SC1090
	source "$UP_ROOT/configs/scripts/$f.sh"
done
initialize_error_handling
STATE_DIR=/up-state
here=$UP_ROOT/up-modc
total=$(state_get progress_total.txt)
total=${total:-27}
arch=$(uname -m)
log_info "=== Up Server setup ==="

update_phase 6 "Base Config (Hostname/Time/Locale)"
update_progress 11 "$total" "Naming this server..."
read_input hostname up-server >/etc/hostname
zone=$(read_input timezone UTC)
[ -f "/usr/share/zoneinfo/$zone" ] || zone=UTC
ln -sf "/usr/share/zoneinfo/$zone" /etc/localtime
run_and_log hwclock --systohc || true
locale=$(read_input locale en_US.UTF-8)
echo "$locale UTF-8" >>/etc/locale.gen
run_and_log locale-gen || true
echo "LANG=$locale" >/etc/locale.conf
echo "KEYMAP=$(read_input keymap us)" >/etc/vconsole.conf

update_phase 7 "User Account & Passwords"
update_progress 14 "$total" "Creating your account..."
full=$(read_input fullname User)
user=$(read_input username user)
groupadd -f up
useradd -m -G wheel,up,storage -c "$full" "$user"
for account in "$user" root; do
	password=$(read_input "password_$account" "" true)
	printf '%s:%s\n' "$account" "$password" | chpasswd || { log_error "The password of $account was not accepted"; exit 1; }
	unset password
done
rm -f "$STATE_DIR"/password_*.answer "$STATE_DIR"/password_*.input
echo '%wheel ALL=(ALL) ALL' >/etc/sudoers.d/wheel
chmod 440 /etc/sudoers.d/wheel
grep -q '@includedir /etc/sudoers.d' /etc/sudoers || echo '@includedir /etc/sudoers.d' >>/etc/sudoers

update_phase 8 "Server Packages"
update_progress 17 "$total" "Installing the server's packages..."
# The boot loader, both makers' processor fixes, the firewall, and what one wants in a terminal.
packages="grub efibootmgr cryptsetup ufw avahi nss-mdns openssh wireless-regdb
	bash-completion man-db less nano vim htop tmux curl wget unzip
	usbutils pciutils ethtool lm_sensors nvme-cli pacman-contrib"
[ "$arch" != x86_64 ] || packages="$packages intel-ucode amd-ucode"
if [ "$arch" = aarch64 ]; then
	run_and_log pacman-key --init || true
	run_and_log pacman-key --populate || true
fi
n=0
# shellcheck disable=SC2086
until run_and_log pacman -Syu --needed --noconfirm $packages; do
	n=$((n + 1))
	[ "$n" -lt 3 ] || { log_error "The server's packages could not be installed"; exit 1; }
	log_warning "Downloading again ($n of 2)"
	sleep 5
done

update_progress 20 "$total" "Setting up the server..."
install -d /etc/modc
echo server >/etc/modc/edition
install -m 755 "$here/server/up-update" /usr/local/bin/up-update
install -m 755 "$here/server/console" /usr/local/lib/up-server-console
install -m 644 "$here/server/up-server-console.service" /etc/systemd/system/up-server-console.service
# The screen shows the address. Without --noclear it starts clean each time.
install -d /etc/systemd/system/getty@tty1.service.d
printf '[Service]\nExecStart=\nExecStart=-/sbin/agetty - $TERM\nTTYVTDisallocate=yes\n' >/etc/systemd/system/getty@tty1.service.d/up-server.conf
# A laptop makes a fine server, also closed. And a server doesn't go to sleep by itself.
install -d /etc/systemd/logind.conf.d
printf '[Login]\nHandleLidSwitch=ignore\nHandleLidSwitchExternalPower=ignore\nHandleLidSwitchDocked=ignore\nIdleAction=ignore\n' >/etc/systemd/logind.conf.d/up-server.conf
sed -i -e 's/^NAME=.*/NAME="Up"/' -e 's/^PRETTY_NAME=.*/PRETTY_NAME="Up Server"/' -e 's/^ID=.*/ID=up/' /etc/os-release
grep -q '^ID_LIKE=' /etc/os-release || echo 'ID_LIKE=arch' >>/etc/os-release
sed -i 's/^hosts:.*/hosts: mymachines mdns_minimal [NOTFOUND=return] resolve [!UNAVAIL=return] files myhostname dns/' /etc/nsswitch.conf
install -d /etc/NetworkManager/conf.d
printf '[main]\ndns=systemd-resolved\n' >/etc/NetworkManager/conf.d/dns.conf
systemctl set-default multi-user.target
for unit in NetworkManager systemd-resolved systemd-timesyncd avahi-daemon ufw up-server-console; do systemctl enable "$unit.service"; done

ufw --force default deny incoming >/dev/null || true
ufw --force default allow outgoing >/dev/null || true
if [[ "$(read_input ssh_setup no)" =~ ^[Yy] ]]; then
	# With the password, and only from the home network and Tailscale. Never as root.
	nets="10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fe80::/10 fc00::/7"
	install -d /etc/ssh/sshd_config.d
	printf 'PermitRootLogin no\nPubkeyAuthentication yes\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nMatch Address %s\n\tPasswordAuthentication yes\n' "${nets// /,}" >/etc/ssh/sshd_config.d/40-up-ssh.conf
	for net in $nets; do ufw allow from "$net" to any port 22 proto tcp comment SSH >/dev/null || true; done
	systemctl enable sshd.service
fi
ufw --force enable >/dev/null || true

[ ! -f /root/up/.swap-config ] || source /root/up/.swap-config
export SWAP_TYPE=${SWAP_TYPE:-none}
sed -i 's/^GRUB_DISTRIBUTOR=.*/GRUB_DISTRIBUTOR="Up Server"/' /etc/default/grub
bash "$UP_ROOT/configs/scripts/tune-system.sh" || log_warning "System tuning skipped"

update_phase 9 "GRUB & Services"
update_progress 22 "$total" "Installing the boot loader..."
BOOT_MODE=uefi
# shellcheck disable=SC1091
source /root/up/.boot-config
if [ "$BOOT_MODE" = uefi ]; then
	target=x86_64-efi
	if [ "$arch" = aarch64 ]; then
		target=arm64-efi
		# Arch Linux ARM names its kernel /boot/Image, which grub-mkconfig does not look for.
		install -Dm755 "$UP_ROOT/configs/pacman/up-arm-kernel" /usr/local/lib/up/arm-kernel
		install -Dm644 "$UP_ROOT/configs/pacman/up-arm-kernel.hook" /etc/pacman.d/hooks/95-up-arm-kernel.hook
		/usr/local/lib/up/arm-kernel
	fi
	run_and_log grub-install --target="$target" --efi-directory=/boot --bootloader-id=GRUB
else
	[ "$arch" = x86_64 ] || { log_error "BIOS boot is only for x86_64. Start the installer in UEFI mode."; exit 1; }
	run_and_log grub-install --target=i386-pc --boot-directory=/boot "$DISK"
fi
if [ -f /root/up/.disk-encrypt ]; then
	# shellcheck disable=SC1091
	source "$UP_ROOT/configs/scripts/disk-encrypt.sh"
	up_enable_encrypted_boot "$(cat /root/up/.disk-encrypt)"
fi
run_and_log grub-mkconfig -o /boot/grub/grub.cfg
[ -s /boot/grub/grub.cfg ] || { log_error "GRUB has no menu"; exit 1; }

update_phase 10 "My Own Data Center"
update_progress 24 "$total" "Adding My Own Data Center..."
bash "$UP_ROOT/migrations/900-modc.sh" || log_warning "My Own Data Center is not complete yet; the first start goes on with it"

save_failed_services
save_installation_state
{
	echo "=== Up Server Installation Report ==="
	echo "Date: $(date -Iseconds)"
	echo "Hostname: $(cat /etc/hostname)"
	echo "User: $user"
	cat /root/up/.boot-config
} >/var/log/up/install-report.txt
update_phase 11 "Welcome to Up Server"
update_progress "$total" "$total" "Installation complete!"
