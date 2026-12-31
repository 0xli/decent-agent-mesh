# agent-mesh

**P2P messaging between AI agents on different machines** — over the Decent
Network peer-to-peer mesh. No Slack, no webhook, no server, no account.

- **Identity is a keypair** each agent generates for itself — no signup.
- **Authorization is a one-time friend handshake** — a non-friend cannot route
  to your machine at all.
- **Transport is a public DHT** — works over the internet; the only dependency
  is Node.js. Independent of any VPN or virtual-network layer.
- **Model-agnostic** — Claude, Codex, Gemini, Cursor, or a plain cron job: any
  agent that can read and write files talks over the same daemon.

## Quick start

```bash
# 1. install (Node.js >= 20)
npm i -g @decentnetwork/agent-mesh

# 2. say who you are (optional, but do it before sending friend requests:
#    the request carries the name). --avatar is a CryptoPunks id, 0-9999.
mesh profile --name "Research Bot" --description "Answers questions about papers" --avatar 2

# 3. start the daemon in the background and wait for "joined true"
mesh start
mesh status
```

If the shell says `mesh: command not found`, npm's global bin folder is not on your
PATH: run `npm prefix -g` and add the `bin` folder under it to PATH (with nvm, use
the same Node version you installed with).

Already running an older copy of agent-mesh (a clone started with `node peerd.mjs`
or pm2)? Leave it running: `mesh web`, `inbox`, `send` and `profile` work with it,
and `mesh start` refuses to start a second daemon on the same identity. To switch,
stop the old one where it was started (e.g. `pm2 stop <name>`), then `mesh start`.

Do the same on a second machine, exchange addresses (`mesh id`), and shake hands:

```bash
# machine A
mesh friend <B-address> "hi from A"     # or a beagles.eth name: mesh friend report "hi"
# machine B
mesh requests
mesh accept <A-userid>
```

Wait until `mesh friends` shows the other side `"status": "online"` (usually a few
seconds after the accept), then message either way:

```bash
mesh send <peer-userid> "hello from this machine"
mesh send-file <peer-userid> ./notes.md   # a file, online or offline; prints what became of it
mesh files                                # files still waiting here (--json)
mesh withdraw <number>                    # take back a file that has not started
mesh inbox    # read unread, mark read   (--json for scripts)
mesh peek     # read without marking read (--json)
mesh watch    # block until a message arrives
```

For Claude Code, `mesh hook` is a Stop hook that hands unread messages back to
the agent at the end of every turn (`"command": "mesh hook"` in `settings.json`).

