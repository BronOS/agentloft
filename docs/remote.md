# Reaching agentloft from elsewhere

agentloft is a **daemon** (where your terminals and agents run) and **clients** (the desktop app, or a browser). A
fresh daemon listens on this computer only. To use it from another one, tell the daemon where to listen, then let a
client in. Do both on the daemon's computer (or, if you can reach it with `ssh`, neither: see below): in the desktop app (Settings › Network, and Access › Allow a client), or in
a terminal:

```sh
aloft remote set --listen 192.168.1.20 --public-url https://example.com
aloft link      # a one-time link, good for 10 minutes: open it in a browser, or paste it into the desktop app
```

`aloft remote` prints the settings, `aloft remote test` tries the public URL, `aloft remote reset` goes back to this
computer only.

| Setting | What it is |
|---|---|
| Listen address | The address of this computer to listen on: `127.0.0.1` (only here), `0.0.0.0` (all), or one of its own |
| Port | One port, for `localhost` too |
| Allowed IPs | Who may connect, by address or range (`10.0.0.0/8`). Empty is anybody. Behind a proxy, filter there |
| Public URL | What links start with, such as `https://example.com`: its name is let in |

agentloft speaks plain HTTP. For HTTPS put a proxy or a tunnel in front; how others reach the daemon, and how safe that
is, is yours to choose. An allowed client can do everything you can, terminals included.

## Over SSH

The desktop app needs nothing set up on a server you can sign in to with `ssh`. Choose
Connect to another computer › Over SSH and type what you type after `ssh`: `you@my-server`, or a name from your SSH
config. The app opens a tunnel, signs in and reconnects by itself.

If the server has no agentloft, the app offers to install it, and offers an update when the one there is too old:

- It goes into your home folder (`~/.local/share/agentloft/versions/`) and starts by itself. The server needs no
  internet.
- It needs Linux with systemd and glibc 2.28 or newer (Ubuntu 20.04, Debian 12, AlmaLinux 8 and later), on Intel, AMD
  or ARM. On another Mac, install it there yourself.
- It keeps running after you disconnect. Some servers allow that only to an administrator: the app then uses `sudo` for
  this one setting, and asks for its password if it needs one. The password is used once and not kept.
- An update restarts agentloft there: programs in its tabs stop, your tabs come back and agents resume.
- After you update the app, it asks whether to update the server too, when you have a window on it. "Later" is fine: the
  older one keeps working, and the app asks again when you next start it. To do it at any time, use Update… in
  Settings › Daemons. If the new version does not start, the one that was there is started again. The exception is an
  agentloft you started there by hand, not as a service: it was stopped for the update, so start it again yourself.
- An agentloft that you reach by a link, not over SSH, is updated on its own computer.
- To remove it: `~/.local/share/agentloft/bin/aloft service uninstall` on the server.

A new server has no coding agent yet. Open a project there, and agentloft offers to install Claude Code, Codex or both:

- It runs the maker's own command, which you see first, in a tab. The server needs `curl` and access to the internet for this,
  and no administrator password.
- The agent then opens in that tab and asks you to sign in. The link it shows opens in the browser of your own computer.
  For Codex, first allow device code login in the security settings of ChatGPT.
- The program goes into `~/.local/bin`. agentloft finds it there. For your own `ssh` sessions you may have to add that folder to your PATH:
  agentloft shows the line for it.


- **My SSH setup** does what `ssh` does in your terminal. **A key file** uses that key. **A password** is asked for at each
  connection, as agentloft does not keep it.
- The app uses your computer's own `ssh`, so your config, agent, hardware keys and jump hosts work. If it cannot
  connect, try the same `ssh` command in a terminal first.
- If your config opens a port for that server (`LocalForward`) and a terminal has it open already, `ssh` refuses the
  app's connection. Give the app a name of its own in the config, without that line.

- "Leads to another agentloft": the name now reaches another installation than the one you signed in to. If that is
  right, remove the server from the list and connect again.

A browser or a phone cannot do this: they need a link, and an address they can reach.

## Files from another computer

From a browser, or from the desktop app connected to another computer, the Files panel can move files both ways:

- **Download**: right click a file or a folder. A folder comes as one `.zip`, without its `.git` folder and without
  links. At most 2 GB and 20,000 files.
- **Upload**: "Upload files…" or "Upload a folder…" puts them into a folder of the project. At most 2,000 at once, 2 GB
  each. If a name is taken, you choose to keep both, replace or skip.
- **Drop on a terminal**: the files are copied to a temporary folder on the daemon's computer, kept for seven days, and
  their paths are typed for you, without Enter.
- **Drop** files or folders on the Files tree to put them into the folder under the pointer. In a browser, and in the
  app's window on another computer, they are uploaded. In the app on the computer agentloft runs on they are copied.
  This is built, but a real drag from Finder is not tried yet.

In the desktop app on the daemon's own computer the files are already there, so it shows them in Finder or the file
manager instead. Guests cannot see or move files.

## A proxy on the same computer

Leave the listen address as it is and set the public URL only.

**Caddy**
```
example.com {
    reverse_proxy 127.0.0.1:7433
}
```

**nginx** (inside your `server` block; it needs these lines, as it changes the host name and drops WebSockets by itself)
```
location / {
    proxy_pass http://127.0.0.1:7433;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 1h;
}
```

Then run `aloft remote test`: it says which of these is missing. With the proxy on another computer, set the listen
address too, and use this computer's address in place of `127.0.0.1`.

## When it does not connect

- agentloft never changes a firewall: on Linux with `ufw`, allow the port yourself.
- "Could not reach it from here" is not always wrong: many routers do not let a computer reach its own public address.
- A page or file of the daemon's own computer (`localhost`, a file path) is not shown to a client elsewhere yet.
