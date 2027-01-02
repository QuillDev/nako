# Architecture

Nako is two services. The **proxy** accepts messages and routes them. A **server** instance processes them. Nearly every change belongs in the server, so the proxy can stay up while servers are replaced.

This describes the Blood version in [`blood/`](../blood/PORTING.md). [What is built](#what-is-built) lists the parts that don't work this way yet. New work moves toward this design, not away from it.

```text
Slack, Discord, Portal, webhooks
              |
            proxy              accepts, holds, routes
              |
      server instance          one normally, two during an update
        adapter                platform format <-> common format
        runner                 permission, chat, start, steer, stop, save
        agent                  context, model, tools, reply
```

Replies go from the adapter to Slack and Discord directly. Portal's go back over its own connection. Scheduled jobs start inside the server and go straight to the runner.

## Layers

| Layer | Its job | Not its job |
|---|---|---|
| **Proxy** (`nako-front`) | Hold the platform connections. Acknowledge messages and keep them until a server confirms them. Pick the instance for each one. | Decide what a message means, who may send it or whether to answer. |
| **Adapter**, one per platform | Verify the sender with its platform. Turn what arrived into a common message, and a common reply back into a post. | Decide permissions, start turns or call the model. |
| **Runner**, shared by all | Check what the person may do. Find the chat. Start a turn, or add to a running one. Stop it, and save it at shutdown. | Know any platform's format. |
| **Agent** | Build the context, call the model, run tools and write the reply. | Know how the message arrived, beyond the source it is told. |

### The common message

`Message` in `blood/gateway/runner.blood`:

- `source`: the platform. The agent is told it.
- `chat`: that platform's key for the chat. Only its adapter reads what is inside.
- `sender`: who the adapter verified, never taken from the text.
- `text` and `images`: what was said, with other files saved and named in the text.

It will also cover edits, reactions, stop requests and messages sent during a turn. Those are added as each platform moves onto the runner.

The runner answers with a `RunEnd`: the turn, its chat, an outcome of `success`, `cancelled` or `failure`, and the text to post. The adapter posts it.

### What the runner decides

- Whether the sender may do this, checked again before each model call, tool round and reply.
- Which chat the message belongs to, and whether it starts a turn, joins the running one or waits for it.
- When a turn stops, and what the chat hears if it fails.
- What is saved at shutdown, so the next server can go on.

An owner Portal worker can return findings privately with `spawn_thread(to=..., brief=...)` to the Discord session that started it. The runner verifies the original sender and both handoff chains, then saves hidden, untrusted context for the next model call. It doesn't start a turn or post to Discord.

An owner Portal worker started from Slack returns its final answer or failure by itself, unless it was given a chat to post in. The runner saves it in the database, and the server that runs Slack starts a turn in the original chat once it is free.

The proxy reads only enough of a raw message to know which chat it belongs to, then forwards it unchanged. Adapters sit behind it because they change often, and a change to the proxy interrupts the part that catches messages.

## Restarts

1. The new server starts beside the old one.
2. Once it answers, the proxy sends it all new traffic, and open windows reconnect to it. A message or stop for a turn the old server still runs is passed back to that server.
3. Slack and Discord move next. Background work, which only one instance may do at a time, moves when the old server's running jobs end. Neither holds up new traffic.
4. The old server stops once its turns and jobs are done.

An unconfirmed message goes to the next server. A confirmed one is never sent again, so nothing is answered twice. The proxy holds messages in memory only. If it stops, what it held is lost.

## Adding a behavior

Agree on the layer with the owner before building. State it in the pull request.

- Does it depend on one platform's format or API? Adapter.
- Is it about who may do something, or when a turn starts, joins, stops or resumes? Runner.
- Is it about how a task is solved? Agent.
- Must it keep working while every server is down? Only then, the proxy.

If it seems to need two layers, split it so each does its own part. If a platform needs an exception in the runner or agent, the common format is probably missing something.

## Code and tests

Load what a decision needs, decide in a pure function, then save the result. A decision doesn't read the database partway through.

- Test decisions with plain data, or a mock where the code must call something.
- Trust the database. Test what the app does with rows, not the database itself.
- Keep tests off the network, filesystem and database. Supply realistic responses to the same decisions the live code uses.

Blood skips a pure test when nothing it uses has changed.

## What is built

- The proxy holds Slack and Discord, takes the GitHub and Drive webhooks, and takes Drive comment events off Google's queue. It can also pass the Portal's connections on (`NAKO_BLOOD_FRONT_PORTAL_PORT`), and one made while the server is down waits up to a minute for the next.
- Servers can overlap during updates (`server/handover.blood`). The proxy sends new traffic to the newest server once it answers. Earlier servers finish their own turns and exit. The owner's background commands in Portal chats move to the new server (`server/job_handover.blood`). So does the next thread of an owner's chat that outgrows its thread. An update waits while three earlier servers are still finishing. Only one server runs the home's background jobs at a time.
- On machines set up with `release/systemd-pair`, each update starts a fresh instance with its own loopback listeners. There is no fixed instance count. The installer reuses numbers and removes old releases only after their servers stop. Elsewhere an update still waits for running work and replaces the one server while messages wait in the proxy.
- One runner type holds the running turns of scheduled jobs, Slack, Discord, Drive comments, Portal and members' chats. Each platform keeps its own details beside a turn.
- The runner decides whether a message starts a turn, joins the running one or waits. Only scheduled jobs use the common message and let it start and finish their turns. The others still check permissions, start, finish and save turns in their own code.
- Some decisions still read the database through services that tests replace with plain data.

Next: those steps into the runner. Update this list in the change that finishes each part.
