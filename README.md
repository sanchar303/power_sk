# Power SK — Direct P2P Host

Power SK is a static Cloudflare Pages dashboard plus a Windows host agent. The dashboard is uploaded to GitHub/Cloudflare Pages; the agent stays on the Windows computer being controlled.

## Files

- `index.html` — browser dashboard. Upload this file to the root of your GitHub Pages/Cloudflare Pages project.
- `favicon.png` — your own icon; place it beside `index.html` before deployment.
- `power_sk.bat` — starts the Windows host agent and opens the dashboard.
- `power_sk_agent.js` — the local host agent started by the batch file.
- `package.json` — installs the Node.js WebRTC dependencies on first run.

## Requirements

- Windows 10/11 x64.
- Node.js 22 LTS x64 (Node 20 x64 is also supported by the selected WebRTC binary).
- Internet access for the first dependency installation and PeerJS signaling.
- The laptop must remain powered on, awake, and connected to the internet.

## First setup

1. Keep all files in the same folder on your Windows laptop.
2. Upload `index.html` and `favicon.png` to the root of your GitHub repository connected to `https://power-sk.pages.dev`.
3. Install Node.js 22 LTS x64 if it is not installed.
4. Double-click `power_sk.bat` on the laptop.
5. The first run installs dependencies. After startup, the console displays a **Peer ID** and a **one-run Access Key**.
6. On another device, visit `https://power-sk.pages.dev`, enter both values, and connect.
7. Keep the batch window open. Press `CTRL+C` in that window to stop the peer and invalidate the one-run key.

## Connection design

- PeerJS Cloud is used only for signaling/connection setup.
- WebRTC uses a STUN server and no TURN relay. When the network path permits it, the data channel is direct between the browser and Windows host.
- Some carrier-grade NATs, symmetric NATs, corporate networks, VPNs, or restrictive firewalls prevent direct P2P. This direct-only build will not connect on those networks; it deliberately does not fall back to a relay.
- WebRTC data channels use DTLS encryption. The agent additionally requires a random HMAC challenge-response key generated each time it starts.
- The access key is not stored in the website or agent files. It changes every time the agent restarts.

## Current prototype features

- Browse directories and files accessible to the Windows account running the host (the browser lists the first 100 entries in a directory).
- Download and upload files (maximum 25 MB per file in this prototype).
- Open a file, folder, or application through Windows.
- Create folders and delete files or empty folders.
- Run PowerShell commands as the current Windows user.
- Request screen snapshots, click on the displayed desktop, and send text/standard keys.

## Important limitations

- This is an experimental prototype, not a security-audited remote administration product. Test it first on a non-critical computer.
- The agent runs with the permissions of the Windows account that starts it. It does not bypass UAC, access the Windows secure desktop, or elevate itself.
- Screen display is snapshot-based rather than a high-frame-rate video stream. Audio from the remote computer is not streamed.
- The public PeerJS signaling service is a dependency for finding peers. The session data channel is direct when the network permits it; direct-only means some networks will fail.
- The public website is only the dashboard. Anyone who obtains both the current Peer ID and Access Key can attempt to control the running host. Keep the key private and stop the agent when finished.
- Do not expose the Access Key in screenshots, public repositories, issue trackers, or messages to untrusted people.

## Credits

Power SK — made by Sanchar Koirala.
