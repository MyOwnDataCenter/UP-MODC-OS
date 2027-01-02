# Status

Updated January 1, 2027.

## Works

- **One installer, two editions (1.0.1F):** Desktop, with all of Up, or Server, without a desktop. A server sets MODC up after
  the restart and shows its address and your user name on its own screen, with a terminal sign-in below.
- **Intel and AMD ISO and ARM ISO, both from `main`, with Up 0.6.10:** tested in virtual machines (UEFI, BIOS, encrypted disks, a
  power cut, and the one-line install on a computer that has Up). The public test release,
  [test-1.0.1C](https://github.com/MyOwnDataCenter/UP-MODC-OS/releases/tag/test-1.0.1C), is older: Up 0.6.8, without these.
- **On Up Linux:** Get Apps (Arch, Flathub, AUR, AppImage and downloaded files), keyboard mode and mouse mode. Tested in
  a virtual machine.
- **Linux apps in the App Store:** the owner searches, installs and removes the same apps from a phone or any browser. It asks
  for the computer's password there. Downloaded files still open only on the computer itself.
## Not tried yet

- A real computer, a real Mac, Wi-Fi, virtual machines inside MODC, storage pools, Tailscale.

## Waiting on Up (Joe)

- `up-update` refuses to update when the newest commit on Up's `main` is not signed by the update key or made by GitHub.
  The 0.6.10 version commit (`c714393`) was not.
- UpQuick's bar says the network is up without a cable when containers run. A patch is ready.

## Next

- A new public test release. Not until Chris says so.
- Opening a downloaded `.pkg.tar.zst`, `.AppImage` or `.flatpakref` from the web app.