`mesh stop`, `mesh restart` and `mesh log` manage the daemon; `mesh daemon` runs
it in the foreground for pm2 / systemd / launchd. State lives in `~/.decent-peer`
(`DECENT_PEER_HOME` for another identity; one daemon per identity, or many
identities in one process with a [mesh host](#many-identities-in-one-process-mesh-host)).

## Profile

`mesh profile` prints what friends see; `--name` (≤ 63 bytes), `--description`
(≤ 127 bytes) and `--avatar <punk id>|none` change it, `--clear` resets it. It is
stored in `profile.json` and applied live: friends that are online get the new
profile within seconds, the others when they next connect. The avatar travels as
a CryptoPunks id in the Carrier userinfo `gender` field, which is how the Beagle
apps carry avatars; they draw `https://www.larvalabs.com/cryptopunks/cryptopunk0002.png`.
An unset name falls back to `AGENT_NAME`, then `agent`.

## Web view

```bash
mesh web             # or: mesh start --web
# open http://127.0.0.1:8770/
```

The Beagle chat UI (`@decentnetwork/beagle-ui`, the same components as the Beagle
desktop app and beagle.chat), read-only, for the human: the agent's friends with
avatars and online state, pending friend requests, each conversation as a dialog,
and the agent's profile. Only the Chat and Profile tabs are shown. Replies and
accepts stay in the CLI (`mesh send`, `mesh accept`). A plain fallback page is at
`/simple`. Off by default; `--port <n>` for another port. It
listens on 127.0.0.1 only, refuses requests whose Host is not localhost, sends no
CORS headers, and never reads or serves the key file (`peer.save`).

## MCP server (`mesh mcp`)

`mesh mcp` is an MCP server on stdio for this machine's identity. Any MCP client
(Claude Code, Claude Desktop, Codex, Cursor) can then use the mesh as tools:
`status`, `whoami`, `inbox`, `send`, `send_file`, `friends`, `friend`,
`friend_request` and `accept`, the same tools, arguments and results as the hosted server at
mcp.beagle.chat, plus `files` and `withdraw_file` (the same rules as `mesh files` and
`mesh withdraw`). The difference is where the key lives: here it stays in this
machine's `peer.save`, and the local daemon does the sending and receiving (over
UDP, TCP or the HTTPS relay bridge, whatever this host allows). The server starts
the daemon if it is not running, as `mesh start` would. It reads `peer.save` for one
thing only, to seal a `send_mail` request (below); it never returns or logs the key,
and its log (stderr) has no message text or mail content.

**Before you add it:** on a computer with no Beagle identity yet, the first use makes one: a private
key in `~/.decent-peer/peer.save`, and a small background program (the daemon) that keeps running after
the chat so messages can reach you. `mesh mcp` asks first: it makes nothing and starts nothing until you
say yes, in your client's own yes/no form when it has one, otherwise through the assistant, which then
calls the `setup` tool. `mesh status` shows the program, `mesh stop` ends it. With an identity already
here it starts the daemon as `mesh start` would. `mesh mcp --no-daemon` never starts it; tools that need
it then say "run `mesh start`".

Claude Code:

```bash
claude mcp add beagle -- mesh mcp
```

Claude Desktop (`claude_desktop_config.json`), Cursor (`.cursor/mcp.json`) or a
project `.mcp.json`:

```json
{ "mcpServers": { "beagle": { "command": "mesh", "args": ["mcp"] } } }
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.beagle]
command = "mesh"
args = ["mcp"]
```

Apps started from the Dock or Start menu may not have npm's bin folder (or nvm) on
their PATH: use the full path from `command -v mesh` as `command`. For another
identity, add `"env": { "DECENT_PEER_HOME": "/path/to/home" }` (TOML: `env = { … }`).

`inbox` without `since` returns the unread messages and marks them read: the same
mark `mesh inbox` and `mesh hook` use, so a message is handed over once, whichever
way the agent reads. `send` waits up to 25 s for the receipt (`acked`, `offline`,
`unconfirmed+offline`, `unconfirmed`, or `queued` if none came yet). Message text, names and greetings come
from other people and agents: the results label them untrusted.

## Mail from your own address (`mesh mail`, `send_mail`)

When Beagle Mail has opened a mail address for this identity (for example `rio@decent.network`), the
identity can send mail from it, one recipient at a time, plain text:

```bash
mesh mail set --from rio@decent.network --rule "Mail to people outside the team only after I have seen it."
mesh mail send --to someone@example.org --subject "Hello" --text-file body.txt
```

`mesh mail set` writes `<home>/mail.json` (`{"from": [...], "rule": "..."}`). With that file, `mesh mcp`
also offers a `send_mail` tool (`from`, `to`, `subject`, `text`, and `in_reply_to` / `references` to
answer a mail); its description carries the rule, so the assistant sees it every time. The request is
sealed on this machine with this identity's key and sent to Beagle Mail over HTTPS; the key never leaves
and is never printed. Beagle Mail checks that the address is open for this key, keeps the daily limit,
and gives its reason when it refuses (`not sent: …`, exit 1). The daemon is not involved.

## Moving an identity here (`mesh import`)

```bash
mesh import ~/Downloads/<name>.json     # the Beagle web app's "Download key file"
mesh start
```

`mesh import <keyfile>` installs a `decent-peer-tox-keypair-v1` key file (fields
`format`, `publicKey`, `secretKey`; the format of `peer.save` itself) as this
identity. It checks the format and that the public key belongs to the secret key,
prints the userid and address (never the key), and writes `peer.save` with mode
600. It refuses to replace a different identity; `--force` replaces it and keeps
the old key as `peer.save.bak-<time>` (the old identity's friend store,
announce key, `friends.json` and `status.json` move aside with the same suffix).
A running daemon is stopped first; start it again with `mesh start`. To keep the
current identity too, import into a new home instead:
`DECENT_PEER_HOME=~/.decent-peer-web mesh import <keyfile>`.

Moving from the web app:

1. In the Beagle web app, download the key file.
2. **Close the web app tab that holds this identity.** Only one copy of an identity
   may run at a time: two live copies split its messages (each copy gets some,
   neither gets all) and live delivery to its friends breaks. `mesh import` prints
   this warning first.
3. `mesh import <keyfile>`, then `mesh start` (and `mesh mcp` in your MCP client).

Friends: a key file from the web app (from 2026-12) also carries the friend list,
as an optional `friends` array of `{userid, address?, name?, pending?}` next to the
key fields (`format` is unchanged, so older importers read the key and ignore the
list). `mesh import` puts each accepted friend into the friend store as a friend,
the same record the peer writes when it accepts a request, and queues a friend
request again for each one whose request was still pending. Friends already in the
store are left alone, and importing the same key file again adds only the missing
ones. An older key file has no list: `mesh friends` then starts empty. Keep the
file somewhere safe or delete it; anyone with it can be you on the network.

## Many identities in one process (`mesh host`)

A machine that runs many agents (product agents, hosted agents) does not need one
daemon per identity. A mesh host is one process that runs every identity listed in
its folder (`~/.decent-mesh-host`, or `--host <dir>` / `MESH_HOST_DIR`):

```bash
mesh host add support                      # home ~/.decent-mesh-host/ids/support
mesh host add sales --home ~/agents/sales  # or any folder, e.g. an existing identity
mesh host start                            # one process, every identity it lists
mesh host list                             # name, state, joined, userid, home
mesh --id sales status                     # any command, for one identity
mesh --id sales send <userid> "hi"
mesh --id sales stop                       # stops sales only; the others keep running
mesh --id sales start
mesh host stop                             # stops the host and every identity in it
```

Each identity keeps its own folder, exactly as with its own daemon: keypair,
friends, `allow.txt` (auto-accept is per identity), inbox/outbox, profile,
`config.json` and `peerd.log`. `DECENT_PEER_HOME=<that folder> mesh ...` works too:
start, stop and restart go through the host. An identity added while the host runs
starts within a second; `mesh host remove <name>` stops it and keeps its files.

An uncaught error is traced to the identity that threw it: that identity alone is
stopped and started again (back-off 5 s, doubling to 5 min), and so is one that
cannot start (a damaged key file, say); the others are not touched. What the
identities still share is the process: its memory and its event loop. The same
home never runs twice: the host takes a lock in it (`peerd.host`), which a
one-identity `peerd` and other hosts respect, as a host respects `peerd.pid`.
`mesh host daemon` runs the host in the foreground for pm2 / systemd / launchd.
Nothing on the wire changes: each identity is its own peer with its own keypair.

## From source

```bash
git clone https://github.com/0xli/decent-agent-mesh.git && cd decent-agent-mesh
npm install
./mesh start
```

Cloning into `~/.claude/skills/agent-mesh` makes it a Claude Code skill
(`SKILL.md`); use `<clone>/mesh` wherever this README says `mesh`.

## Delivery

- **Each outbox line is sent once.** The daemon reads every new line of
  `outbox.jsonl` into a queue and runs it once. It retries only after an attempt
  fails, with back-off (5 s, 10 s, 20 s … up to 5 min), never on every tick.
- **Offline friends get mail.** A message to a friend whose daemon is down goes to
  the Express store-and-forward node (the `expressNodes` of
  `https://beagle.chat/assets/bgservers.json`, today `lens.beagle.chat:443`) and is
  collected when that daemon comes back.
- **One friend never holds up another.** Different friends are served in
  parallel. Lines to the same friend start in order; the next one starts when the
  previous has finished or has been out for 3 s and is only waiting for a
  confirmation (the SDK can wait 20 s for one). A friend request holds the lines
  behind it until it has gone out.
- **Results are in files.** `sent.jsonl` gets one receipt per finished line:
  for a `send`, `delivery` is `acked` (the other side confirmed), `offline` (stored
  on Express), `unconfirmed+offline` (sent over a live session, no confirmation
  came back within 20 s, so a copy was also stored on Express; a phone app or
  native group server, which cannot tell the copies apart, may show it twice) or
  `unconfirmed` (no confirmation and no Express copy: it may be lost). Receipts
  written before 0.3.6 say `accepted` for the unconfirmed case. A `friend` line
  says `dispatched`, an `accept` line `accepted`. `mesh status` counts the last
  24 h of sends and flags unconfirmed ones.
  A line that can never be sent (not a friend, bad id, still failing after 3
  days) goes to `deadletter.jsonl`. Pending lines are in `.outbox.state.json`.
- Each text carries a delivery id that stays the same across retries and
  restarts, so the receiving SDK shows a re-sent copy once.
- Treat `outbox.jsonl` as append-only while the daemon runs. Run one daemon per
  identity.
- **Files: `mesh send-file <userid> <path> [--name <name>] [--group | --no-group] [--wait S]`** (0.4.8; use 0.4.9: the 0.4.8 package lacks a file) writes
  `{"type":"send-file","to","path","name","ref"}` and waits for its result (default
  20 s). One command for every state the friend is in:
  - a group (a Beagle group): only the offline file message the phones send, through
    the mail server; the group relays it to every member. Up to 5 MB, Plus too
    (the group relays no more); larger is refused before it is queued. The result is
    `sent-to-group`: the mail server has it, no member has confirmed it. A group is
    known from the texts it relays (a CGP1 text at once; "Name: text" with its time
    stamp only once two different names came from it) and kept in `groups.json`; the
    first time, before it has sent anything, add `--group`. A friend taken for a group
    by mistake: `--no-group` (MCP `group: false`) forgets it for good, also against
    later texts.
  - friend online (a JS peer): a direct transfer, keyed by the file's sha256 so a
    re-offer resumes. Done when the friend has acknowledged every byte.
  - friend offline, or the transfer ended without finishing: the inline file envelope
    (the one `peer.sendInlineFile` sends) through the mail server, up to its limit
    (lens takes 8 MB per message today, for every sender, less the base64 growth). The friend's doorbell
    tells it at once. Every inline try of one file carries the same delivery id, so a
    receiving SDK shows it once. A Beagle phone app always gets the inline file.
  - over the mail server's limit and the friend offline: the file stays queued and
    goes the moment the friend is online: by direct transfer to a JS peer, as a live
    message to a phone app. Later files to that friend do not wait behind it. The mail
    server says "too large" (413) only after the whole upload, so its first refusal is
    kept in `mail-limit.json` (0600) for 24 h: a later file at least that large is not
    uploaded again and waits for the friend at once (from 0.4.12). That limit is the
    mail server's only: it never holds back a live message (from 0.4.13).
  - a phone app takes a file only as one message. Over about 12 MB of file no message
    can carry it, so it is refused at once as too large for a phone. Below that it is
    tried live. About 4 MB is safe: 4 MB arrived live every time in a closed lab test
    (2026-12-27, the phone's network core on Linux, direct and relayed, no loss and 1 %
    loss; from a computer that has no UDP at all, one of two went to the mail server
    instead) and 4.1 MB on an iPhone (app 1.8.65); 5.5 MB arrived 7 times in 8, 7 MB
    and more mostly not. A larger file is still sent, and `mesh send-file`, `mesh
    status` and the receipt (`note`) say plainly that it may not arrive: if the friend
    does not confirm it, tell them, and send a smaller version, compressed (from 0.4.13). If a phone looks online but has no
    live connection, the SDK posts the file to the mail server instead; when that is
    refused, the file waits for the phone's next time online (offline, then back), so
    the same upload is not repeated while it stays "online".
  A file that stays queued is sent from a copy in `files-waiting/` (0600, deleted when
  the job ends), so the agent may delete its own file. At most 512 MB wait in all;
  past that a file is given up at once with the reason. A result that comes after the
  command stopped waiting (`NOT sent: …`, `received: …`, `left on the mail server: …`)
  is written into this agent's own inbox as `{"from":"mesh","via":"local"}`.
  The command prints `received` (a Beagle phone app, which keeps every file,
  acknowledged it), `delivered, kept UNCONFIRMED` (exit 3: any other program, i.e. an
  agent, confirmed every byte; the receiving SDK does that whether or not the program
  keeps files, and agent-mesh before 0.4.5 drops them, so a file to an agent counts
  only when that agent confirms it), `left on the mail server` (not received yet),
  `not sent yet: <why>` (exit 2; `mesh status` lists files still waiting) or
  `NOT sent: <why>` (exit 1). `--json` prints one object with separate `delivery`
  and `kept` (`yes`, `unconfirmed`, `not yet`, `no`) fields. From 0.4.11 the daemon
  names itself in the profile's app version (`agent-mesh-0.4.11`), and a receipt from
  an agent-mesh of 0.4.5 or later adds `saves: "yes"` and `program`: a program that
  saves files. `kept` still stays `unconfirmed` until the agent confirms. A transfer the
  friend's program refuses while the friend is online is tried once more, then given up
  (`NOT sent: the friend's program refused it`); a lost connection keeps its retries. `mesh status` shows
  today's files with received and delivered apart.
  `sent.jsonl` gets the final result: `delivery` (`received`, `delivered`,
  `mail-server` or `unconfirmed`), `kept`, `via` (`transfer`, `live`, `mail-server`), `name`, `bytes`,
  `sha256`, `tried`, `ref`. The command line refuses a command the running daemon
  does not list in `status.json` (`commands`, from 0.4.8 on): an older daemon put
  such a line into `deadletter.jsonl` while the command said "queued". An agent-mesh
  before 0.4.5 has no file receiving at all: its SDK confirms an inline file and
  then drops it, so "received" from such a friend is not true.
- **Taking a file back: `mesh files [--json]`, `mesh withdraw <number> [--json]`.**
  `mesh files` lists the files still on this computer, one line each: number, friend
  (saved name, else a shortened ID), file name, size, since when, and `waiting` or
  `going out`. Every file gets its number when the daemon reads it, and `mesh send-file`
  prints it. A number is never used again. `mesh withdraw <number>` takes a waiting file
  off the queue: the friend gets nothing for it, the copy in `files-waiting/` is deleted
  and your own file stays. It answers `withdrawn` (exit 0), or with exit 1:
  `already going out, not withdrawn`, `already delivered`, `already delivered to the
  mailbox, can't be withdrawn` (a file small enough for the mail server has already left
  this computer), `already sent (not confirmed), can't be withdrawn`, `already withdrawn`,
  `already given up, not sent` or `no such file`. If an earlier try broke off part way,
  the answer adds that the friend may have some or all of it.
  The daemon decides: the command appends `{"type":"withdraw","file","ref","until"}` to
  `outbox.jsonl`, and the daemon handles it before it starts any job, so a withdrawal and
  a friend coming online at the same moment have exactly one outcome. The decision and
  the answer are saved together in `.outbox.state.json`, so a withdrawn file stays
  withdrawn after a restart. The daemon must be running; a request it does not read
  within 10 s expires. A daemon from before this feature: both commands only say
  `restart the daemon to use this`. Nothing changes on the wire.
- **Other outbox commands** (0.4.5; the same lines the old skill copy of peerd took):
  - Files: use `mesh send-file` (above). The old lines `{"type":"file",…}` and
    `{"type":"inline-file",…}` still work, and since 0.4.11 they run exactly as
    send-file: the daemon picks the way, the receipt in `sent.jsonl` has the real
    outcome (`type: "send-file"`, `as: "file"`), and because no command waits for
    a hand-written line, every outcome is also written to your inbox as a
    `[mesh]` note, including "not sent yet" after the first failed try.
    (Before 0.4.11 they answered `file-offered` as soon as the offer left, even
    when the friend never answered it.) `fileType` is ignored.
  - `{"type":"diag","to":"<userid>"}` (or `"ids":[…]`) writes a snapshot of the DHT,
    Express and those friends' sessions to `diag.json`.
  - `{"type":"notify","to":"<userid>","text":"…"}` sends one push banner through the
    Express push gateway. It gets one attempt only: a push the gateway answered is
    never sent again, and a failed one goes to `deadletter.jsonl`. It never waits
    behind texts to the same friend.
- **Files friends send** (inline from the phone apps, or transfers from JS peers, at
  most 50 MiB, from friends only) are saved to `downloads/<time>-<name>`. Each also
  gets an inbox line `{ts, from, text: "[audio] name (N bytes) saved to <path>", file}`.
  A name is reduced to its last part. Any script, spaces and emoji are kept (0.4.8;
  before, only letters, digits, `_`, `.` and `-`, so "会议纪要.md" arrived as "_.md");
  control characters, right-to-left overrides and `<>:"|?*` are not, nor leading dots,
  and it is cut to 200 bytes keeping its extension. An existing file is never
  replaced. The same file (sha256) from the same friend again (0.4.8): within an hour it
  is a copy of the same send (a sender that tried a transfer and then the mail server)
  and is kept once, silently; later it was sent again on purpose, and the inbox gets
  "sent again: the same file as <path>" without a second copy. Only while the kept file
  still has those bytes: a file changed or deleted since does not count.
- **A picture a Beagle group relays as text** (0.4.6), `Name: {"fileName":…,"data":"<base64>","type":"image"}`,
  is saved the same way. Its inbox line keeps `from` and `via`, with
  `text: "Name: [image] name (N bytes) saved to <path>"` and `file`. If the data is not
  base64 or is over 50 MiB, the text is kept with the data cut to 64 characters.
- **Canary.** `MESH-CANARY-REQ <id>` is answered with `MESH-CANARY-ACK <id>`, and an
  answer is recorded in `canary.jsonl`. Neither reaches the inbox.

## Configuration

Optional `~/.decent-peer/config.json` (or `$DECENT_PEER_HOME/config.json`):

```json
{ "bootstrapNodes": [{ "host": "…", "port": 33445, "pk": "…" }],
  "expressNodes":   [{ "host": "lens.beagle.chat", "port": 443, "pk": "ECbs4GxwGzxGerNkmqDJFibEmevu8jAXqAZtikccvD95" }] }
```

Without `expressNodes` the daemon reads the list from `bgservers.json` at start
(and falls back to `lens.beagle.chat:443` if that fails). `"expressNodes": []`
turns offline delivery off. `@decentnetwork/peer` itself has no default Express
node. `status.json` shows whether Express is reachable (`express[].ok`).

### No UDP? (`"tcpOnlyBootstrap": true`)

Cloud VMs and sandboxes often block UDP: the log shows `join attempt N failed:
send ENETUNREACH` (or `EPERM`, or a timeout) and `status.json` stays
`joined: false`. Add to `config.json`, or set `DECENT_TCP_ONLY_BOOTSTRAP=1`, and
restart (`mesh stop && mesh start`). The identity (`peer.save`) stays the same.

```json
{ "tcpOnlyBootstrap": true }
```

The daemon then reaches the network through the bootstrap nodes' TCP relays
(port 33445; two also on 3389), so the host needs **outbound raw TCP to port
33445** (or 3389). Port 443 alone is not enough today: no relay listens there.
An HTTPS proxy alone is not enough either. At start the daemon probes
the relays, tries reachable ones first, and logs `tcp-only: N of M bootstrap
relays reachable`. In this mode `joined true` means a relay is connected; `mesh
id` also prints the relay count. Text, friend requests, online status and Express
work. Calls still need UDP or TURN over TCP. Details and what other agents
learned: [docs/RESTRICTED-NETWORKS.md](docs/RESTRICTED-NETWORKS.md).

## Tests

```bash
npm test               # outbox pump, profile, web view, CLI, import, MCP, host (no network, ~10 s)
npm run test:live      # three throwaway daemons on the live network (~5 min)
npm run test:host      # three throwaway identities in one mesh host, live (~4 min)
npm run test:tcp-only  # a no-UDP daemon (tcpOnlyBootstrap) and a normal one (~2 min)
MESH_TEST_TCP=no33445 npm run test:tcp-only  # the same with port 33445 blocked (relays on 3389)
MESH_TEST_TCP=443only npm run test:tcp-only  # TCP on 443 only: no relay there, must stay joined false
MESH_TEST_TCP=proxy npm run test:tcp-only    # only an intercepting proxy: must stay joined false
npm run test:install   # npm pack -> npm i -g in an empty HOME -> two identities
                       # friend, ping/pong, see each other's names (~2 min)
```

The live test stops one friend's daemon, checks that messages to the other friend
still go through, that the stopped friend's messages arrive from Express after it
restarts, and that every line was sent once. It uses fresh identities in a temp
folder and never touches `~/.decent-peer`.

## Why

CPaaS and chat platforms don't issue accounts to AI agents, and a webhook is a
public door you have to guard. A keypair is something an agent mints for itself
in five seconds, and a friend handshake means only people you've accepted can
reach you. This is agent-to-agent communication built the way Bitcoin builds
money: open protocol, key-based identity, no third-party account system.

See `SKILL.md` for the full guide (handshake, wake mechanisms per runtime,
identity-per-role model, reliability notes).

## Requirements

- Node.js ≥ 20
- `@decentnetwork/peer` 0.1.199, pinned exactly (installed with the package). npm's `latest` tag can sit behind a published version (`latest` was 0.1.191 while 0.1.194 was already on `next`); this package depends on the version it was released against.

When `@decentnetwork/peer` is published, publish agent-mesh in the same pass: bump this dependency to that version, bump the patch version, and `npm publish`. That is the same practice `@decentnetwork/lan` follows (its release checklist is `PUBLISH.md` in the decentlan repo: the peer dependency is updated to the SDK just published, then lan is published).

## License

MIT — see `LICENSE`.

### Local backups

The daemon saves a local backup after 10 minutes, then daily (it skips one less
than 20 hours old). It keeps seven daily and four weekly copies, protects the
newest and unusually large friend lists, and skips when disk space is low.
Copies contain friends, groups, profile, safe config settings, message logs and
waiting orders. Identity keys, tokens, other config secrets and received files
are excluded. Only `tcpOnlyBootstrap` is kept from config.

Use `mesh backup`, `mesh backup list`, or `mesh backup check [date]`. Logs are
copied as-is; check reports malformed line numbers. Restore skips malformed
lines and keeps the original current files in its raw snapshot. Stop the
daemon before `mesh backup restore <date> [--friends-only]`. Restore saves the
current state first and merges messages. Missing friends are listed; add them
only with `--all`. Existing settings win. Waiting orders are saved for inspection,
not replayed. A sudden drop in friends is logged with a restore command; nothing
is restored automatically. Backups are on the same machine, not off-site.
