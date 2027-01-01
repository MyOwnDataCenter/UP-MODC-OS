# Status

Updated December 31, 2026.

## Works

- **Intel and AMD ISO, with Up 0.6.9 and MODC 1.0.1E:** passed its virtual machine tests (UEFI, BIOS, an encrypted disk, and
  the one-line install on a computer that has Up). Every push to `main` builds it. The public test release,
  [test-1.0.1C](https://github.com/MyOwnDataCenter/UP-MODC-OS/releases/tag/test-1.0.1C), is older: Up 0.6.8, without Get Apps.
- **On Up Linux:** Get Apps (Arch, Flathub, AUR, AppImage and downloaded files), keyboard mode and mouse mode. Tested in
  a virtual machine.
- **Linux apps in the App Store:** the owner searches, installs and removes the same apps from a phone or any browser. It asks
  for the computer's password there. Downloaded files still open only on the computer itself.
- **ARM ISO for a virtual machine on an Apple M-series Mac:** branch `arm64`, with Up 0.6.9 and MODC 1.0.1D. Passed all its
  checks in an emulated ARM machine ([run 52956983046](https://github.com/MyOwnDataCenter/UP-MODC-OS/actions/runs/52956983046)).
  Not released.

## Not tried yet

- A real computer, a real Mac, Wi-Fi, virtual machines inside MODC, storage pools, Tailscale.

## Waiting on Up (Joe)

- ARM packages in `up-pkgs`, and the changes in `iso/arm/up.patch` (branch `arm64`). Until then `up-update` does not work on ARM.
- **An encrypted disk does not start** when it is installed with Up 0.6.9's own installer. This ISO has the fix
  (`iso/up-encrypted-disk.patch`); Joe has it as a patch.
- Seven smaller fixes, handed over as patches that apply to Up 0.6.9.

## Next

- A new public test release. Not until Chris says so.
- Opening a downloaded `.pkg.tar.zst`, `.AppImage` or `.flatpakref` from the web app.
