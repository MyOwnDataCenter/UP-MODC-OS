#!/usr/bin/env python3
"""Installs the ISO on an empty virtual disk, starts that disk, and uses the server from outside.

    vm-test.py up-modc-server.iso WORKDIR             the ISO, all of it
    vm-test.py up-modc-server.iso WORKDIR --existing  only Up from the ISO, then the one-line MODC install,
                                                      typed in a terminal like the one MODC's connector opens
    vm-test.py up-modc-server.iso WORKDIR --server    the guided installer's "Server" choice: no desktop

Needs KVM, qemu-system-x86_64, OVMF, xorriso and ssh. Nothing on this computer is changed.
Leaves WORKDIR/report.md, screenshots (*.png) and logs.
"""
import base64
import http.cookiejar
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ARCH = "aarch64" if "--arm" in sys.argv[3:] else "x86_64"
ISO, WORK = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
USER, PASSWORD, DISK_PASSWORD = "casey", "first-Start-42", "open-the-disk-42"
SSH, WEB = 22022, 17780
# --arm: a virtual machine like the ones on an Apple M-series Mac. Without KVM it is many times slower.
ARM = "--arm" in sys.argv[3:]
SLOW = 1 if os.access("/dev/kvm", os.W_OK) else 6


def nap(seconds):
    """Time for a desktop to draw something. Longer in a virtual machine without KVM."""
    time.sleep(seconds * min(SLOW, 5))
CODE = Path("/usr/share/AAVMF/AAVMF_CODE.no-secboot.fd") if ARM else next(p for p in map(Path, ["/usr/share/OVMF/OVMF_CODE_4M.fd", "/usr/share/edk2/x64/OVMF_CODE.4m.fd"]) if p.exists())
VARS = Path("/usr/share/AAVMF/AAVMF_VARS.fd") if ARM else next(p for p in map(Path, ["/usr/share/OVMF/OVMF_VARS_4M.fd", "/usr/share/edk2/x64/OVMF_VARS.4m.fd"]) if p.exists())
APPS = ["uptime-kuma", "syncthing"]
EXISTING = "--existing" in sys.argv[3:]
SERVER = "--server" in sys.argv[3:]
results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), str(detail)))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}{' - ' + str(detail) if detail else ''}", flush=True)
    return bool(ok)


def step(name):
    print(f"\n===== {name} ({time.strftime('%H:%M:%S')})", flush=True)


class VM:
    def __init__(self, name, extra, uefi=True, offline=False):
        self.name, self.mon = name, WORK / f"{name}.mon"
        self.log = open(WORK / f"{name}.serial.log", "wb")
        self.buf = ""
        if ARM:
            speed = ["-accel", "kvm", "-cpu", "host"] if SLOW == 1 else ["-accel", "tcg,thread=multi,tb-size=1024", "-cpu", "cortex-a76"]
            machine = ["qemu-system-aarch64", "-machine", "virt,gic-version=3", *speed, "-device", "qemu-xhci", "-device", "usb-kbd", "-device", "usb-tablet", "-device", "virtio-gpu-pci", "-device", "virtio-rng-pci"]
        else:
            machine = ["qemu-system-x86_64", "-enable-kvm", "-machine", "q35", "-cpu", "host", "-device", "virtio-vga"]
        args = [*machine, "-m", "8192", "-smp", str(os.cpu_count() or 4),
                "-netdev", f"user,id=n,{'restrict=on,' if offline else ''}hostfwd=tcp:127.0.0.1:{SSH}-:22,hostfwd=tcp:127.0.0.1:{WEB}-:7780", "-device", "virtio-net-pci,netdev=n",
                # The channel MODC and other hosts use to talk to a machine.
                "-chardev", f"socket,id=ga,path={WORK / (name + '.agent')},server=on,wait=off", "-device", "virtio-serial-pci", "-device", "virtserialport,chardev=ga,name=org.qemu.guest_agent.0",
                "-display", "none", "-serial", "stdio", "-monitor", f"unix:{self.mon},server,nowait"]
        if uefi:
            args += ["-drive", f"if=pflash,format=raw,readonly=on,file={CODE}", "-drive", f"if=pflash,format=raw,file={WORK / 'vars.fd'}"]
        self.p = subprocess.Popen(args + extra, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        os.set_blocking(self.p.stdout.fileno(), False)

    def pump(self, seconds=0.5):
        end = time.time() + seconds
        while time.time() < end:
            data = self.p.stdout.read(65536)
            if data:
                self.log.write(data)
                self.log.flush()
                text = data.decode("utf-8", "replace")
                self.buf += text
                sys.stdout.write(text if self.name == "install" else "")
            else:
                time.sleep(0.1)

    def wait(self, needles, timeout):
        end = time.time() + timeout * SLOW
        while time.time() < end:
            self.pump(0.5)
            for n in needles:
                at = self.buf.find(n)
                if at >= 0:
                    self.buf = self.buf[at + len(n):]
                    return n
            if "end Kernel panic" in self.buf:
                raise RuntimeError(f"{self.name}: Linux stopped with a kernel panic")
            if self.p.poll() is not None:
                raise RuntimeError(f"{self.name}: the virtual machine stopped")
        raise TimeoutError(f"{self.name}: no {needles} within {timeout}s; last: {self.buf[-300:]!r}")

    def send(self, line):
        self.p.stdin.write((line + "\n").encode())
        self.p.stdin.flush()

    def monitor(self, line):
        with socket.socket(socket.AF_UNIX) as s:
            s.connect(str(self.mon))
            s.settimeout(3)
            time.sleep(0.2)
            s.sendall((line + "\n").encode())
            time.sleep(1.5)

    def shot(self, name):
        self.monitor(f"screendump {WORK / (name + '.png')} -f png")
        # Also in the log, small, so the pictures can be seen without downloading anything.
        small = WORK / f"{name}.jpg"
        if shutil.which("convert") and subprocess.run(["convert", str(WORK / f"{name}.png"), "-resize", "1000x", "-quality", "55", str(small)]).returncode == 0:
            text = base64.b64encode(small.read_bytes()).decode()
            print(f"::group::Picture {name}")
            for i in range(0, len(text), 3000):
                print(f"PICTURE {name} {text[i:i + 3000]}")
            print("::endgroup::", flush=True)

    def installing(self):
        """Whether the installer's bar, or the marked line of a question, is on the screen: an even block of color."""
        picture = WORK / f"{self.name}.ppm"
        self.monitor(f"screendump {picture}")
        data = picture.read_bytes()
        # Long enough not to be a letter, in either half of a bar that is half full.
        return any(color * 200 in data for color in (b"\x00\xaa\xaa", b"\x55\x55\x55"))

    def off(self):
        try:
            self.monitor("system_powerdown")
            self.p.wait(90)
        except Exception:
            self.p.kill()
            self.p.wait()


def ssh(cmd, timeout=120, ok=False):
    timeout *= min(SLOW, 4)
    try:
        r = subprocess.run(["ssh", "-i", str(WORK / "key"), "-p", str(SSH), "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
                            "-o", "LogLevel=ERROR", "-o", f"ConnectTimeout={5 * SLOW}", "root@127.0.0.1", cmd], capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return False if ok else ""
    return r.returncode == 0 if ok else (r.stdout + r.stderr).strip()


def until(fn, timeout, every=3):
    end = time.time() + timeout * SLOW
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(every)
    return None


class Web:
    """The server as another computer on the network uses it."""

    def __init__(self):
        self.base = f"http://127.0.0.1:{WEB}"
        self.open = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())).open

    def call(self, path, body=None, timeout=300):
        req = urllib.request.Request(self.base + path, headers={"x-omarchy-server": "1", "content-type": "application/json"},
                                     data=None if body is None else json.dumps(body).encode())
        try:
            with self.open(req, timeout=timeout) as r:
                raw = r.read().decode("utf-8", "replace")
                return r.status, json.loads(raw) if "json" in r.headers.get("content-type", "") else raw
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode("utf-8", "replace")
        except (OSError, ValueError) as e:
            return 0, str(e)

    def get(self, name, value=None):
        q = "" if value is None else "?input=" + urllib.parse.quote(json.dumps(value))
        s, b = self.call(f"/api/rpc/{name}{q}")
        return b.get("data") if s == 200 and isinstance(b, dict) else {"_error": f"{s} {b}"[:400]}

    def do(self, name, value=None, timeout=300):
        s, b = self.call(f"/api/rpc/{name}", {"input": value}, timeout)
        return s, b

    def up(self):
        return self.call("/", timeout=5)[0] == 200


