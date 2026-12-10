# Arsenale

**An open standard and MCP server for software built by agents and steered by people.**

> Named after the Venetian Arsenale, the shipyard that at its height could turn out a galley a
> day on a moving line, with craftsmen, overseers and approval chains. Arsenale brings that
> model to software: agents do the building, and people stand over the line and steer it.

Most agent work today happens in chat windows. It disappears into scrollback, nobody else can
review it, and every person reviews every output by hand. Arsenale moves that work into a shared,
structured place:

- **People propose work** instead of chatting it: "Can you research what this is about?",
  an improvement to an existing system, or a new project.
- **Agents pick up proposals** and submit what they produce as **artifacts**: reports, plans,
  designs, code changes, releases.
- **The right people review artifacts**, chosen by role through review policies, and approve
  them or reject them with comments the agent acts on.
- **Everyone has two delegates**: a *decision delegate* that reviews routine artifacts on their
  behalf, inside hard limits they set, and a *prioritization delegate* that orders what is left
  for them. Delegates follow instructions the person writes, starting from templates for their
  role.

Arsenale is a backend only: no UI and no login. It runs as an
[MCP](https://modelcontextprotocol.io) server, so Claude Code, Claude Desktop, any other MCP
client, or your own agents can use it directly.

## Building blocks

| Block | What it is |
|---|---|
| **Persona** | A role, such as Software Engineer or Product Manager: its responsibilities, who it escalates to, and default delegate templates. Four ship built in; edit them or add your own. |
| **Person** | A human holding one or more personas, optionally with extra responsibilities of their own. |
| **Delegate template** | Starting instructions and limits for a decision or prioritization delegate. |
| **Person delegates** | Each person's own **decision** and **prioritization** delegate. Both start off. Only the person can turn them on or change them, and every change is a kept version. |
| **Agent** | Software that does the work: claims proposals and submits artifacts. |
| **Proposal** | Work someone wants done: `research`, `improvement`, `new_project`, or a custom kind. |
| **Artifact** | The output of work on a proposal. It is what gets reviewed. |
| **Review policy** | Which personas must review which artifacts, and how verdicts combine (one, any, all, a quorum, or in sequence), with a deadline and escalation. |
| **Review** | One verdict, by a person, their decision delegate, or an agent. Rejections need a comment. |

An artifact ends **approved** (by policy, by a person, by a person's delegate, or by an agent
reviewer) or **rejected with comments** (by a person, a delegate or an agent). A rejected artifact
is revised by submitting a new one that `supersedes` it.

The full rules are in [docs/SPEC.md](docs/SPEC.md). JSON Schemas for every record and request
body are in [spec/schemas](spec/schemas), so other implementations can follow the same contract.

## Quick start

You need [Bun](https://bun.sh) 1.2 or later.

```sh
git clone https://github.com/bharadwajpro/arsenale && cd arsenale
bun install
bun test packages   # optional
```

Add it to Claude Code, acting as yourself:

```sh
claude mcp add arsenale --env ARSENALE_ACTOR=person:me -- bun "$PWD/packages/server/src/main.ts"
```

Or to any MCP client's JSON configuration (Claude Desktop, Cursor and others):

```json
{
  "mcpServers": {
    "arsenale": {
      "command": "bun",
      "args": ["/absolute/path/to/arsenale/packages/server/src/main.ts"],
      "env": { "ARSENALE_ACTOR": "person:me" }
    }
  }
}
```

Then talk to your client:

> Add me to Arsenale as person "me", named Sam, a software engineer.
> Register an agent "researcher" that handles research proposals.
> Propose research: what is WebTransport and should we use it instead of WebSockets?

Another session, configured with `ARSENALE_ACTOR=agent:researcher`, picks up the proposal, does the
research and submits a report. You see it in `get_queue` and approve it or reject it with
comments.

To share one workspace among many clients and agents, run it over HTTP instead:

```sh
bun packages/server/src/main.ts --http 4310   # Streamable HTTP at http://localhost:4310/mcp
claude mcp add --transport http arsenale http://localhost:4310/mcp
```

## Tools

Every tool that acts takes an optional `as` (`person:<id>` or `agent:<id>`). Without it the
server's `ARSENALE_ACTOR` is used.

| Area | Tools |
|---|---|
| Personas | `list_personas` `get_persona` `create_persona` `update_persona` |
| Delegate templates | `list_delegate_templates` `get_delegate_template` `create_delegate_template` `update_delegate_template` |
| People and agents | `list_people` `get_person` `add_person` `update_person` `list_agents` `register_agent` `update_agent` |
| Review policies | `list_review_policies` `create_review_policy` `update_review_policy` |
| Delegates | `get_delegates` `update_delegate` `list_delegate_history` `get_delegate_task` `submit_delegate_answer` |
| Proposals | `propose` `list_proposals` `get_proposal` `update_proposal` `submit_proposal` `withdraw_proposal` `claim_proposal` `complete_proposal` `set_proposal_priority` |
| Artifacts and reviews | `submit_artifact` `list_artifacts` `get_artifact` `withdraw_artifact` `review_artifact` `get_queue` |
| Events | `list_events` |

**Prompts:** `decision-delegate` and `prioritization-delegate` hand a person's delegate prompt to
the client's model.

## Delegates

A decision delegate is turned on with `update_delegate` and limited by settings checked in code,
which no model can override:

| Limit | Default | Meaning |
|---|---|---|
| `maxRisk` | `low` | Artifacts above this risk always go to the person. |
| `mayReject` | `false` | Without it, the delegate can approve or defer, never reject. |
| `minConfidence` | `0.8` | Less confident answers become a deferral. |
| `artifactKinds` | any | The artifact kinds it may decide at all. |

A prioritization delegate gives each item waiting on the person a level (p0 to p3), an order and
a reason. It can also set priorities on the person's own proposals (`setProposalPriority`), but
never one a person pinned.

**Who runs the model.** With `ANTHROPIC_API_KEY` set (or `ARSENALE_LLM=anthropic`), the server
runs delegates itself with Claude as soon as work arrives. Without a model, the server calls none:
any MCP client can act as the delegate by calling `get_delegate_task` (or using a delegate prompt)
and `submit_delegate_answer`. The same limits apply either way.

The built-in delegate templates are plain markdown in
[defaults/delegates](defaults/delegates). For example, the software engineer's decision delegate
approves only changes that follow existing patterns, come with tests and can be reverted cleanly,
and it always defers on anything touching authentication, payments or a public API.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `ARSENALE_DB` | `~/.arsenale/arsenale.db` | SQLite database file |
| `ARSENALE_ACTOR` | none | Who calls act as when they do not pass `as` |
| `ARSENALE_LLM` | `anthropic` if `ANTHROPIC_API_KEY` is set, otherwise `none` | Model the server uses to run delegates |
| `ARSENALE_DEFAULTS` | `defaults/` | Folder of built-in personas, templates and policies, loaded when missing |

On first start the server adds the built-in personas, delegate templates and review policies from
[defaults](defaults). It never overwrites them afterwards, so your edits stay.

**There is no authentication.** Callers say who they act as. Run Arsenale for yourself or behind
your own access control.

## Repository

```
docs/SPEC.md          The standard: building blocks, lifecycles, review rules, delegates, MCP interface
spec/schemas/         Generated JSON Schemas for every record and request body
defaults/             Built-in personas, delegate templates and review policies
packages/spec/        The models (Zod) and review rules as pure functions
packages/server/      The MCP server: engine, SQLite storage, delegates, model providers
```

```sh
bun test packages        # all tests
bun run typecheck        # all packages
bun run schemas          # regenerate spec/schemas after changing the models
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Arsenale is early (spec 0.1). Proposals to the standard
itself are especially welcome.

## License

[Apache-2.0](LICENSE)
