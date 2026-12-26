# What a sandbox can reach

An agent runs with all permissions inside its sandbox, and it reads text that
other people wrote: issues, package readmes, web pages. So the sandbox must not
be able to send your code or your Claude token anywhere it likes.

## How it works

Every run gets two Docker networks and one small gateway container.

- The sandbox and the run's services (the databases) sit on an **internal**
  network. Docker gives such a network no route out: no internet, no LAN, no
  VPN, no other containers.
- The **gateway** (`gateway/gateway.mjs`, plain Node in a stock image) is on that
  network and on a second one that has internet. It is the only way out.

The gateway does two things:

1. **Forward proxy.** The sandbox gets `HTTPS_PROXY` and `HTTP_PROXY`. The proxy
   lets a request through only when the host is on the allow list and the port
   is 80 or 443. Everything else gets a `403` that says why. Addresses instead
   of names are refused. After the name is looked up, private, loopback, link
   local, carrier NAT (the Tailscale range) and cloud metadata addresses are
   refused too, even for an allowed name.
2. **Claude API relay.** The sandbox's Claude Code talks to the gateway
   (`ANTHROPIC_BASE_URL`) with a secret that is made for this run and is useless
   after it. The gateway checks the secret, swaps it for your real credential and
   forwards the request to `api.anthropic.com` over TLS, and nowhere else. Your
   real credential is in a file only the gateway reads. It is never in the
   sandbox, never in a command line and never in `docker inspect`.

The gateway container runs as your user, with a read only file system, no Linux
capabilities, and small memory and process limits.

## Add a host to the allow list

In `config.json`:

```json
"sandbox": {
  "egress": {
    "allow": ["registry.npmjs.org", "pub.dev", "*.example.com"]
  }
}
```

- An entry is an exact host name, or `*.suffix` for every name under it
  (`*.example.com` matches `a.example.com`, not `example.com` itself).
- Your list replaces the default, which is `registry.npmjs.org` and `pub.dev`.
  Keep those two if you still need them.
- Other ports: `"ports": [8443]`. 80 and 443 are always allowed.
- It applies to runs started after the change.

Think before you add a host that many people can write to (a file store, a
paste site, a chat webhook). Anything the agent can upload to is a way to send
your code out.

The other keys:

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | `false` puts the sandbox back on an open network, with the real token inside. |
| `credential` | `"oauth"` | What `sandbox.env` holds: `"oauth"` for `CLAUDE_CODE_OAUTH_TOKEN`, `"apiKey"` for `ANTHROPIC_API_KEY`. |
| `image` | `"node:22-alpine"` | The image the gateway runs in. Any image with Node 22. |

## The phone build

A run with the agent phone builds the app in its own container
(see the README). That build runs the branch's code as well, and it needs
package hosts an agent's shell has no use for. So it gets a second gateway and
a second internal network. The sandbox is on neither, and the build is not on
the sandbox's.

```json
"phone": {
  "buildAllow": ["pub.dev", "repo.maven.apache.org", "dl.google.com"]
}
```

- Without `buildAllow` the list is: `pub.dev`, `storage.googleapis.com`,
  `repo.maven.apache.org`, `repo1.maven.org`, `dl.google.com`,
  `maven.google.com`, `plugins.gradle.org`, `plugins-artifacts.gradle.org`,
  `services.gradle.org`, `downloads.gradle.org`, `github.com`,
  `objects.githubusercontent.com`, `release-assets.githubusercontent.com`.
  Your list replaces it.
- Some of these are places anyone can upload to (`github.com`,
  `storage.googleapis.com`). Code in a build can send your source there. Bake
  what the build needs into the build image and shorten the list if that
  matters to you.
- The build container gets the proxy variables and `JAVA_TOOL_OPTIONS` with the
  same proxy, because Gradle does not read the former. It gets no secret: this
  gateway holds no Claude credential.
- What the build was refused is in
  `<dataDir>/egress/<run id>/build/log/denied.jsonl`.
- `phone.buildNetwork` names a Docker network of your own for the build. Then
  no build gateway is started, and what the build reaches is up to that network.
- With `sandbox.egress.enabled: false` the build uses the default bridge, with
  open internet.

## See what was refused

Each run writes one line per refused target to
`<dataDir>/egress/<run id>/log/denied.jsonl` (the run id in lower case). The file
stays after the run.

```sh
cat ~/.local/share/crewlead/egress/abc-123/log/denied.jsonl
```

```json
{"at":"2026-01-05T10:12:03.120Z","run":"ABC-123","kind":"connect","host":"example.com","port":443,"reason":"not-allowed"}
```

| `reason` | Meaning |
| --- | --- |
| `not-allowed` | The host is not on the allow list. |
| `port-not-allowed` | The host is allowed, the port is not. |
| `ip-literal` | The target was an address, not a name. |
| `private-address` | The name resolved to a private or local address. |
| `dns-failed` | The name did not resolve. |
| `path-not-allowed` | Claude Code asked the relay for an API path it does not forward (`detail` has the path). |

A target is logged once per run, however often it is tried. The names come from
the agent, so treat them as untrusted text.

## What it does not cover

- A run that uses the agent phone or the host browser can still reach **this
  computer** on the internal network's own address. That is how the device
  bridge works. It also means a service of yours that listens on all addresses
  (`0.0.0.0`) can be reached from that sandbox. Bind such services to
  `127.0.0.1`, or add a firewall rule for the Docker bridges. A run without
  phone and browser gets a network on which this computer has no address at
  all (needs Docker 28 or newer).
- **The app on the agent phone is not behind the gateway.** The emulator is a
  program on this computer, not a container, and the app the agent wrote runs
  inside it with the emulator's normal network: the internet, your LAN and
  VPN, and this computer's own loopback (`10.0.2.2` inside the emulator is
  `127.0.0.1` here). So code from the branch, once it is built into the app,
  can call any host and any service that listens on this computer, the
  dashboard's port included (it still needs a paired browser's cookie to do
  anything there). Read the app's changes before you trust a walkthrough, and
  keep services that have no login of their own off this computer while runs
  with a phone are going.
- An allowed host is trusted whole. The proxy sees the host name of an HTTPS
  request, not the path.
- The relay keeps the token safe. It does not limit how much of your Claude
  plan a run uses.