def as_user(cmd):
    return f"cd /; runuser -u {USER} -- env DISPLAY=:0 XDG_RUNTIME_DIR=/run/user/1000 HOME=/home/{USER} sh -c {json.dumps(cmd)}"


def keys(vm, text):
    """Types on the virtual keyboard, like a person at the computer."""
    names = {" ": "spc", "-": "minus", "/": "slash", ".": "dot", ";": "semicolon", "\n": "ret"}
    with socket.socket(socket.AF_UNIX) as s:
        s.connect(str(vm.mon))
        for c in [text] if text in ("up", "down", "esc") else text:
            s.sendall(f"sendkey {'shift-' + c.lower() if c.isupper() else names.get(c, c)}\n".encode())
            time.sleep(0.12)
        time.sleep(0.5)


def over_ssh(name, cmd, timeout=120):
    """A command over SSH with the password, as someone at another computer signs in."""
    import pexpect
    p = pexpect.spawn("ssh", ["-p", str(SSH), "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-o", "PubkeyAuthentication=no",
                              "-o", "NumberOfPasswordPrompts=1", "-o", f"ConnectTimeout={8 * SLOW}", f"{name}@127.0.0.1", cmd], encoding="utf-8", codec_errors="replace", timeout=timeout * min(SLOW, 4))
    out = ""
    if p.expect([r"assword: ?", pexpect.EOF, pexpect.TIMEOUT]) == 0:
        p.sendline(PASSWORD)
        p.expect([pexpect.EOF, pexpect.TIMEOUT])
        out = p.before
    p.close()
    return out.replace("\r", "").strip(), p.exitstatus


def as_casey(cmd, timeout=120, root=False):
    return over_ssh(USER, f"printf '%s\\n' '{PASSWORD}' | sudo -S -p '' sh -c {shlex.quote(cmd)}" if root else cmd, timeout)


def server_checks(vm, name, web, kind):
    """Up Server: no desktop, and the address on its own screen."""
    desk = web.get("system.desktop") or {}
    check(f"It knows it has no desktop, on {kind}", desk.get("id") == "server", desk)
    s, b = web.do("system.desktopShare")
    check("It says so when a desktop is asked for", s == 412 and "no desktop" in str(b), f"{s} {b}")
    who, code = as_casey("id -un")
    check("SSH works with the name and password", code == 0 and who.endswith(USER), who[-200:])
    root, code = over_ssh("root", "id")
    check("SSH refuses root", code != 0, root[-200:])
    # The web page answers a moment before the setup calls itself finished.
    until(lambda: "http://" in as_casey("cat /etc/issue")[0], 120, 5)
    issue = as_casey("cat /etc/issue")[0]
    check("Its screen shows the address and the user name", re.search(r"http://\d+\.\d+\.\d+\.\d+:7780", issue) and USER in issue, issue)
    check("And not the password", PASSWORD not in issue and "the one you chose" in issue)
    agent = as_casey("systemctl is-active qemu-guest-agent")[0]
    check("The virtual machine's host can talk to it", agent == "active", agent)
    here = as_casey("pacman -Qq | grep -xE 'xorg-server|xlibre-xserver|i3-wm|lightdm|firefox|polybar|alacritty|picom|upquick|gtk3|gtk4|wayvnc|x11vnc'; systemctl get-default")[0]
    check("Nothing of a desktop is installed", here == "multi-user.target", here)
    check("The temporary sudo rule is gone", as_casey("ls /etc/sudoers.d", root=True)[0].count("zz-up-modc-setup") == 0)
    where = as_casey(f"grep -rlaF '{PASSWORD}' /var/log /root /etc /var/lib/up-modc 2>/dev/null | grep -v journal; true", root=True)[0]
    check("The password is not in the install logs", where == "", where)
    failed = as_casey("systemctl --failed --plain --no-legend; systemctl --user --failed --plain --no-legend")[0]
    check("No service failed", failed == "", failed)
    print(as_casey("free -m; df -h / /boot; pacman -Q | wc -l; ufw status", root=True)[0])
    print(as_casey("sudo -k; modc; modc get x; ls /usr/local/bin")[0])
    s, b = web.do("apps.install", {"appId": "uptime-kuma"}, 900)
    row = {}

    def running():
        rows = web.get("apps.list")
        row.update(next((a for a in rows if a["id"] == "uptime-kuma"), {}) if isinstance(rows, list) else {})
        return row.get("state") == "running" or row.get("error")
    until(running, 900, 5)
    check("An app from the App Store installs and runs on it", row.get("state") == "running", row or b)
    out, code = as_casey("up-update -y", 1500, root=True)
    check("up-update works", code == 0, out[-300:])
    vm.shot(f"{name}-screen")
    vm.monitor("system_reset")
    time.sleep(20)


