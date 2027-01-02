**This is a test version. Try it in a virtual machine or on a spare computer first. It erases the drive you choose.**

One ISO that installs [Up Linux](https://github.com/calledtoconstruct/up) with My Own Data Center on it: your own server, with an app store, virtual machines, files and remote desktop, in its own window and in any browser on your network.

### What you need
- A computer or virtual machine with an Intel or AMD processor (not an Apple M-series Mac)
- 4 GB of memory and a 40 GB drive or more
- A wired internet connection while it installs, and Secure Boot turned off

### Install it
1. Download **up-modc-server.iso** below.
2. Write it to a USB stick with [balenaEtcher](https://etcher.balena.io), or attach it to a virtual machine as its CD.
3. Start from it, choose **Desktop** or **Server** (no desktop, just a terminal and the web page), and answer the questions. The name and password you choose are also your My Own Data Center sign-in.
4. When it says it is done, type `reboot` and take the USB stick or CD out.
5. Desktop: sign in, and My Own Data Center opens by itself after a minute or so. Server: its screen shows the address to open. From other devices, use `http://<its address>:7780`.

### Tested, in virtual machines only
The guided install on UEFI and BIOS, signing in, remote desktop, apps from the App Store, a restart, an encrypted disk, and a server after a power cut. Not tested yet: real computers, Wi-Fi, virtual machines inside it, storage pools and Tailscale.

Known problem: `up-update` refuses to update until the newest commit in Up's own repository is signed.

### Tell us how it went
Open an [issue](https://github.com/MyOwnDataCenter/UP-MODC-OS/issues) with what you installed it on, what you did and what you saw. A photo of the screen helps.
