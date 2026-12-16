# Projects

A project is a small file that lists where the things for one piece of
work live: a source folder, a few notes, a Drive link, a path on another
machine. Pin a project to a chat session and the agent sees that list in
every turn, so you do not have to say "look here" again.

## What you get

- **One list per piece of work.** Local folders, notes, URLs and paths
  on remote machines sit side by side in one file.
- **The agent knows what matters.** The pinned project's list is part of
  the system prompt of that session.
- **A working directory per session.** A project can name a folder.
  Relative paths and shell commands of the session then run there.
- **The agent keeps the files, or you do.** You describe the project in
  the chat and the agent creates and updates the file with its project
  tools, or you edit it in the Projects window of the web client.
- **A board per project.** Cards on it are tasks an agent works on to
  your specification, by itself, through coding agents in tmux or
  through a builder, and hands in for your review.
- **Your todos on the same board.** A card can be yours instead of an
  agent's, with a checklist that passes it between you and agents, a
  due date with reminders, tags and a star. **All cards** shows what
  waits for you across every project. See
  [Cards as todos](#cards-as-todos).
- **Nothing moves.** A project only points. Your files stay where they
  are, and the agent opens them with its normal tools.

Projects are off by default.

## Set it up

Add a `projects:` block to `~/.somora/config.yaml`:

```yaml
projects:
  enabled: true
  entities:
    - slug: privat
      label: Privat
    - slug: acme
      label: acme GmbH
```

Restart somora:

```bash
somora server restart
```

On Linux `systemctl --user restart somora` does the same. Then tell the
agent about a project:

```
Make a new project Home cinema under Privat. The source code is in
~/code/home-cinema, the setup notes are in my vault under
Privat/Home cinema/Setup.md. Pin it.
```

The agent checks the entity with `entity_list`, creates the file with
`project_create` and pins it with `project_focus`. From the next turn on
it knows the list.

> **Note:** While `projects.enabled` is `false` or the block is missing,
> the feature is invisible: no slash commands, no chip in the chat
> header, no Project column in the Sessions window, no project tools,
> and every project route answers `503`.

## Entities

Every project belongs to exactly one entity, for example "Privat" or
"acme". You define the entities in `config.yaml`. Agents cannot add one.

The fixed list protects against misheard names. When dictation turns
"acme" into something else, the agent looks at `entity_list` and picks
the closest match. If it tries the wrong slug anyway, `project_create`
refuses with `unknown entity '<slug>' — available: privat, acme` and the
agent tries again.

With `enabled: true` and an empty `entities` list, no project can be
created. Entities are also a filter: `project_list` with
`entity: "privat"` returns only those projects.

## The project file

One file per project, `~/.somora/projects/<slug>.md`. The slug is
lowercase and matches `[a-z0-9_-]+`. The file is YAML frontmatter with
an empty body:

```yaml
---
slug: home-cinema
name: Home cinema
entity: privat
description: Receiver, beamer, acoustic treatment in the living room
color: "#4f46e5"
tags:
  - hardware
  - wip
created: 2026-04-15T10:23:00Z
updated: 2026-05-13T09:42:00Z
expires: null
archived: false
workdir: ~/code/home-cinema
cardDefaults:
  agent: ada
  model: astra
  mode: tmux
  tool: opencode
  toolModel: deepseek/deepseek-v4-flash
  instructions: Run the tests before handing in.
paths:
  - ref: ~/code/home-cinema/
    label: Sourcecode
  - ref: ~/Documents/somora-vault/Privat/Home cinema/Setup.md
    label: Setup notes
  - ref: https://drive.google.com/drive/folders/xyz
    label: Drive folder
  - ref: gpu-box:/home/me/avr-logs/
    label: AVR logs
---
```

The files are readable and fit under version control. You rarely edit
them by hand, because the agent maintains them. Notes about a project
belong in a separate Markdown file that the project points to.

## Pointers

Each entry under `paths` is a `ref` and an optional `label`. The kind of
pointer is read from the shape of the `ref`. No type is stored.

| Shape of `ref` | Kind | The agent opens it with |
|---|---|---|
| `~/...` or `/...` | `local` | `file_read`, `file_list`, `file_search` |
| `<scheme>://...` such as `https://` or `gdrive://` | `url` | `web_fetch`, browser tools, a Drive skill if installed |
| `<resource-slug>:/...` | `resource` | `file_read` or `exec` with `target: "<resource-slug>"` |

A `ref` of any other shape is refused. For a `resource` pointer the part
before `:/` must be a slug under `resources` in `config.yaml`, otherwise
the write is refused with the list of known resources. Local paths and
URLs are not checked for existence, so a pointer may name a file that
does not exist yet.

A pointer without a label is shown with a derived one: the file or
folder name, or the host of a URL.

## Working directory

A project may name its working directory, usually the repository:

```yaml
workdir: ~/code/weather-station
```

The path must be absolute or start with `~/`. Pinning such a project
makes the folder the session's working directory:

- Relative paths in `file_read`, `file_write`, `file_patch`,
  `file_search`, `file_list` and `analyze_file`, and in image or video
  references, resolve there instead of the agent's workspace.
- `exec` runs there unless the call names a `cwd`.
- A builder agent shows the folder in its environment block and keeps
  its plan file there.
- Sub-agents spawned from the session inherit the pin and the folder.

A folder that does not exist yet is created when the project is pinned,
so you can name a new repository before its first file exists. Clearing
the pin restores the agent's workspace. Set the folder with
`project_create`, or with `project_update` and `set_field` on `workdir`.

> **Note:** A builder session keeps its pin while a turn runs there.
> Unpinning or switching is refused until the turn is over.

## Card defaults

`cardDefaults` says who works on a card of this project and how, when
the card itself does not say:

| Field | Meaning |
|---|---|
| `agent` | The responsible agent. |
| `model` | Its model: an alias or `provider/id`. Empty means the agent's own. |
| `mode` | `self`: the agent works itself. `tmux`: it drives a coding agent in tmux. `builder`: it hands the order to a builder agent. |
| `tool`, `toolModel` | With `tmux`: the coding agent (`opencode`, `codex`, `claude`, `pi`, …) and the model inside it, named as that coding agent names it. |
| `builder` | With `builder`: the builder agent. |
| `instructions` | Free text for every card of the project, for example "run the tests before handing in". A card's own instructions come after it and take precedence. |

Every field is optional. A write is refused when the agent or builder
does not exist, the builder is not of kind `builder`, the model is not
configured or the tool is not a coding agent somora knows.

## The board

The board, its card view and the card notices are in the web client's
**Projects** window on the desktop. The mobile app and the TUI show no
board; there you ask an agent (`card_list`, `card_get`, `card_start`).

Every project has a board with five columns:

| Column | Meaning |
|---|---|
| **Ideas** | Collected, not decided. Cards an agent creates land here. |
| **Ready** | Decided. Starts by itself when its agent is free, in the order of the column. A card you hold waits here for you. |
| **In progress** | Started: its agent works on it in a session of its own. Or you work on a card you hold. |
| **Review** | Handed in by the agent. Waits for you. |
| **Done** | Accepted by you. Only you put a card here. |

### A card

A card is named by the project's prefix and a number, for example
`HC-12` for the twelfth card of *Home cinema*. The prefix is suggested
from the name when the first card is made (`HC`), can be set before
that in the Projects window or with `set_card_prefix`, and is fixed
from then on. Two projects cannot share a prefix.

| Field | Meaning |
|---|---|
| Title, description | The task. The description is Markdown. |
| Execution | Agent, model, mode (`self`, `tmux`, `builder`), coding agent and its model, builder. Empty fields take the project's [card defaults](#card-defaults). |
| Working instructions | Free text, for example "as many tmux sessions with DeepSeek as you like, all on xhigh; for debugging you may use Codex with Astra". It takes precedence over the execution fields. The project's own instructions come first. |
| Done when | When the card counts as done. |
| Owner, checklist, tags, due date, star | Optional. They make a card a todo, yours or an agent's. See [Cards as todos](#cards-as-todos). |

### Working a card

1. **Start.** Three ways:
   - Put the card into *Ready*. somora starts it as soon as its agent
     is free in the project's working folder (see below).
   - Press **Start** on the card.
   - Tell an agent in a chat: "do HC-12". It calls `card_start`, and
     that chat is told when the card is handed in.

   The card moves to *In progress*, and the card's agent gets a session
   of its own, `card-hc-12`. The project is pinned there, so its
   working folder applies, and the card's model is set.
2. **Work.** The card's agent gets the order: title, execution, working
   instructions, done-when and description. It sets a plan with
   `card_plan`, reports with `card_note` and ends with `card_submit`:
   a summary, the evidence (commits, changed files, test results) and
   what of "done when" is met.
3. **Review.** The card moves to *Review*. The inbox gets "HC-12 ready
   for review", and the chat that started it is told. Open the card:
   **Mark done**, or **Send back with notes**.
4. **Next round.** A card sent back goes to *Ready* with your notes and
   starts again by itself. Round 2 continues in the same card session,
   with your notes at the top of the order. If the card's agent changed in
   between, the new agent gets a session of its own and the card's
   history; an agent that comes back gets what the others did since.
   If a turn fails, the card shows why.

### One card per agent and folder

An agent works on one card per working folder at a time, and on cards
in different folders at once. The folder is the project's working
folder as a real path, so two projects on the same folder share it; a
project without one counts as its own folder.

- The next card in *Ready* starts when the agent hands in the one it
  works on. Within a project the column's order decides; between two
  projects on one folder, the card that has waited longer.
- **Start** or "do HC-12" while the agent is busy there puts the card at
  the top of *Ready*, as "queued behind HC-11". It starts next.
- A card whose model somora has marked unavailable waits in *Ready*
  until the mark runs out (`fallback.retryUnavailableMinutes`), then
  starts.
- The first card in *Ready* that waits for its model keeps its place:
  later cards of the same agent and folder show "queued behind" it.
- A start from *Ready* that is refused, for example a builder card
  without a builder, stays in *Ready* with the reason and a notice. It
  is not tried again until you change or move the card, or press
  **Start** on it.

### What a card shows

A card shows its state as a badge, worked out by the server each time:

| State | Column | Meaning |
|---|---|---|
| waiting for you | *Ready* | You hold the card. It does not start by itself. |
| you're on it | *In progress* | You took the card yourself. No agent works on it. |
| queued behind HC-11 | *Ready* | Its agent finishes HC-11 in the same folder first. |
| waiting for astra until 16:40 | *Ready* | Its model is marked unavailable. |
| running 12 min | *In progress* | A turn runs in the card session. |
| needs you | *In progress* | A question waits for your answer in the card session, a tmux session the card's agent started waits for an approval, or a builder or helper it handed work to asks you something in its own session. After a minute it is also a notice. |
| waiting for tmux build-1 | *In progress* | The agent waits for tmux sessions or a builder it started. It is woken when they finish. |
| idle | *In progress* | Nothing runs, nothing is waited for. |
| stuck | *In progress* | See below. |
| error | either | The reason: a refused start, a failed turn, a lost session. |

The **Needs me** filter shows cards in *Review* and cards that are
"needs you", "stuck" or "error". **Mine** shows the cards you hold,
except those in *Done*.

### When the agent stops without handing in

A turn in the card session that ends without `card_submit`, while the
agent waits for nothing it started, gets one reminder: hand in, or say
with `card_note` what is missing. If the next turn also ends without a
hand-in, the card is **stuck**, with the agent's last note as the
reason and a notice in the inbox.

A note from you starts over: the agent reads it, and the next end
without a hand-in gets a reminder again. A turn you stop yourself is
left alone.

### After a restart

When somora starts, every card *In progress* is checked:

- A round whose turn the restart cut goes on: the card session gets
  "somora restarted, carry on", and the history says `resumed`.
- A round whose order never reached its session is sent again, with
  the card as it is now: a change made in between goes with it.
- A card whose session is gone (deleted or archived) shows an error
  with a notice. Move it back to *Ready* to start it again.

A card in progress counts as asked for: the first two happen with the
default `server.resumeAfterRestart: requested` too. `off` holds them
back, and so does the guard against a session that keeps restarting
somora. A card held back shows an error with the reason instead.

### tmux sessions and handed-out work

The card view lists what the card's agent started:

- **tmux sessions** created from the card session, with their coding
  agent and what they do: working, done, waiting for an approval (with
  the rule that saw it), ended. **Open tmux** in the card's header
  opens the one waiting for an approval, else the newest; **Open** on a
  row opens that one. Sessions on an SSH resource are listed without
  a button.
- **Handed to**: work given to a builder or another agent, with its
  state (queued, working, asks a question, reported back) and **Open
  session** for the session it runs in.

The tmux window names the card a session belongs to ("from ada · card
HC-12").

### What ran

On hand-in somora adds **Used** to the history, from the card session's
own record: turns and their duration, the models per turn, tokens, the
tmux sessions created with their coding agent and model, and the work
handed to builders or helpers. You see it beside the agent's plan and
summary, so a difference from the working instructions shows.

### What the server enforces

- An agent creates cards in *Ideas* only, also a todo for you.
- An agent moves a card only to *In progress*, by starting it, and to
  *Review*, by handing it in. A hand-in with checklist items for
  someone else still open sends the card back to *Ready* for the next
  holder instead ([the relay](#the-checklist-and-the-relay)). Moving
  to *Ready* and *Done* and sending back are yours.
- Nobody drags a card into *In progress*: it gets there by being
  started, with its session. The one exception is a card you hold
  right now: you may move it there yourself ("I am working on it"). No
  agent starts and no session is made; if an agent comes to hold it,
  it goes back to *Ready* and starts from there.
- Your tick of a card's last open checklist item moves it to *Review*
  ([ticking](#ticking-items)).
- Only the card's agent in its running round can plan it, tick items
  and hand it in.
- An agent changes a card's title, description, due date, tags and
  checklist with `card_update`, nothing else
  ([agents and todos](#agents-and-todos)).
- A card is started once: a second start answers `409`, and so does a
  new start while a turn of its previous round still runs. A card you
  hold is not started: **Start** and `card_start` answer `409`.
- A card in *Ready* needs an agent, on the card or as the project's
  default, or must be held by you. Moving it there without either
  answers `400`.
- A started card keeps what it was started with. Edit it while it runs
  and the card shows "changed since start"; add a note to tell the
  agent, which sends it into the card session. The next round uses the
  new version.
- A note on a card that waits (in *Ideas*, *Ready* or *Review*) goes
  into the order of its next start.
- A card in progress cannot be archived. Cards are archived, never
  deleted.

Every change goes into the card's history, which only grows. The card
view shows it by round.

## Cards as todos

A card can also be your todo, or a piece of work that passes between
you and agents. Nothing changes for a card that does not use these
fields.

### Yours or an agent's

A card's **owner** is you or an agent. In the card view the owner is
**You**, the project's default agent, or an agent you pick. In the
card file and the API you are `owner: {person: true}`; an agent owner
is the card's `execution.agent`.

A card you create is yours when it names no agent and its project has
no default agent. The server decides this, so every client gets the
same. A card you own names no agent: put agents on the checklist items
they do.

A card you hold in *Ready* never starts by itself. It shows "waiting
for you".

### The checklist and the relay

A checklist is a list of items. Each item belongs to someone: you, an
agent, or, without an assignee, the card's owner. The card is passed
along the open items:

- **The first open item decides who holds the card.** With no open
  items, or no checklist, the owner holds it.
- **An agent holds it:** in *Ready* it starts by itself, for that
  agent. An agent that is not the card's owner works its items itself,
  with its own model; the card's coding agent and builder belong to
  the owner. The working instructions and "done when" apply to both.
- **The agent hands in** with `card_submit`. When the next open item
  is someone else's, the card goes back to *Ready* instead of
  *Review*, and the history says "passed on to …". When it is yours,
  you get the notice "HC-12 is yours now" with your open items, and
  the card shows "waiting for you". When it is another agent's, that
  agent starts by itself. With no items left open, the card goes to
  *Review* as always.

The agent gets the checklist in its order: every item, whose it is,
its own marked. It works only its items, ticks them with `card_check`,
then hands in.

### Ticking items

- **You** tick or untick any item, in any column.
- **An agent** ticks only on the card it works on, in its running
  round: its own items freely, your items only with a note saying why
  ("you told me it is done"), recorded on the card. Other agents'
  items not at all.
- **Your tick of the last open item** sends the card to *Review*, as
  your move, from *Ideas*, *Ready* or *In progress* when you work on
  it. Not while an agent's round runs on the card: its hand-in
  decides. Then you move it to *Done*. Unticking never moves a card,
  and neither does an agent ticking your item.
- When you tick your items and the next open one is an agent's, that
  agent starts the card from *Ready*.

Ticking is not a change to the card: it does not show "changed since
start". Rewording or reassigning an item does.

### Working on it yourself

You may take a card you hold into *In progress*: drag it there, or
press **I'm on it** in the card view. No agent starts and no session
is made. The card shows "you're on it", and the card view offers
**Move to Review**, **Mark done** and **Back to Ready**.

If an agent comes to hold the card while you work on it, because you
ticked your last item before an agent's, or an edit changed the owner
or the checklist, the card goes back to *Ready* and the agent starts
it from there.

### Tags, due date and star

| Field | Meaning |
|---|---|
| Tags | Free words, for example `tax` or `home`. At most 20 per card, each at most 40 characters, no commas. |
| Due date | A date, or a date and a time, in the server's local time. A date without a time counts at `projects.cards.dueTime`, `09:00` by default. |
| Warn earlier | An early warning before the due date. The card view offers 1 hour, 3 hours, 1 day (the default), 2 days or 1 week. Over the API any lead time like `30m`, `3h`, `1d` or `2w`. |
| Star | A starred card always shows in **All cards**. |

The card's front shows who holds it ("You" or the agent), the due date
(red when overdue, amber when due today), its tags, the star and the
checklist progress, for example `2/3`.

A project's **Overview** tab has the checkbox **Show this project's
cards in All cards**: every live card of that project then shows there.

### All cards

**All cards** is the first entry in the Projects window's list, above
the projects. It shows the board's columns with the cards of every
project, each with a chip in its project's color.

| Control | What it does |
|---|---|
| **Default** | What concerns you: the cards you hold (except in *Done*), every card in *Review*, cards that need you, are stuck or show an error, starred cards, and every live card of a project with **Show this project's cards in All cards**. |
| **Everything** | Every live card of every project. |
| Filters | Holder (**You** or an agent), project, tag, due date (**Overdue**, **Today**, **This week**: today and the six days after). **Clear filters** resets them. |
| **Ideas**, **Done** | Show those columns. Both are hidden on a first visit. |
| Drag | Moves a card to another column, with the same rules as on its board. It goes to the end of that column in its own project. Within a column nothing moves: a column mixes projects, and the order belongs to each project. |
| **New card** | A title, the project and the column (*Ideas* or *Ready*). **Add** or Enter creates it and opens it; Escape cancels. The project starts at the one you used here last, else the first project shown in All cards. A new card in a project without a default agent is yours. |

The scope, the filters, the column toggles and the last project and
column for a new card are remembered in this browser. Clicking a card
opens the same card view as on its board.

### Reminders

A card with a due date gets reminders until it is *Done*:

- an **early warning** at the due time minus the lead time, when
  **Warn earlier** is set;
- a **due reminder** at the due time.

Each fires once per due time. The history records it, so a restart
does not repeat it. Changing the due date arms both again. somora
checks every 30 seconds. A reminder missed while somora was down
fires late, on the first check after the start; a missed warning is
dropped when the due time has passed too.

Each reminder is an inbox notice, one per card: the due reminder
replaces the warning.

| Reminder | Notice title |
|---|---|
| Early warning | `HC-12 is due in 1 day` |
| Due | `HC-12 is due today 09:00` |
| Due, fired late on a later day | `HC-12 was due Dec 19 09:00` |

The text names the card, who holds it and the open items:
`"Send the documents" — held by the person. Open: Sign the form (the person).`

With `projects.cards.notify` set (see [Settings](#settings)), each
reminder also goes as a message into that agent's session. The agent
decides how to tell you, for example by mail:

```
[card HC-12] Due today 09:00: "Send the documents". Held by: the person. Open items: Sign the form (the person).
```

An early warning reads `Due in 1 day (Dec 19 09:00)`. When the agent
does not exist, the server log shows `cards.notify_agent_missing` and
only the inbox notice goes up.

### Notices

Besides the board's notices, cards as todos raise these, one per card
each:

| Notice | Raised when | Goes away when |
|---|---|---|
| "HC-12 is yours now" | An agent hands in and the next open item is yours. | The card moves, is started, an agent comes to hold it, or is archived. |
| "HC-12 is due …" | An early warning or a due reminder fires. | The card moves to *Done* or is archived, or its due date changes or is removed. Other moves leave it. |
| "New todo for you: …" | An agent creates a card that is yours or has an open item for you, or its `card_update` makes a card yours that was not. Once per card. | You move, edit, tick or archive the card. Opening it does not count. |
| "HC-12 changed by ada: due, checklist" | An agent's `card_update` changes a card you own, or one you hold before or after the change. A later change updates the same notice; it lists every agent and field since you last dealt with the card. | As "New todo for you". |

In the inbox API these are `card:yours:…`, `card:due:…`, `card:new:…`
and `card:changed:…` ([API](api.md#get-inbox)).

### Agents and todos

Agents reach all of this through the card tools:

- **`card_create`** takes `owner` (`"person"` or an agent), a
  `checklist` (items with `text` and an optional `assignee`), `tags`
  and `due`. The card lands in *Ideas*, also when it is yours, and you
  get "New todo for you". With `projects.cards.notify.on` naming
  `new_person_card`, the notify agent gets
  `[card HC-12] New todo for the person in Home cinema: "…". Created by ada.`

- **`card_update`** changes a card when the todo changed: title,
  description, due date (`null` removes it), tags and the checklist.
  The checklist is sent whole: kept items with their id, new items
  without, an item left out is removed. What is ticked stays.

  - It cannot move a card or change the owner, the execution, the
    working instructions, done-when, the star, archiving or what is
    ticked. Such a field answers with an error that names it.

  - It is refused on a card in *Done* or archived, and while another
    agent's round runs on the card. The agent whose round runs may
    change it, and so may any agent while you work on the card
    yourself.

  - It follows the relay: when an agent comes to hold a card you work
    on, the card goes back to *Ready*.

  - You get "… changed by …" when the card is yours or you hold it.

- **`card_check`** ticks an item, as [above](#ticking-items).

- **`card_list`** without a project lists cards across projects, as
  **All cards** does, with `scope`, `holder`, `tag`, `due` and
  `column`.

## Pinning a project

A session has at most one pinned project. The pin is stored in the
session's meta file (`<session>.meta.json`, fields `projectSlug` and
`projectLinkedAt`). It survives restarts and model switches.

| How | Where | To clear |
|---|---|---|
| `/projekt <slug>` or `/project <slug>` | TUI and web | `/projekt unlink` |
| Click the folder button or the chip | Web chat header | **Unlink** in the popover |
| The agent calls `project_focus` | During a turn | `project_focus` with `slug: null` |

What happens on a pin:

1. The session's meta file gets the slug and the time.
2. A `project_switched` event is written to the session log, with the
   old slug, the new slug and who switched (`tool` or `slash_command`).
3. From the next turn on, the project is part of the system prompt.

Pinning the project that is already pinned does nothing.

### What the agent sees

```
## Active Project: Home cinema

**Entity:** privat
**Description:** Receiver, beamer, acoustic treatment in the living room
**Tags:** hardware, wip

**Pointers:**
- `[local]` ~/code/home-cinema/ — Sourcecode
- `[local]` ~/Documents/somora-vault/Privat/Home cinema/Setup.md — Setup notes
- `[url]` https://drive.google.com/drive/folders/xyz — Drive folder
- `[resource]` gpu-box:/home/me/avr-logs/ — AVR logs

When the user asks about this project, treat the pointers above as the
canonical list of relevant resources. Use your standard tools (file_read
for [local], web_fetch / browser tools for [url], resource tools for
[resource]) to access them on demand — do not assume their contents from
memory.
```

An `**Expires:**` line appears when the project has an expiry, and an
`**⚠ Archived:**` line when it was archived after the pin.

### Prompt cache

The project block is the last part of the system prompt, after the
persona, the skills and the session block. A project switch therefore
leaves everything before it cached. Recalled memory changes every turn
and travels with the message, not in the system prompt.

On the `codex-cli` engine a resumed thread also gets the block in front
of the user message, so the model sees a new pin at once.

## Changing a project

Ask the agent: "Add `~/research/atmos-comparison.md` to the Home cinema
project." It calls `project_update` with one `add_path` operation.

`project_update` takes a list of operations and applies all of them or
none:

```json
{
  "slug": "home-cinema",
  "ops": [
    { "op": "add_path", "ref": "~/research/atmos.md", "label": "Atmos notes" },
    { "op": "set_field", "field": "description", "value": "Updated wording" },
    { "op": "set_tags", "tags": ["hardware", "wip", "avr"] }
  ]
}
```

| `op` | Fields | Effect |
|---|---|---|
| `set_field` | `field`, `value` | Sets `name`, `description`, `color`, `expires` or `workdir`. `value: null` clears the field. `name` cannot be cleared. `showInOverview` takes `true` or `false`. |
| `set_entity` | `entity` | Moves the project to another configured entity. |
| `add_path` | `ref`, `label` (optional) | Adds a pointer. Refused when the `ref` is already listed. |
| `remove_path` | `ref` | Removes the pointer with exactly this `ref`. |
| `set_path_label` | `ref`, `label` | Sets the label of a pointer. `null` removes it. |
| `move_path` | `ref`, `index` | Moves a pointer to position `index`, `0` being the first. |
| `set_tags` | `tags` | Replaces all tags. |
| `set_card_defaults` | `defaults` | Replaces the [card defaults](#card-defaults). `null` clears them. |
| `set_card_prefix` | `prefix` | Sets the prefix of the card ids. Refused once the project has cards, or when another project has it. |
| `archive` | `reason` (optional) | Archives the project. |
| `unarchive` | none | Restores it. |

The slug cannot be changed, because sessions refer to it. To change it,
delete the file and create the project again. Sessions that had it
pinned lose the project context.

## Archiving and deleting

A project you no longer use is archived, not deleted. An archived
project:

- is left out of `project_list`, the web switcher and the slash command
  suggestions, unless `includeArchived: true` is passed,
- still answers `project_get` by slug,
- stays pinned where it was pinned, marked with ⚠ in the TUI chip and
  the Sessions window.

No tool deletes a project, so an agent cannot wipe the list that ties a
session to your work. To delete one, remove the file yourself:
`rm ~/.somora/projects/<slug>.md`.

## In the clients

### TUI

| Command or element | What it does |
|---|---|
| `/projekt <slug>`, `/project <slug>` | Pins a project. |
| `/projekt unlink` (also `off`, `clear`, `-`) | Clears the pin. |
| `/projekt` | Shows the pinned project: entity, description, tags, pointers. |
| `/projects` | Lists all projects with entity, number of paths and tags. |
| Chip in the header | `📁 <name>` while a project is pinned, with ⚠ if it is archived. |
| `/sessions` | Rows of sessions with a pin end in `📁 <slug>`. |

### Web

| Element | What it does |
|---|---|
| Folder button in the chat header | Shown while nothing is pinned. Opens the switcher. |
| Chip in the chat header | The project's name in its color. Opens the switcher. |
| Switcher | Projects grouped by entity, a search box, and **Unlink** for the pinned one. |
| `/projekt`, `/project` in the slash popup | Suggests `unlink` first, then the projects. |
| Project column in the Sessions window | The pinned project per session, in its color. |
| **Projects** window (desktop tile and start menu) | Every project, filtered by entity and text, archived ones on request. **Overview**: edit name, entity, description, working folder, color, tags, pointers (add, label, reorder, remove), card prefix and card defaults, **Show this project's cards in All cards**; **New project**; **Archive** and **Restore**; the sessions the project is pinned to, each with **open**. **Board**: the five columns; drag cards between them, **+** in *Ideas* and *Ready* for a new card, the state, holder, due date, tags, star and checklist progress on each card, filters **Needs me**, **Mine** and per agent. **All cards** above the projects: the cards across every project ([All cards](#all-cards)). |
| Card view (click a card) | Title, state with its reason, owner and holder, execution, working instructions in a frame of their own, done-when, description, the checklist (add, reword, reorder, assignee per item, tick), tags, due date with an optional time and **Warn earlier**, the star; **Start** in *Ideas* and *Ready*, **I'm on it** on a card you hold, **Mark done** and **Send back with notes** in *Review*, **Move to Ready** in *Ideas*, **Back to Ready** in *In progress* (it starts again once its agent is free; a running turn is not stopped), **Move to Review** and **Mark done** while you work on a card, **Open session** once started, **Open tmux** while a tmux session of the card is there, **Archive**; the card's tmux sessions and the work it handed out; notes and the history by round, with **Used** on each hand-in. The board follows changes live. |
| Inbox notices | "HC-12 ready for review", "HC-12 is stuck", "HC-12 needs you", "HC-12 cannot start", "HC-12: a turn failed", "HC-12 was not resumed", "HC-12 lost its session", and for todos "HC-12 is yours now", "HC-12 is due …", "New todo for you: …", "HC-12 changed by …". **Open card** shows the card on its board. Each goes away when the card moves on; for the todo notices see [Notices](#notices). |

The chip updates right away on every client when a pin is set or cleared
by a command, the switcher or a route. A pin the agent sets with
`project_focus` shows up when its turn ends.

Changes in the Projects window are saved with **Save**, as one list of
operations: the server checks all of them and writes nothing when one
is refused, and the window shows its reason. The mobile app has no
project controls.

## What projects do not do

- **No nesting.** Entities and projects are flat. Use tags to group
  across entities.
- **No expiry job.** `expires` is information for you and the agent.
  Nothing archives a project when the date passes.
- **No rename.** The slug is fixed, because sessions refer to it.
- **No Drive client.** A Drive link is a plain `url` pointer. The agent
  needs a skill or the browser to open it.
- **No parallel cards in one repository.** A card works in the
  project's working folder; there are no per-card git worktrees.

## Settings

```yaml
projects:
  enabled: false
  entities: []
  cards:
    dueTime: "09:00"
    # notify:
    #   agent: <your-agent>
    #   session: main
    #   on: [due, new_person_card]
```

| Setting | Default | Meaning |
|---|---|---|
| `projects.enabled` | `false` | Master switch for tools, commands, routes and UI. |
| `projects.entities` | `[]` | The entities a project may belong to. |
| `projects.entities[].slug` | none | Identifier, `[a-z0-9_-]+`. Stored in each project as `entity`. |
| `projects.entities[].label` | none | Display name. |
| `projects.cards.dueTime` | `"09:00"` | The time a due date without one counts at, `HH:MM` in the server's local time. Reminders, the due badges and the due filters use it. |
| `projects.cards.notify` | none | Also send [reminders](#reminders) as a message into an agent session. Without it they reach only the inbox. |
| `projects.cards.notify.agent` | none | The agent that gets the message. Required in `notify`. |
| `projects.cards.notify.session` | `main` | That agent's session. |
| `projects.cards.notify.on` | `[due]` | `due`: early warnings and due reminders. `new_person_card`: an agent made a todo for you. |

A misspelt key under `projects.cards` is an error in `config.yaml`.

In scripts and tool errors the list is named `config.projects.entities`.

## File fields

| Field | Required | Type | Notes |
|---|---|---|---|
| `slug` | yes | string | `[a-z0-9_-]+`, same as the file name. |
| `name` | yes | string | Display name. |
| `entity` | yes | string | One of the configured entity slugs. |
| `description` | no | string | Free text. |
| `color` | no | string | CSS color, for example `#4f46e5`. |
| `tags` | no | string[] | Free words. Default `[]`. |
| `created` | yes | ISO timestamp | Set on creation. |
| `updated` | yes | ISO timestamp | Set on every update. |
| `expires` | no | ISO date or `null` | Information only. |
| `archived` | no | boolean | Default `false`. |
| `archivedAt` | no | ISO timestamp | Set by `archive`. |
| `archiveReason` | no | string | Set by `archive` when a reason is given. |
| `paths` | no | list of `{ref, label?}` | The pointers. Default `[]`. |
| `workdir` | no | string | Working directory, absolute or `~/...`. |
| `cardDefaults` | no | object | See [Card defaults](#card-defaults). |
| `cardPrefix` | no | string | The `HC` in card ids like `HC-12`. |
| `showInOverview` | no | boolean | Every live card of the project shows in **All cards**. Set with `set_field`. |

Cards live next to the projects, two files each:

```
~/.somora/projects/cards/<slug>/HC-12.md      the card: fields + description
~/.somora/projects/cards/<slug>/HC-12.jsonl   its history, append-only
```

The todo fields of a card, all optional:

```yaml
owner:
  person: true
checklist:
  - id: c1
    text: Collect the receipts
    assignee:
      agent: ada
    done:
      at: 2026-12-18T10:12:00.000Z
      by: ada
  - id: c2
    text: Sign the form
    assignee:
      person: true
tags:
  - tax
due:
  at: 2026-12-20
  warn:
    before: 1d
starred: true
```

| Field | Notes |
|---|---|
| `owner` | `{person: true}` for your card. An agent owner is kept in `execution.agent`. |
| `checklist[]` | `id` (`c1`, `c2` …, stable across edits), `text`, `assignee` (`{person: true}` or `{agent}`; absent = the owner), `done` (`at`, `by`, and `note` when an agent ticked your item). At most 100 items. |
| `tags` | Free words. |
| `due` | `at`: `2026-12-20` or `2026-12-20T14:00`. `warn.before`: a lead time, a number and `m`, `h`, `d` or `w`. |
| `starred` | `true` or absent. |

## Tools

The project tools belong to the `projects` toolset, the card tools to
`cards`. All exist only while the feature is enabled.

| Tool | Parameters | What it does |
|---|---|---|
| `entity_list` | none | Returns the configured entities. |
| `project_list` | `entity`, `tag`, `includeArchived` | Lists projects with their fields and the number of paths, not the paths. |
| `project_get` | `slug` | Returns one project in full. |
| `project_create` | `slug`, `name`, `entity`, optional `description`, `color`, `tags`, `expires`, `paths`, `workdir` | Creates the file. Refused when the slug exists or the entity is unknown. |
| `project_update` | `slug`, `ops` | Applies the operations above. |
| `project_focus` | `slug` or `null` | Pins a project to the current session, or clears the pin. |
| `card_list` | optional `project`, `column`, `agent`, `scope`, `holder`, `tag`, `due` | With `project`: the cards of that board. Without: the cards across projects, as **All cards** shows them (`scope` `default` or `all`). Each with its owner, holder, checklist progress, tags, due date and star where set. |
| `card_get` | `card` | One card with its history, checklist and todo fields. |
| `card_create` | `project`, `title`, optional `description`, `execution`, `instructions`, `doneWhen`, `owner`, `checklist`, `tags`, `due` | A new card, always in *Ideas*. `owner: "person"` makes it your todo. |
| `card_update` | `card`, optional `title`, `description`, `due`, `tags`, `checklist` | Changes those fields of a card ([agents and todos](#agents-and-todos)). |
| `card_start` | `card` | Starts the card in its own session. For when you ask for it. Queues it at the top of *Ready* while its agent works on another card in the same folder. |
| `card_plan` | `card`, `items` | The card agent's plan; replaces the previous one. |
| `card_note` | `card`, `text` | A note in the card's history. |
| `card_check` | `card`, `item`, optional `done`, `note` | Ticks a checklist item (`done: false` unticks). Your item only with a `note`. |
| `card_submit` | `card`, `summary`, optional `evidence`, `doneWhenMet` | Hands the card in: it moves to *Review*, or back to *Ready* for the next holder when items for someone else are open. |

A builder gets `card_get`, `card_plan`, `card_note`, `card_check`,
`card_update` and `card_submit` in its short list, so it can be a
card's own agent.

## Routes

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/projects/feature` | `{enabled, entityCount}`. Always answers `200`. |
| `GET` | `/projects/entities` | The entities. |
| `GET` | `/projects/card-options` | The execution modes and the coding agents somora knows for tmux. |
| `GET` | `/projects` | Lists projects. Query: `entity`, `tag`, `includeArchived=true`. |
| `GET` | `/projects/:slug` | One project in full. |
| `POST` | `/projects` | Creates a project. `slug`, `name` and `entity` are required. |
| `PATCH` | `/projects/:slug` | Applies `ops`, same operations as `project_update`. |
| `GET` | `/agents/:agent/sessions/:session/project` | The session's pin with the full project. |
| `POST` | `/agents/:agent/sessions/:session/project` | Sets the pin: `{"slug": "<slug>"}`. `null` clears it. |
| `DELETE` | `/agents/:agent/sessions/:session/project` | Clears the pin. |
| `GET` | `/projects/:slug/cards` | The board: `{prefix, cards}`. `includeArchived=true` adds archived cards. |
| `POST` | `/projects/:slug/cards` | A new card. |
| `GET`, `PATCH` | `/projects/:slug/cards/:id` | One card with its history; changes its fields. |
| `POST` | `/projects/:slug/cards/:id/move` | Moves it to a column and position. |
| `POST` | `/projects/:slug/cards/:id/send-back` | Back from *Review* to *Ready* with notes. |
| `POST` | `/projects/:slug/cards/:id/note` | A note. |
| `POST` | `/projects/:slug/cards/:id/archive`, `…/unarchive` | Archives or restores it. |
| `POST` | `/projects/:slug/cards/:id/start` | Starts it now, or queues it (**Start**, `card_start`). |
| `POST` | `/projects/:slug/cards/:id/check` | Ticks or unticks a checklist item. |
| `POST` | `/projects/:slug/cards/:id/plan`, `…/submit` | What the card tools call. |
| `GET` | `/cards` | The cards across projects (**All cards**). Query: `scope`, `holder`, `project`, `tag`, `column`, `due`. |
| `GET` | `/cards/:id` | A card by its id alone. |

All routes except `/projects/feature` answer `503` while the feature is
off. A client asks `/projects/feature` once at start to decide whether
to show anything. Setting or clearing a pin over a route sends a
`project` event on the session's stream; a card change sends a `card`
event on `/activity/stream`. The [API guide](api.md#projects) has the
bodies.

## Troubleshooting

**The agent has no project tools, `/projekt` is unknown.**
`projects.enabled` is `false`, or somora was not restarted after the
change. Clients ask for the feature once at start: reload the web page
or restart the TUI.

**`no entities configured in config.projects.entities`.** Add at least
one entity to `config.yaml`.

**`pinned slug '<slug>' but project file is missing on disk`.** The
file was deleted while a session had it pinned. The agent gets no
project block, and the server log shows `project.focused_but_missing`.
Clear the pin with `/projekt unlink` or create the project again.

**`unknown resource '<slug>' in path ...`.** The part before `:/` is
not a resource in `config.yaml`. Add the resource or use a local path.

**The working directory is ignored.** `workdir` must be absolute or
start with `~/`. Another value is skipped, and the log shows
`project.workdir_not_absolute`.

**`the builder is working in project '<slug>' right now`.** Stop the
builder's turn, then unpin or switch.

## See also

- [API](api.md#projects): request and response bodies of every route
- [Builder](builder.md): how a builder agent uses the project folder
- [Tools](tools.md): the file and shell tools that follow the working
  directory
- [Web client](web.md): the chat header and the Sessions window
- [Resources](resources.md): the remote machines a `resource` pointer
  can name