def guided(uefi, encrypted=False, server=False, offline=False):
    """The whole way a person goes: start from the ISO, answer a few questions, restart, use it."""
    name = f"{'server' if server else 'guided'}-{'uefi' if uefi else 'bios'}{'-encrypted' if encrypted else ''}{'-offline' if offline else ''}"
    kind = f"{'a new computer (UEFI)' if uefi else 'an older computer (BIOS)'}{' with an encrypted disk' if encrypted else ''}{' without internet' if offline else ''}{', as a server' if server else ''}"
    step(f"The guided installer on {kind}")
    shutil.copy(VARS, WORK / "vars.fd")
    disk = WORK / f"{name}.qcow2"
    subprocess.run(["qemu-img", "create", "-q", "-f", "qcow2", str(disk), "60G"], check=True)
    vm = VM(name, ["-drive", f"file={disk},if=none,id=d,cache=unsafe", "-device", "virtio-blk-pci,drive=d,bootindex=1",
                   "-drive", f"file={ISO},if=none,id=c,media=cdrom,readonly=on", "-device", "ide-cd,drive=c,bootindex=2"], uefi=uefi, offline=offline)
    try:
        started = time.time()
        # The ISO's menu, then the first question by itself.
        vm.pump(8)
        until(vm.installing, 180, 3)
        vm.pump(3)
        vm.shot(f"{name}-first-question")
        print(f"the first question after {time.time() - started:.0f}s", flush=True)

        def answer(*typed):
            for text in typed:
                keys(vm, text)
                vm.pump(0.4)
            vm.pump(1)
        answer(*(["down"] if server else []), "\n")
        answer(USER, "\n")
        answer(PASSWORD, "\n", PASSWORD, "\n")
        answer("chica")
        vm.shot(f"{name}-place")
        answer("\n")
        if encrypted:
            answer("down", "\n")
            answer("down", "down", "down", "\n")
            answer(DISK_PASSWORD, "\n", DISK_PASSWORD, "\n")
            answer("down", "down", "\n")
        vm.shot(f"{name}-ready")
        answer("\n")
        t = time.time()
        vm.pump(15)
        vm.shot(f"{name}-installing")
        done = until(lambda: not vm.installing(), 1200, 3)
        took = time.time() - t
        vm.shot(f"{name}-done")
        if not check(f"The installer finishes on {kind}", done, f"{took:.0f}s"):
            return
        keys(vm, "\n")
        web, t = Web(), time.time()

        def there():
            # An encrypted computer waits for its password at every start.
            if encrypted and time.time() - t > 90:
                keys(vm, DISK_PASSWORD + "\n")
                vm.pump(20)
            return web.up()
        up = until(there, 900 if encrypted else 1500, 5)
        vm.shot(f"{name}-installed")
        check(f"The guided installer, then MODC by itself, on {kind}", up, f"{time.time() - t:.0f}s after the restart")
        s, b = web.call("/api/auth/login", {"username": USER, "password": PASSWORD})
        check(f"Signing in with the name and password typed there, on {kind}", s == 200, "" if s == 200 else b)
        if server and s == 200:
            server_checks(vm, name, web, kind)
            t = time.time()
            check(f"After a restart it is back by itself, on {kind}", until(there, 600, 5), f"{time.time() - t:.0f}s")
            web.call("/api/auth/login", {"username": USER, "password": PASSWORD})
            rows = []

            def app_back():
                rows[:] = [web.get("apps.list")]
                return isinstance(rows[0], list) and any(a["id"] == "uptime-kuma" and a["state"] == "running" for a in rows[0])
            if not check("And so is its app, after a power cut", until(app_back, 240, 5), str(rows)[:500]):
                print(as_casey("uptime; podman ps -a; podman ps -a --format '{{.Names}} {{.Status}}'; podman inspect --format '{{.Name}} {{.HostConfig.RestartPolicy.Name}} {{.State.Status}} {{.State.Error}} {{.State.StoppedByUser}}' $(podman ps -aq); "
                               "systemctl --user --no-pager -l status podman-restart omarchyd; journalctl --user -b --no-pager -n 120; ls -la /run/user/1000/containers /tmp")[0])
            vm.pump(5)
            vm.shot(f"{name}-after-restart")
    finally:
        vm.off()
        disk.unlink(missing_ok=True)


def menu_arm():
    """The ISO starts by itself from the firmware, up to the installer's first question."""
    step("Start from the ISO")
    shutil.copy(VARS, WORK / "vars.fd")
    subprocess.run(["qemu-img", "create", "-q", "-f", "qcow2", str(WORK / "empty.qcow2"), "40G"], check=True)
    vm = VM("arm-iso", [*cdrom(), "-drive", f"file={WORK / 'empty.qcow2'},if=virtio"])
    try:
        for n in range(1, 5):
            vm.pump(100)
            vm.shot(f"arm-iso-{n}")
    finally:
        vm.p.kill()
        vm.p.wait()


