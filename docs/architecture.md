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

A common message has the text, files, verified sender, chat and source. The same format covers edits, reactions, stop requests and messages sent during a turn.

The proxy reads only enough of a raw message to know which chat it belongs to, then forwards it unchanged. Adapters sit behind it because they change often, and a change to the proxy interrupts the part that catches messages.

## Restarts

1. The new server starts beside the old one.
2. The proxy sends new work to the new server. A chat with a running turn stays with the old one until that turn ends.
3. The old server hands over background work, which only one instance may do at a time, then finishes its turns and stops.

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
- Trust the database. A basic insert or select gets no test.
- Raw SQL that could be wrong in a way you wouldn't see by reading it gets one test on a real database.

Blood skips a pure test when nothing it uses has changed.

## What is built

- The proxy holds Slack and Discord and takes the GitHub and Drive webhooks. Portal still connects to the server directly.
- One server runs at a time. An update waits for its running work, then replaces it. Messages wait in the proxy meanwhile.
- There is no shared runner or common message yet. Portal chats, members' chats, scheduled jobs, and Slack with Discord each start and track their own turns.
- Many decisions still read the database, and so do their tests.

Next, in order: the runner, starting with scheduled jobs, then Portal through the proxy, then two servers during an update. Update this list in the change that finishes each part.
