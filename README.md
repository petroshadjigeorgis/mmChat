# mmChat

Files (keep them in one folder, keep the names exactly, including the capital C in mmChat.html):
mmchat-server.js, mmChat.html, sw.js, icon.png, package.json

Start:  npm start      (Node 18 or newer, nothing to install)

Host settings
- Start command: npm start
- The app uses the PORT the host gives it (3001 otherwise)
- A permanent disk, with DATA_DIR pointing to it, e.g. DATA_DIR=/var/data
  Without it, users and messages are lost at every redeploy or restart.
- HTTPS address
- Run one instance only

Environment variables
- DATA_DIR    where users, messages and files are saved (default: ./data)
- KEY_SUFFIX  end of the daily key (default: lol7). Key = ddmm + suffix, Greek time
- CONTACT     mailto:you@yourdomain.com (sent to the notification services)
- GIPHY_KEY   optional, for GIF search
- TRUST_PROXY 1 when the host puts a proxy in front (most app hosts do)

Never upload or share the data folder publicly.