def cdrom():
    if ARM:
        return ["-device", "virtio-scsi-pci", "-drive", f"file={ISO},if=none,id=cd,media=cdrom,readonly=on", "-device", "scsi-cd,drive=cd"]
    return ["-cdrom", str(ISO)]


def install():
    step("Install on an empty disk")
    subprocess.run(["xorriso", "-osirrox", "on", "-indev", str(ISO), "-extract", f"/arch/boot/{ARCH}", str(WORK / "boot"),
                    "-extract", "/boot", str(WORK / "isoboot")], check=True, capture_output=True)
    subprocess.run(["chmod", "-R", "u+w", str(WORK / "boot"), str(WORK / "isoboot")], check=True)
    marker = next((WORK / "isoboot").glob("*.uuid"))
    where = f"archisosearchuuid={marker.stem}"
    shutil.copy(VARS, WORK / "vars.fd")
    subprocess.run(["qemu-img", "create", "-q", "-f", "qcow2", str(WORK / "disk.qcow2"), "60G"], check=True)
    vm = VM("install", [*cdrom(), "-drive", f"file={WORK / 'disk.qcow2'},if=virtio,cache=unsafe",
                        "-kernel", str(WORK / "boot/vmlinuz-linux"), "-initrd", str(WORK / "boot/initramfs-linux.img"),
                        "-append", f"archisobasedir=arch {where} console={'ttyAMA0' if ARM else 'ttyS0'},115200 systemd.mask=reflector.service systemd.mask=getty@tty1.service"])
    try:
        vm.wait(["login:"], 300)
        vm.send("root")
        nap(5)
        vm.send("export PS1='# '; stty cols 200; touch /tmp/up-modc-started")
        answers = dict(disk="/dev/vda", boot_mode="uefi", partition_table_type="gpt", partition_choice="1", hostname="modcbox", timezone="America/Chicago",
                       username=USER, fullname="Casey Test", password=PASSWORD, nvidia_drivers="no", ssh_setup="yes" if SERVER else "no")
        for k, v in answers.items():
            vm.send(f"echo '{k}={v}' >>/tmp/answers")
        if EXISTING:
            vm.send("rm -rf /usr/local/share/up-modc/up/up-modc/{source,first-start,welcome,up-modc-setup.service} /usr/local/share/up-modc/up/migrations/900-modc.sh")
        vm.send(f"up-modc-install {'--server' if SERVER else '--desktop'} --answers /tmp/answers; echo INSTALLER_EXIT=$?")
        t = time.time()
        got = vm.wait(["UNATTENDED_INSTALL_OK", "UNATTENDED_INSTALL_FAIL"], 14400 if ARM else 5400)
        if not check("Up installs from the ISO", got.endswith("OK"), f"{time.time() - t:.0f}s"):
            vm.wait(["INSTALLER_EXIT=1"], 30)
            for line in ["clear; tail -40 /var/log/up/install.log", "sgdisk --version; pacman -Q gptfdisk popt; lsblk; dmesg | tail -15",
                         "sgdisk -n 1:0:+512M -t 1:EF00 /dev/vda; echo rc=$?", "sgdisk -p /dev/vda; mount | grep -c /mnt"]:
                vm.send(line)
                vm.pump(6)
            return False
        if SERVER:
            # It needs nothing: the owner signs in over SSH with the password.
            vm.send("sync; umount -R /mnt; echo UNMOUNTED=$?")
            vm.wait(["UNMOUNTED=0", "UNMOUNTED=32"], 120)
            vm.send("poweroff")
            vm.p.wait(300)
            return True
        # Only for this test: a way in, and the desktop signed in without a person.
        pub = (WORK / "key.pub").read_text().strip()
        # Up 0.6.9's updater refuses root over SSH, as it should. This test signs in that way all the same.
        for line in ["mkdir -p /mnt/etc/ssh/sshd_config.d", "echo 'PermitRootLogin prohibit-password' >/mnt/etc/ssh/sshd_config.d/00-test.conf", "mkdir -p -m 700 /mnt/root/.ssh", f"echo '{pub}' >/mnt/root/.ssh/authorized_keys", "arch-chroot /mnt systemctl enable sshd",
                     # Up opens the SSH port only when SSH is on, which it was not while it installed.
                     "arch-chroot /mnt bash /usr/local/share/up/configs/scripts/setup-firewall.sh; grep -c 'dport 22 ' /mnt/etc/ufw/user.rules",
                     "mkdir -p /mnt/etc/lightdm/lightdm.conf.d",
                     f"printf '[Seat:*]\\nautologin-user={USER}\\nautologin-session=i3-up\\nuser-session=i3-up\\n' >/mnt/etc/lightdm/lightdm.conf.d/90-test.conf",
                     f"arch-chroot /mnt groupadd -f -r autologin; arch-chroot /mnt gpasswd -a {USER} autologin",
                     "rm -rf /mnt/usr/local/share/up/up-modc",
                     # The ISO's system has what MODC needs. A computer that only has Up doesn't.
                     *(["for p in podman docker-compose libvirt qemu-base edk2-ovmf passt samba npm nodejs x11vnc flatpak webkit2gtk-4.1 libisoburn ndctl; do arch-chroot /mnt pacman -Rns --noconfirm $p; done >/dev/null 2>&1; arch-chroot /mnt pacman -T nodejs podman libvirt"] if EXISTING else []),
                     "cp /mnt/var/log/up/install.log /tmp/i.log 2>/dev/null; grep -a 'MODC:' /tmp/i.log /var/log/up/install.log | tail -20",
                     "sync; umount -R /mnt; echo UNMOUNTED=$?"]:
            vm.send(line)
            vm.pump(3 * min(SLOW, 4))
        vm.wait(["UNMOUNTED=0", "UNMOUNTED=32"], 120)
        vm.send("poweroff")
        vm.p.wait(120)
        return True
    finally:
        if vm.p.poll() is None:
            vm.p.kill()
            vm.p.wait()


def start(name):
    vm = VM(name, ["-drive", f"file={WORK / 'disk.qcow2'},if=virtio,cache=unsafe"])
    t = time.time()
    if not until(lambda: (vm.pump(1), ssh("true", 15, ok=True))[1], 240):
        # The desktop may be there all the same. Ask it, on its own screen, what is wrong.
        with socket.socket(socket.AF_UNIX) as m:
            m.connect(str(vm.mon))
            m.sendall(b"sendkey meta_l-ret\n")
            time.sleep(4)
        keys(vm, "sudo true\n")
        time.sleep(2)
        keys(vm, PASSWORD + "\n")
        time.sleep(2)
        keys(vm, "clear; ip -br a; ip r; systemctl is-active sshd ufw NetworkManager; sudo ufw status numbered; sudo journalctl -b -u sshd -n 6 --no-pager -o cat; ss -ltn\n")
        time.sleep(6)
        vm.shot(f"{name}-no-ssh")
        print("MODC's port answers:", Web().up(), flush=True)
        check(f"{name}: the new system starts", False)
        return vm, False
    print(f"started after {time.time() - t:.0f}s", flush=True)
    return vm, True


def server_arm():
    """The server on ARM. The guided installer's own screens are the same as on Intel, and too slow to type in here."""
    if not install():
        return
    step("The server on ARM")
    web, t = Web(), time.time()
    vm = VM("server", ["-drive", f"file={WORK / 'disk.qcow2'},if=virtio,cache=unsafe"])
    try:
        up = until(web.up, 1500, 5)
        check("The installed server starts and sets MODC up by itself", up, f"{time.time() - t:.0f}s")
        vm.shot("server-arm")
        if not up:
            return
        s, b = web.call("/api/auth/login", {"username": USER, "password": PASSWORD})
        if not check("Signing in with the name and password", s == 200, "" if s == 200 else b):
            return
        server_checks(vm, "server-arm", web, "ARM")
        check("After a power cut it is back by itself", until(web.up, 600, 5))
        check("And so is its app", until(lambda: any(a["id"] == "uptime-kuma" and a["state"] == "running" for a in (lambda r: r if isinstance(r, list) else [])(web.get("apps.list"))), 300, 5))
        vm.shot("server-arm-after-restart")
    finally:
        vm.off()


def use():
    step("First start")
    web, t = Web(), time.time()
    vm, up = start("first-start")
    if not check("The installed disk starts", up):
        vm.off()
        return
    vm.pump(20 * min(SLOW, 4))
    vm.shot("first-desktop")
    done = until(lambda: ssh("cat /var/lib/up-modc/state") in ("ready", "failed") and ssh("cat /var/lib/up-modc/state"), 1200, 5)
    print(ssh("journalctl -a -u up-modc-setup --no-pager -o cat | tail -80"))
    check("MODC sets itself up on the first start", done == "ready", f"{done} after {time.time() - t:.0f}s")
    if done != "ready":
        print(ssh(f"tail -40 /home/{USER}/.local/share/omarchy-server/install.log; systemctl status user@1000 --no-pager | tail -30; journalctl -b -p warning --no-pager | tail -40"))
        vm.shot("setup-failed")
        vm.off()
        return
    check("The web server answers from the network", until(web.up, 60))
    s, b = web.call("/api/auth/login", {"username": USER, "password": PASSWORD})
    check("Signing in with the Up name and password", s == 200, b if s != 200 else "")
    s, _ = Web().call("/api/auth/login", {"username": USER, "password": "wrong-password"})
    check("A wrong password is refused", s == 401, s)
    check("It knows it runs on Up", (web.get("system.desktop") or {}).get("id") == "up", web.get("system.desktop"))
    check("The temporary sudo rule is gone", ssh("ls /etc/sudoers.d; test ! -e /etc/sudoers.d/zz-up-modc-setup && echo gone").endswith("gone"))
    check("sudo asks the owner for a password", "password" in ssh(f"runuser -u {USER} -- sudo -n true"))
    check("Updates come from GitHub", ssh(as_user("git -C ~/.local/share/omarchy-server/app remote get-url origin")) == "https://github.com/MyOwnDataCenter/UP-MODC-OS.git")
    # Up itself leaves its hidden files (.github, .gitignore) behind when it installs.
    dirt = ssh("git -c safe.directory='*' -C /usr/local/share/up status --porcelain | grep -v '^ *D \\.' ; true")
    check("Up's own files are unchanged", dirt == "", dirt[:300])
    where = ssh(f"grep -rlaF '{PASSWORD}' /var/log /root /etc /var/lib/up-modc 2>/dev/null; true")
    check("The password is not in the install logs", where == "", where)
    print(ssh("systemctl --failed --no-pager; free -m; df -h /; ufw status | head -30"))

    step("Desktop and app window")
    # The screen turns itself off after ten minutes without a key. The pictures need it on.
    ssh(as_user("xset s off -dpms; xset dpms force on"), ok=True)
    window = until(lambda: ssh(as_user("xdotool search --onlyvisible --class '^modc$'")), 90)
    check("MODC's own window opens by itself", bool(window) and window.split()[0].isdigit(), window)
    nap(12)
    # On top of it: the question whether to work with the keyboard or the mouse.
    vm.shot("app-window")
    check("It asks about the keyboard or the mouse", ssh("pgrep -f 'upquick --pick How do you want to work'"))
    ssh(as_user("xdotool key Escape"))
    s, b = web.do("system.desktopShare")
    check("Remote desktop starts", s == 200 and ssh("test -S /run/user/1000/omarchy-server/desktop-vnc.sock", ok=True), "" if s == 200 else b)
    check("Remote desktop opens no network port", not re.search(r":59\d\d\s", ports := ssh("ss -Hltnp | awk '{print $4, $6}'") + " "), "" if not re.search(r":59\d\d\s", ports) else ports)

    check("The storage helper works", isinstance(web.get("storage.disks"), (list, dict)) and "_error" not in web.get("storage.disks"), str(web.get("storage.disks"))[:200])
    # On a new Up nobody has picked a wallpaper, so none is saved yet.
    wallpaper = ssh(as_user("/usr/local/share/up/bin/up-select-desktop-image --list | head -1"))
    themes = (web.get("omarchy.themes") or {}).get("installed") or []
    check("Omarchy's 24 colour themes are in Up's list", len(themes) == 48, len(themes))
    s, b = web.do("omarchy.setTheme", {"slug": "tokyo-night"})
    state = lambda: [ssh(f"cat /home/{USER}/.config/{f}; true") for f in ("up-theme", "up-background")]
    t = time.time()
    until(lambda: state() == ["tokyo-night", wallpaper], 60)
    took = time.time() - t
    nap(12)
    check("Switching to one keeps the wallpaper", state() == ["tokyo-night", wallpaper], f"{state()} after {took:.0f}s, expected {wallpaper}; {b} {[t.get('job') for t in (web.get('omarchy.themes') or {}).get('installed') or [] if t.get('job')]}")
    check("Up's bar is still there after the switch", ssh("pgrep -c -x upquick") != "0")
    in_bar = until(lambda: ssh(as_user("DISPLAY=:0 xdotool search --onlyvisible --class '^Modc-bar$' | wc -l")).split()[-1:] == ["1"], 40)
    check("The server's status is in Up's bar, also after the bar restarted", in_bar, ssh("pgrep -af modc-bar; cat /home/*/.config/up/overrides/modc-bar.conf"))
    vm.pump(6)
    vm.shot("top-bar")
    ssh(as_user("i3-msg workspace 2"))
    nap(3)
    vm.shot("tokyo-night")
    ssh(as_user("i3-msg workspace 1"))
    nap(6)
    vm.shot("app-window-tokyo-night")
    # What up-update does to Up's folder.
    left = ssh("cd /usr/local/share/up && export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'; git fetch -q --prune origin; git reset -q --hard origin/main && git clean -fdq; ls configs/themes/*.toml | wc -l; git status --porcelain | wc -l")
    check("The themes stay when Up updates itself", left.split()[-2:] == ["48", "0"], left)

    step("Mouse mode and Get Apps")
    modc = f"/home/{USER}/.local/bin/modc"
    ssh(as_user(f"{modc} mode mouse"))
    nap(5)
    ssh(as_user("i3-msg 'workspace 3; exec alacritty; exec thunar'"))
    nap(6)
    vm.shot("mouse-mode")
    look = ssh(f"cat /home/{USER}/.config/picom/capability.conf; runuser -u {USER} -- env DISPLAY=:0 glxinfo -B | grep -i renderer")
    check("Up sees that this machine has no graphics card", "xrender" in look, look)
    check("Mouse mode shows one taskbar", ssh("pgrep -fc 'modc-mode --taskbar'") == "1")
    check("New windows float in mouse mode", '"floating":"user_on"' in ssh(as_user("i3-msg -t get_tree")) or '"floating":"auto_on"' in ssh(as_user("i3-msg -t get_tree")))
    found = ssh(as_user(f"{modc} get --search gimp"), 60)
    stores = [name for name in ("arch", "flathub", "aur") if re.search(rf"^{name} ", found, re.M)]
    check("Get Apps finds an app in all three stores", stores == ["arch", "flathub", "aur"], stores if len(stores) == 3 else found[-600:])
    # Someone at the screen types the sudo password and the answers. Here a rule and `yes` do.
    ssh(f"echo '{USER} ALL=(ALL) NOPASSWD: ALL' >/etc/sudoers.d/zzz-test")
    ssh(as_user(f"yes | {modc} get --install arch cowsay >/tmp/get-arch 2>&1"), 900)
    check("It installs an Arch package", ssh("pacman -Q cowsay", ok=True), ssh("tail -5 /tmp/get-arch"))
    ssh(as_user(f"yes | {modc} get --remove arch cowsay >/tmp/get-rm 2>&1"), 300)
    check("And removes it", not ssh("pacman -Q cowsay", ok=True), ssh("tail -5 /tmp/get-rm"))
    machine = ssh("uname -m")
    ssh(as_user(f"yes | {modc} get --file https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-{machine}.AppImage >/tmp/get-image 2>&1"), 600)
    check("It adds an AppImage to the menu", ssh(f"grep -l '^Name=appimagetool' /home/{USER}/.local/share/applications/modc-appimage-*.desktop && ls /home/{USER}/Applications/*.AppImage", ok=True), ssh("tail -5 /tmp/get-image"))
    # Flatpak answers "no" by itself when there is no terminal, so it gets one.
    ssh(as_user(f"(while sleep 2; do echo y; done) | script -qfec '{modc} get --install flathub com.github.tchx84.Flatseal' /dev/null >/tmp/get-flat 2>&1"), 1500)
    check("It installs an app from Flathub, and it is in the menu", ssh(f"test -e /home/{USER}/.local/share/applications/com.github.tchx84.Flatseal.desktop", ok=True), ssh("tail -5 /tmp/get-flat"))
    ssh(as_user(f"(yes n | head -1; yes) | {modc} get --install aur pacman-cleanup-hook >/tmp/get-aur 2>&1"), 1500)
    check("It builds and installs a package from the AUR", ssh("pacman -Q pacman-cleanup-hook", ok=True), ssh("tail -15 /tmp/get-aur"))
    ssh("rm -f /etc/sudoers.d/zzz-test")

    # The same from the web app: it asks for the real password there.
    def from_the_web(action, store, name, password=PASSWORD, wait=1200):
        s, b = web.do("linuxApps.start", {"action": action, "store": store, "id": name, "name": name})
        if s != 200:
            return "failed", f"{s} {b}"
        end, asked = time.time() + wait, []
        while time.time() < end:
            job = web.get("linuxApps.job") or {}
            if job.get("state") in ("done", "failed"):
                return job["state"], f"{asked}\n{job['output'][-1200:]}"
            q = job.get("question")
            if q:
                asked.append(q["kind"])
                answer = password if q["kind"] == "password" else "" if q["kind"] == "text" else "build script" not in q["text"]
                web.do("linuxApps.answer", {"asked": job["asked"], "answer": answer})
            time.sleep(1)
        web.do("linuxApps.stop")
        return "too slow", json.dumps(web.get("linuxApps.job"))[-1200:]

    ssh(f"faillock --user {USER} --reset")
    looked = web.get("linuxApps.search", {"q": "gimp"})
    check("The web app finds Linux apps in all three stores", {a["store"] for a in looked.get("apps", [])} == {"arch", "flathub", "aur"}, str(looked)[:600])
    state, log = from_the_web("install", "arch", "cowsay", "not-the-password")
    check("With a wrong password the web app installs nothing", state == "failed" and log.startswith("['password', 'password', 'password']\n") and not ssh("pacman -Q cowsay", ok=True), log)
    ssh(f"faillock --user {USER} --reset")
    state, log = from_the_web("install", "arch", "cowsay")
    check("With the right one it installs an Arch package", state == "done" and ssh("pacman -Q cowsay", ok=True), log)
    check("The password is not in what it shows", PASSWORD not in log)
    have = {(a["store"], a["id"]): a for a in web.get("linuxApps.installed").get("apps", [])}
    check("The web app lists what is installed", ("flathub", "com.github.tchx84.Flatseal") in have, str(sorted(have))[:600])
    state, log = from_the_web("remove", "arch", "cowsay")
    check("The web app removes it again", state == "done" and not ssh("pacman -Q cowsay", ok=True), log)
    state, log = from_the_web("remove", "flathub", "com.github.tchx84.Flatseal")
    check("The web app removes a Flathub app, and its menu entry", state == "done" and not ssh(f"test -e /home/{USER}/.local/share/applications/com.github.tchx84.Flatseal.desktop", ok=True), log)
    state, log = from_the_web("install", "flathub", "com.github.tchx84.Flatseal")
    check("The web app installs a Flathub app", state == "done" and ssh(f"test -e /home/{USER}/.local/share/applications/com.github.tchx84.Flatseal.desktop", ok=True), log)
    state, log = from_the_web("remove", "aur", "pacman-cleanup-hook")
    check("The web app removes an AUR package", state == "done" and not ssh("pacman -Q pacman-cleanup-hook", ok=True), log)
    state, log = from_the_web("install", "aur", "pacman-cleanup-hook")
    check("The web app builds and installs from the AUR", state == "done" and ssh("pacman -Q pacman-cleanup-hook", ok=True), log)
    for kind, name in (("x-alpm-package", "a.pkg.tar.zst"), ("x-rpm", "a.rpm"), ("vnd.appimage", "a.AppImage")):
        print(name, ssh(as_user(f"echo x >/tmp/{name}; xdg-mime query filetype /tmp/{name}")))
    check("A downloaded package opens in Get Apps", ssh(as_user("xdg-mime query default application/x-alpm-package")) == "modc-get.desktop")
    ssh(as_user(f"i3-msg 'workspace 4; exec {modc} get gimp'"))
    nap(12)
    vm.shot("get-apps")
    ssh(as_user(f"{modc} mode keyboard"))
    nap(3)
    check("Keyboard mode puts the taskbar away", ssh("pgrep -fc 'modc-mode --taskbar'") == "0")
    ssh(as_user("i3-msg 'workspace 3'"))
    nap(2)
    vm.shot("keyboard-mode")

    step("App Store")
    for app in APPS:
        s, b = web.do("apps.install", {"appId": app}, 900)
        if s != 200:
            check(f"{app} installs", False, b)
            continue
        found = {}

        def running():
            rows = web.get("apps.list")
            row = next((a for a in rows if a["id"] == app), None) if isinstance(rows, list) else None
            found.update(row or {})
            return row and (row["state"] == "running" or row.get("error"))
        if not until(running, 240, 5):
            # What is it waiting for?
            print(f"{app} after 4 minutes: {json.dumps(found)[:600]}")
            print(ssh(f"ps -eo pid,ppid,etimes,stat,wchan:20,args --forest | grep -v ' \\[' | tail -70; free -m; df -h / /home; uptime; ss -tnp | tail -25"))
            print(ssh(as_user("timeout 20 podman images; timeout 60 podman pull docker.io/library/hello-world 2>&1 | tail -3"), 120))
            print(ssh(f"journalctl -b --no-pager -n 60 _UID=1000; dmesg | tail -15"))
        until(running, 900, 5)
        check(f"{app} installs and runs", found.get("state") == "running", found.get("error") or found.get("state"))
        page = until(lambda: ssh(f"curl -s -o /dev/null -w '%{{http_code}}' http://127.0.0.1:{found.get('port')}/").startswith(("2", "3", "4")), 90)
        check(f"{app} answers", page)
    print(ssh(as_user("podman ps -a")))
    vm.off()

    step("Restart")
    t = time.time()
    vm, up = start("second-start")
    check("MODC is back by itself", up and until(web.up, 90), f"{time.time() - t:.0f}s from power on")
    s, _ = web.call("/api/auth/login", {"username": USER, "password": PASSWORD})

    def all_back():
        rows = web.get("apps.list")
        return isinstance(rows, list) and all(any(a["id"] == i and a["state"] == "running" for a in rows) for i in APPS)
    check("The apps are back by themselves", until(all_back, 180, 5))
    nap(15)
    check("The window does not open again", ssh(as_user("xdotool search --onlyvisible --class '^modc$'")) == "")
    ssh("rm /etc/lightdm/lightdm.conf.d/90-test.conf")
    vm.off()

    step("Nobody signed in at the screen")
    vm, up = start("third-start")
    check("The server runs before anyone signs in", up and until(web.up, 90) and "i3" not in ssh("pgrep -x i3 -a"))
    vm.pump(10 * min(SLOW, 4))
    vm.shot("login-screen")
    web.call("/api/auth/login", {"username": USER, "password": PASSWORD})
    s, b = web.do("system.desktopSignIn", {"password": PASSWORD})
    check("Signing in to the desktop from the browser", s == 200 and until(lambda: ssh("pgrep -x i3"), 60), b)
    nap(12)
    s, b = web.do("system.desktopShare")
    check("Remote desktop after signing in remotely", s == 200, "" if s == 200 else b)
    until(lambda: ssh("pgrep -x upquick"), 60)
    nap(12)
    vm.shot("signed-in-remotely")
    # Nobody is watching from a browser here, so MODC covers the screen again: a plain black lock.
    check("The screen is locked for people standing at it", until(lambda: ssh("pgrep -x i3lock"), 60))
    print(ssh("journalctl -b -p err --no-pager | tail -40"))
    vm.off()


def type_install():
    """`curl | bash` as the owner, where sudo is blocked. Answers what it asks. Returns what it printed."""
    import pexpect
    line = "curl -fsSL https://raw.githubusercontent.com/MyOwnDataCenter/UP-MODC-OS/main/install.sh | bash"
    inside = f"systemd-run --user --quiet --pty --wait --collect -p NoNewPrivileges=yes bash -c '{line}'"
    ssh(f"install -d -m 700 -o {USER} -g {USER} /home/{USER}/.ssh; install -m 600 -o {USER} -g {USER} /root/.ssh/authorized_keys /home/{USER}/.ssh/authorized_keys")
    p = pexpect.spawn("ssh", ["-tt", "-i", str(WORK / "key"), "-p", str(SSH), "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
                              "-o", "ServerAliveInterval=20", f"{USER}@127.0.0.1", inside], encoding="utf-8", codec_errors="replace", timeout=2400, dimensions=(40, 120))
    p.logfile_read = open(WORK / "one-line-install.log", "a")
    said = ""
    while True:
        i = p.expect([r"\[sudo\][^\n]*: ?$", r"Password for [^\n]*: ?$", r"Again: ?$", r"[Nn]ame[^\n]*: ?$", r"\[y/N\] ?$", pexpect.EOF, pexpect.TIMEOUT])
        said += (p.before or "") + (p.after if isinstance(p.after, str) else "")
        if i >= 5:
            break
        time.sleep(0.5)
        p.sendline([PASSWORD, PASSWORD, PASSWORD, USER, "n"][i])
    p.close()
    return p.exitstatus, said


def existing():
    step("A computer that already runs Up")
    vm, up = start("existing")
    if not check("Up starts", up):
        vm.off()
        return
    try:
        check("MODC is not there yet", not ssh(f"test -e /home/{USER}/.local/share/omarchy-server", ok=True))
        print("Up", ssh("cat /usr/local/share/up/version"))
        until(lambda: ssh("test -S /run/user/1000/bus", ok=True), 120)
        for turn in range(2):
            code, said = type_install()
            print(said[-9000:])
            if code and "Restart this computer" not in said:
                check("The one-line install finishes", False, f"exit {code}: {said[-300:]}")
                return
            if "Restart this computer, then run this installer again" not in said:
                break
            print("Linux was updated: restarting, as it asks")
            vm.off()
            vm, up = start("existing-2")
            until(lambda: ssh("test -S /run/user/1000/bus", ok=True), 120)
        check("It leaves the terminal that blocks sudo", "continues in one that can" in said)
        check("The one-line install finishes", code == 0 and "My Own Data Center is running" in said, f"exit {code}")
        owner = ssh(f"stat -c %U /home/{USER}/.cache")
        check("The cache folder still belongs to the owner", owner == USER, owner)
        check("Up's updater went through", "Up's updater stopped before its end" not in said, said[max(0, said.find("Up's updater stopped before its end") - 2500):][:2600] if "Up's updater stopped before its end" in said else "")
        print("Up", ssh("cat /usr/local/share/up/version"))
        web = Web()
        check("The web server answers from the network", until(web.up, 60))
        s, b = web.call("/api/auth/login", {"username": USER, "password": PASSWORD})
        check("Signing in", s == 200, "" if s == 200 else b)
        disks = web.get("storage.disks")
        check("The storage helper works", isinstance(disks, list), str(disks)[:200])
        s, b = web.do("system.desktopShare")
        check("Remote desktop starts", s == 200, "" if s == 200 else b)
        s, b = web.do("apps.install", {"appId": "uptime-kuma"}, 900)
        check("An app installs and runs", s == 200 and until(lambda: any(a["id"] == "uptime-kuma" and a["state"] == "running" for a in (web.get("apps.list") or []) if isinstance(a, dict)), 600, 5), "" if s == 200 else b)
        code, said = type_install()
        check("Running the same line again is fine", code == 0 and "My Own Data Center is running" in said, said[-300:])
        vm.off()
        vm, up = start("existing-restarted")
        check("MODC is back after a restart", up and until(web.up, 90))
    finally:
        vm.off()


WORK.mkdir(parents=True, exist_ok=True)
if not (WORK / "key").exists():
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(WORK / "key")], check=True)
try:
    if EXISTING:
        if install():
            existing()
        raise SystemExit
    if SERVER:
        if ARM:
            server_arm()
        else:
            guided(uefi=True, server=True)
            guided(uefi=False, encrypted=True, server=True)
        raise SystemExit
    if ARM:
        menu_arm()
    if install():
        use()
    if ARM:
        raise SystemExit
    (WORK / "disk.qcow2").unlink(missing_ok=True)
    guided(uefi=True, offline=True)
    guided(uefi=False)
    guided(uefi=True, encrypted=True)
except SystemExit:
    pass
except Exception as e:
    import traceback
    traceback.print_exc()
    check("The test finished", False, e)
report = "\n".join(["| Check | Result |", "| --- | --- |"] + [f"| {n} | {'Pass' if ok else '**Fail** ' + d.replace('|', '/').replace(chr(10), ' ')[:300]} |" for n, ok, d in results])
(WORK / "report.md").write_text(report + "\n")
print("\n" + report)
sys.exit(0 if results and all(ok for _, ok, _ in results) else 1)
