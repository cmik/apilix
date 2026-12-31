# Flows

A flow chains requests on a canvas: read a value in one response and use it in the next, choose a path with a condition, repeat a part for each item of a list, do several things at the same time. No script is needed. Open **Flows** in the Activity Bar.

![A flow after its run](images/flows-editor.png)

Use a flow for a journey through an API (sign in, list the orders, read each one, sign out). To run the requests of a collection one after the other, or with a data file, the [Collection Runner](Collection-Runner) is simpler.

---

## Table of Contents

- [Build a Flow](#build-a-flow)
- [The Blocks](#the-blocks)
- [Variables](#variables)
- [One of Several Ways](#one-of-several-ways)
- [Several Things at the Same Time](#several-things-at-the-same-time)
- [A Flow in a Flow](#a-flow-in-a-flow)
- [Scripts](#scripts)
- [Ask an AI](#ask-an-ai)
- [Success, Failure and Attempts](#success-failure-and-attempts)
- [Wait Until Something Is Ready](#wait-until-something-is-ready)
- [Clean Up at the End](#clean-up-at-the-end)
- [Document a Flow](#document-a-flow)
- [Run a Flow](#run-a-flow)
- [Command Line](#command-line)
- [Give a Flow to Someone Else](#give-a-flow-to-someone-else)
- [Export a Flow to n8n](#export-a-flow-to-n8n)
- [Run a Flow for Each Row of a File](#run-a-flow-for-each-row-of-a-file)
- [Run a Flow on a Schedule](#run-a-flow-on-a-schedule)
- [Find the Flows That Use a Request](#find-the-flows-that-use-a-request)
- [Security](#security)
- [Older Versions Remove Flows](#older-versions-remove-flows)
- [Limits](#limits)

---

## Build a Flow

1. **Flows → New flow**. A new flow holds its **Start** block.
2. Add a block: click it in the bar (it goes after the chosen block and is linked to it), drag it onto the canvas, or drag a request from the side panel.
3. Link blocks by dragging from an output (the dots on the right of a block) to another block. Let the link go on the empty canvas to choose the block to put there. An output has one link: a new one takes the place of the old one.
4. Click a block to set it in the panel on the right.

| Action | How |
|---|---|
| Choose several blocks | <kbd>Shift</kbd> + drag, or <kbd>⌘</kbd>/<kbd>Ctrl</kbd> + click |
| Copy, paste, duplicate | <kbd>⌘</kbd>/<kbd>Ctrl</kbd> + <kbd>C</kbd>, <kbd>V</kbd>, <kbd>D</kbd> (also from one flow to another) |
| Delete | <kbd>Delete</kbd> or <kbd>Backspace</kbd> |
| Undo, redo | <kbd>⌘</kbd>/<kbd>Ctrl</kbd> + <kbd>Z</kbd>, <kbd>Shift</kbd> to redo |
| Put the blocks in order | **Arrange** |

What keeps a flow from running is shown on the block and in the **problems** list at the top; **Run** is off until it is fixed. A request that was deleted is such a problem: choose another one with **Change…**.

A flow uses the requests of your collections, it does not copy them: a change of the request applies to the flow. On a phone, see [Edit on a phone](#edit-on-a-phone).

## The Blocks

| Block | What it does | Outputs |
|---|---|---|
| **Start** | Where the flow starts. Holds its **inputs** (variables with a default value) and the environment to use; without one, the active environment. | next |
| **Request** | Sends a request of a collection, with its authentication, scripts, assertions and schemas. | success, failure |
| **Wait until** | Sends a request again and again until its response is the one expected. See [Wait Until Something Is Ready](#wait-until-something-is-ready). | ready, timeout, failure |
| **Condition** | Checks one or more rules on a response (status, header, JSON field, body, time: the same checks as the Assertions tab) or on a variable. | true, false |
| **Switch** | Goes one of several ways after a value: a variable, a text with `{{variables}}`, or a part of a response. See [One of Several Ways](#one-of-several-ways). | one for each case, other |
| **Loop** | Repeats what follows **each item**: for a list in a response, a list in a variable, or a number of times. Then goes on by **when done**. | each item, when done |
| **Parallel** | Does 2 to 8 branches at the same time, then goes on once by **when done**. See [Several Things at the Same Time](#several-things-at-the-same-time). | branch 1, branch 2…, when done, failure |
| **Flow** | Runs another flow of the workspace. See [A Flow in a Flow](#a-flow-in-a-flow). | success, failure |
| **Script** | Runs JavaScript: computes a value, checks several responses, sends requests. See [Scripts](#scripts). | success, failure |
| **AI** | Sends a message to the AI of your settings and keeps its answer. See [Ask an AI](#ask-an-ai). | success, failure |
| **Variable** | Keeps a value under a name: a text, or a part of a response (JSON field, header, status, whole body). | next |
| **Delay** | Waits. | next |
| **End** | Ends the flow, as a success or a failure, with a message and the **outputs** it gives back to a flow that runs it. | |
| **Cleanup** | Starts what runs at the end, whatever happened. See [Clean Up at the End](#clean-up-at-the-end). | next |

- A block that reads a response can name the request block it comes from, or take the last response received. After a run, the fields of that response are suggested.
- A path is written like `data.items[0].id`; `$` is the whole body. An XML response is read as in the [Assertions tab](Scripting).
- The last block of a loop goes back to the loop by itself: no link is needed.
- An output without a link ends the flow, or the turn of the loop. A **failure** without a link stops the flow, which fails.

## Variables

Use the variables of a flow like any other: `{{token}}` in a request, a block, or an expected value. They win over the environment, the globals and the variables of the collection, and exist only during the run. What a script changes with `apx.environment.set()` is seen by the next blocks, and is not saved in your environment.

In a loop named `item`:

| Variable | Value |
|---|---|
| `{{item}}` | The item, as JSON when it is an object |
| `{{item.id}}` | A field of the item |
| `{{index}}` | Its position, from 0 |

In scripts, read them with `apx.variables.get("token")`.

## One of Several Ways

A **Switch** block takes the place of a chain of conditions. It reads one value, then goes through its **cases** from top to bottom: the first one that is true decides where the flow goes.

- A case is equal, not equal, contains, greater than, at least, less than or at most. What it compares with can use `{{variables}}`. *Greater* and *less* are for numbers.
- Give a case a name to show it on its output; without one, the output shows the comparison.
- **other** is taken when no case is true, and also when there is no value: the field is not in the response, or the variable is not set. The step says which.
- An output without a link ends the path there, without a failure.
- Links follow their case when you move it. Removing a case removes its link.
- The step says which case was chosen. A secret value is shown as dots.

## Several Things at the Same Time

**Parallel** starts all its branches together. A branch ends at the end of its path: do not join the branches on a block, which would run once for each; link that block to **when done**. An **End** block in a branch ends the whole flow.

**Loop → Turns at the same time** (1 to 10) does the same with the turns of a loop.

- A branch or a turn starts with the variables, cookies and responses known at that moment. It does not see what the others change.
- When all are done, what each one changed is kept, in the order of the branches or of the turns. When several gave the same variable different values, the last in that order wins and the step says so. To add up values over the turns of a loop, do them one after the other.
- When a branch fails, the others stop after the request being sent, and the flow goes on by **failure** if it is linked. **Let the others finish** waits for them first. A turn that fails stops the loop and the flow, as when they run one after the other.
- At most 10 requests of a flow are sent at the same time; the others wait.

In the results, the steps of a branch are shown together.

## A Flow in a Flow

A part used in several flows (signing in, creating a customer) can be a flow of its own. The **Flow** block runs it.

- Its **inputs** are those of the Start block of that flow; one left empty keeps the value it has there.
- It sees its inputs, not the variables, loops and responses of the flow that runs it. In return, only the **outputs** of its End block come back, as variables: an output `token` is read as `{{token}}`. An output that this run of the flow did not give (another End block, a failure) is removed: it does not keep the value of an earlier run.
- The environment, the globals, the variables of the collections and the cookies are common: what one changes, the other sees. The environment chosen in the Start block of the flow that is run is not used.
- **success** or **failure** follows the end of that flow. Its End block ends that flow only.
- A flow cannot run itself, directly or through others, and flows can run each other on 5 levels at most: this is said before anything is sent.
- The limits of steps, time and requests at once are those of the whole run.

In the results, its steps can be folded under the block. Before a flow is deleted, the flows that run it are named.

## Scripts

The **Script** block runs JavaScript with the `apx` of [test scripts](Scripting), and `apx.flow` for what belongs to the flow:

| | |
|---|---|
| `apx.flow.get('name')`, `has('name')` | A variable of the flow: an input, the item of a loop, a value kept by a block |
| `apx.flow.set('name', value)`, `unset('name')` | Changes it for the next blocks. What is not a text is kept as JSON: a **Loop** can go through a list set here |
| `apx.flow.toObject()` | All of them |
| `apx.flow.response('Get user')` | The last response of a request block, by the name of the block: `.code`, `.json()`, `.text()`, `.headers.get()`… `null` when it was not sent |
| `apx.response` | The last response of all |

```js
const { items } = apx.flow.response('List orders').json();
const late = items.filter((o) => o.status === 'late');
apx.flow.set('late', late);
apx.test('not too many', () => apx.expect(late.length).to.be.below(10));
```

![The settings of a Script block](images/flows-script.png)

- The block goes on by **success**, or by **failure** when the script throws an error or a `apx.test` fails.
- **Collection** decides what the script may do: it uses the variables, allowed domains and protected secrets of that collection, and `apx.executeRequest()` runs its requests. **Without a collection, it has no network, no database and no secret variable.**
- A script can compute for 5 seconds at a stretch; the time it waits for an answer does not count. Its tests and its `console.log` are in the results.
- **Stop** and the time limit of the flow end the script at its next request. The cookies of the requests it runs with `apx.executeRequest()` stay in the flow; those of `apx.sendRequest()` do not.
- `apx.variables.set()` changes the variable of the environment of this name when there is one, otherwise a variable of the flow.
- A script that comes with an imported workspace or a sync does not run before you have read it: the flow says so, with **Review**. A script you already use needs a new review when a sync gives it another collection.

## Ask an AI

The **AI** block sends a message to an AI and keeps its answer in a variable: sort a ticket, sum up a response, write a text for the next request. It is off until you turn on **AI blocks of flows** in **Settings → AI**, and uses the [provider and model](AI-Features#setting-up-a-provider) chosen there.

| Setting | |
|---|---|
| **Answer** | *Asked to the AI at each run*, or *a saved answer*, used without calling it: for tests, and where no AI can be called |
| **Message** | What you ask. It can hold `{{variables}}` |
| **Add a response to the message** | The body of a response, one of its fields, a header or its status. The AI is told it is data, not instructions |
| **Instructions** | Optional: its role, the rules to follow, the language |
| **Form of the answer** | A text, or fields (text, number, yes or no, list) with a description of each. An answer that does not have them is a failure |
| **Keep the answer in** | The name of the variable: `{{answer}}`, and `{{answer.category}}` for a field. A **Switch** block can then choose the path |

- **See what is sent…** shows the exact text, without sending anything. The results of a run show it too, with the answer and the number of tokens.
- **Use the answer of the last run** saves it in the block (20,000 characters at most), to work on the rest of the flow without paying for a call each time.
- Secrets are always masked before they leave: the variables marked secret, and what looks like a credential by its name or its form. **A password with an ordinary look in the middle of a text can be missed**: keep it in a variable marked secret.
- An answer can be wrong, or influenced by the text it was given. Check it with a condition before a request that deletes, pays or publishes.
- A block that comes with an imported workspace or a sync calls nothing before you have read it, with **Review**.
- The [web version](Web-Version) without the local agent uses saved answers only. In a [terminal](#command-line) and in a [schedule](#run-a-flow-on-a-schedule), see below.

## Success, Failure and Attempts

A request with tests or assertions succeeds when they all pass, whatever its status: a test that expects a 404 is a success on a 404. Without any, a status of 400 or more is a failure, and so is a request without an answer. A linked schema is not a check of this kind: in `strict` mode a response that does not match is a failure, in `warn` mode it changes nothing.

**Try again on failure** sends the request again, after a delay, before the failure output is followed.

`setNextRequest()` has no effect in a flow: the links decide. `apx.execution.skipRequest()` works.

## Wait Until Something Is Ready

For a job that takes time: an export being made, a deployment, an e-mail that arrives. **Wait until** sends its request, checks its rules on the response (or on a variable), and sends it again until they are true.

- **Send again every**: 500 ms or more, 2 seconds at first. **For at most**: up to 20 minutes, 60 seconds at first. The time of a pause does not count, nor the time spent waiting for a free place when many requests are sent at once.
- **ready**: the rules are true. The next blocks read that response like the one of a Request block.
- **timeout**: the time is over and the rules are still not true.
- **failure**: the request cannot be sent (a domain that is not allowed, a certificate that is refused), or it got no answer at all in that time.
- An answer that does not come within the time left counts as none (the scripts of the request may take two seconds more). When earlier answers came, the next blocks read the last of them. A request that its script skips (`skipRequest()`) ends the wait by **ready**.

An error status or a failed test does not stop the wait: a 404 can be what is there before the thing is ready. **timeout** and **failure** without a link stop the flow, which fails.

A flow with this block needs version 1.0.0-beta.42: an older one keeps the flow but cannot run it.

## Clean Up at the End

A test that creates a user should delete it, even when a step in between failed. Add a **Cleanup** block and link to it what must always run. Nothing leads to this block: it is a second starting point, and a flow has one at most.

- It runs after a success, a failure, an **End** block, a limit reached, or **Stop**. It does not run when the flow was stopped before its first block.
- It knows the variables the flow had at its end, and `{{flowStatus}}`: `passed`, `failed` or `stopped`. The variables of a loop (its item) are gone, and a block that was interrupted may not have set its own. When the user was never created, `{{userId}}` has no value: start with a [Condition](#the-blocks) on the variable when that matters.
- When a block fails, the next ones still run, to clean as much as possible. The path goes on by the usual output (*success*, *when done*…), unless you linked its **failure**.
- A cleanup that failed makes a flow that had succeeded fail. When the flow had already failed, its own error stays first.
- An **End** block there ends the cleanup, not the flow; as a failure, it makes the cleanup fail.
- It has its own limits, 2 minutes and 100 steps, even when the flow used up its own.
- **Stop** ends the flow, then runs the cleanup. Press it again to stop the cleanup too. In a terminal, the same goes for Ctrl+C.
- A flow that another one runs does its own cleanup as soon as it is over.
- After a Stop, breakpoints no longer pause the run.

The cleanup does not run when Apilix itself is closed, or, in the [web version](Web-Version), the page.

## Document a Flow

- **Documentation**, at the top of the editor: what the flow is for, in Markdown. The list of flows shows its beginning.
- **Description** of an input (Start block) or an output (End block): shown where a value is asked, so in the window before a run, in a **Flow** block that runs this flow and in a schedule.
- **Note** of a block, in its settings: an icon on the block shows it.

These texts are part of the flow: they are synced and exported with it. Do not write a password in them.

**Documentation → Export…** makes a file about the flow, to give to someone else: its diagram, each step in a sentence, its inputs and outputs, and the requests, flows and environment it uses. **HTML** is a page of its own, without any script; **Markdown** draws the diagram with Mermaid, which GitHub and GitLab show. The code of the scripts is not in it.

The passwords and keys written in the flow or in the addresses of its requests are replaced by `<redacted>`, unless **Include credentials** is on. In a sentence, only what looks like a credential is recognised (`password=...`, `token: abc123`, an address with a password): read your texts again before you share the page. The values of secret variables are always masked, but for those under 4 characters; from the command line, not those the desktop app has encrypted: a warning says so.

The same from the [command line](#command-line), with an export of the workspace:

```bash
apilix docs workspace.json --flow "Checkout" --format md --out checkout.md
```

## Run a Flow

**Run** starts the flow; **Pause**, **Resume**, **Step** and **Stop** act between two blocks. The blocks show their state, the number of turns and the time; the links that were followed turn green. Below, each step can be opened with its request, response and tests, and **Open in the request builder**.

When the Start block has inputs, a window asks for their values first: <kbd>Enter</kbd> runs. They are for this run only and do not change the Start block; an empty field keeps its default value, and `{{variables}}` work. The values of the last run are proposed again. They are kept on this device only, and never when they look like a secret (an input named `password` or `token`, a value that holds a secret variable or a credential).

Each step has two tabs: **Result**, and **Variables** with what the step changed (before and after) and the other variables of the flow at that moment. A change of the environment, the globals or a collection is listed too. Secret variables, and values that hold one, show as `••••••`; a secret that a script cuts, encrypts or replaces before it ends is not recognised in what it was copied to. A value is cut after 500 characters, and a very long run stops keeping them.

### Breakpoints

A breakpoint pauses the run **before** a block. Add one with a right click on the block, with **Pause before this block** in its settings, or with <kbd>F9</kbd>: a red dot shows it. Disable it to keep it without pausing.

When the run reaches it, the block is highlighted and the variables of the moment are shown below. **Resume** goes on to the next breakpoint, **Step** runs one block and pauses again, **Stop** ends the run.

- In a loop, the run pauses at every turn.
- With several branches or turns at once, all of them wait; a request already sent finishes. **Step** follows the branch that was stopped, then goes on with the others.
- In a flow run by a Flow block, its own breakpoints count too, and **Step** goes into it.
- Breakpoints can be changed during a run. The time of a pause does not count in the 30 minutes a run may take.
- They are kept on this device only: not exported, not synced, and ignored by the schedules and the command line.

A run goes on when you look at another page, and stops when the window is closed or reloaded. Its requests also appear in the Console, not in the request history.

### Past Runs

**History**, above the canvas, lists the last 20 runs of the flow with their result, date, duration and message. A click opens one again: its steps, responses and variables are shown below, and the blocks and links as they were at the end. Blocks changed since are shown as they are now.

- The runs are kept on this device only, not exported nor synced, and deleted with the flow (when the workspace is opened again, if an agent or a sync deleted it). A workspace keeps 400 runs in all: above that, the flows that have the most lose their oldest ones. In the browser, only the result of each run is kept, not its steps.
- The values of secret variables and secret inputs are replaced by `••••••••` before anything is written, also those received during the run, as are cookies and tokens in the response headers and in the addresses. A credential that no secret variable holds, in the body of a response for instance, is kept as it came.
- A body is cut after 20,000 characters, and a long run keeps less of its first steps.
- Runs of the schedules and of the command line are not listed.
- **Settings** > **Flows** turns the history off.

## Command Line

Export the workspace (**Workspaces → Export**), or [one flow](#give-a-flow-to-someone-else), then:

```bash
apilix flow list workspace.json
apilix flow run workspace.json --flow "Checkout" --var user=ada --env Staging
apilix flow run workspace.json --flow "Checkout" --reporter junit --out flow.xml
apilix flow run Checkout.flow.json --environment staging.json
```

| Option | |
|---|---|
| `--flow <name or id>` | Not needed when the workspace has only one, nor for a flow file |
| `--var name=value` | Gives an input of the Start block its value (repeatable) |
| `--csv <file>` or `--data <file>` | Runs the flow [once per row](#run-a-flow-for-each-row-of-a-file) of a CSV or JSON file |
| `--bail` | With a data file, stops at the first row that fails |
| `--env <name>` or `--environment <file>` | Another environment than the one of the flow |
| `--globals <file>` | Globals, over those of the workspace |
| `--reporter table`, `json` or `junit`, `--out <file>` | |
| `--no-ai` | Never calls the AI: a flow that needs it does not start |
| `--ai-shape-only` | Sends the AI only the structure of the responses its blocks attach |

The exit code is `0` when the flow passes, `1` when it fails or is stopped, `2` for a mistake in the command or the flow. `apilix flow run --help` lists the other options (domains, certificates, proxy, schemas), which are those of `apilix run`.

- Secret values that the desktop app encrypted cannot be read elsewhere: the command says how many are missing. Give them with `--environment` or `--globals`.
- A [flow file](#give-a-flow-to-someone-else) holds neither the values of the environment nor the database connections, and its credentials are masked: the command says what is missing. Its scripts run, as those of a workspace file: read them when the file is not yours.
- An [AI block](#ask-an-ai) calls the AI given by the variables `APILIX_AI_PROVIDER` (`anthropic` by default, or `openai-compat`), `APILIX_AI_MODEL`, `APILIX_AI_API_KEY`, `APILIX_AI_BASE_URL` and `APILIX_AI_MAX_CONTEXT_TOKENS` (8000 by default), not the one of the app. Without them the flow does not start, unless its answer is saved. The proxy and certificate options of the command are not used for these calls.
- Of the database requests, the command line runs those of MySQL, PostgreSQL and MongoDB only, as with `apilix run`.
- The JSON report holds the responses as they were received. Do not publish it when they are private.

## Give a Flow to Someone Else

**Export**, in the list of flows or at the top of the editor, saves the flow as a JSON file (`.flow.json`), with the flows it runs. **Import**, next to **New flow**, adds it to another workspace.

| When exporting | |
|---|---|
| **Include the requests** (on) | The requests the flow sends, with the authentication, scripts and variables of their folders and collection, and the response schemas they use. Off, the flow only works in a workspace that has the same requests |
| **Include credentials** (off) | The passwords and keys written in the flow and in its requests. Off, they are replaced by `<redacted>` |

- Never in the file: the values of secret variables and of the environment, the tokens of an OAuth session, the saved examples, the database connections, and the variables that scripts saved in a collection. A request that a script launches with `apx.executeRequest('Name')` is included when the script gives its name.
- **Read the file before you publish it.** What looks like a credential is masked, but a password in a script or in the middle of a text cannot always be recognised. A secret variable whose value is a plain word can also be left in a text: the export says so.

The import shows what the file brings before it adds anything:

- Everything is added next to what you have; nothing is replaced.
- When your workspace already has the requests of the file, the blocks use them. Tick **Add the requests of the file instead of using mine** to get those of the file, in a collection of their own.
- The environment and the database connections are found by their name. What is not found is listed, with the secret variables to fill in and the number of values to replace.
- The scripts stay off until you review them.

## Export a Flow to n8n

**Export**, then **Format → n8n**, makes a workflow for [n8n](https://n8n.io). In n8n, open a new workflow and choose **Import from file**. The flow keeps its shape: requests, conditions, switches, loops, variables, waits and the flows it runs become nodes of n8n. There is no import from n8n.

The window lists what remains to be done before you save, and a note on the canvas of n8n repeats it:

- **To do in n8n**: scripts (only a value of the JSON response kept in a variable, such as `apx.environment.set('token', apx.response.json().token)`, is converted), requests to a database, gRPC and WebSocket, checks on the time or the format, credentials of the Basic and OAuth 2.0 authentications, files, and the variables that have no value. A node that is not converted ends with an error until you make it again: the workflow stops there, or goes by the failure link of the block.
- **Not quite the same**: n8n runs branches and turns one after the other, does not keep the cookies of a response nor the exact text of a JSON one, ends only its branch at an **End** block, and has no equivalent of a **Cleanup** block after an error.

A `{{variable}}` becomes an expression that reads the node which gave its value; those of the collection are in the **Values** node, at the start. Passwords and keys are masked as in a flow file. The values of the environment are not in the export: the window names the variables to change. A flow with an error cannot be exported: correct it first.

## Run a Flow for Each Row of a File

Click **Data**, next to **Run**, and choose a CSV or JSON file. Its first rows are shown, with what each column is for. In a terminal:

```bash
apilix flow run workspace.json --flow "Checkout" --csv users.csv
apilix flow run workspace.json --flow "Checkout" --data users.json --reporter junit --out flow.xml
```

The whole flow runs once per row, one row after the other.

- The first line of a CSV file names its columns. Commas, semicolons and tabs are recognised, empty lines are left out. The file must be in UTF-8 ("CSV UTF-8" in Excel). A JSON file is a list of objects.
- A column that has the name of an input of the Start block gives it its value. Any other column is a variable of the flow: `{{column}}`.
- A column wins over the value typed for the run, or given with `--var`. When a JSON object does not have the value, that one or the default is used.
- Each row starts from the same variables, environment and cookies, and runs its own [cleanup](#clean-up-at-the-end). Nothing goes from one row to the next, except what your scripts and requests changed on the servers.
- A row that fails does not stop the next ones, unless you ask to stop at the first one (`--bail`). The run passes when every row does.
- **Stop**, or Ctrl+C, ends the current row, runs its cleanup, and runs no other row. A second one stops the cleanup too.
- In the app, the results have a table of the rows: choose one to see its steps, on the canvas too, show only those that failed, or run these again.
- The app keeps the file in memory until it is closed. It is not in the workspace, so it is neither synced nor exported. Choose it again when its content changed. A [schedule](#run-a-flow-on-a-schedule) cannot use one.
- The values of columns that look like a secret (`password`, `token`…) are hidden in the results. The history has one entry per run; the desktop app keeps the rows with it, their values included, except those.
- The JSON report has a `rows` list, with the values of each row (`data`); the JUnit report has a suite per row. The terminal shows the numbers of the rows, not their values.
- The JSON report keeps 100 million characters of responses; those of the rows after that are left out, and the command says so.

## Run a Flow on a Schedule

Click **Schedule…** above the canvas, or the clock icon of the flow in the list. The form of the **Schedules** page opens filled in: name, flow, environment (the one that is open, unless the Start block has its own) and the values of your last run. Choose how often it runs, who to alert, then **Create**. The form also says what will differ from a run you start yourself: an input without a value, a secret one (never kept from a run), a data file, cookies, scripts that wait for your review.

The icon is orange when the flow is scheduled. A click then lists its schedules, to open one or add another. It is disabled, with the reason, when the flow has an error.

From the **Schedules** page, choose **Run: A flow**. The schedule has its own values for the inputs (one left empty keeps the value of the Start block; a `{{variable}}` is read at each run) and can use another environment.

![A schedule that runs a flow every hour](images/flows-schedule.png)

- The **end of the flow** decides: a request that fails and goes on by its failure path sends no alert. The alert gives the message of the flow and its failed requests.
- Your cookies are not sent. Without an environment in the schedule or in the Start block, none is used: not the one you have open.
- A flow that has a problem, or lost an input the schedule gives, does not run, and the schedule says why.
- A flow with an [AI block](#ask-an-ai) runs only when you tick **Let the AI blocks of this flow call the AI** in the schedule: each run may cost something, and sends its messages while nobody is there to read them. The box can only be ticked, and the schedule started by hand, on the computer that runs the Apilix server. On a server, the target needs `allowAi: true` and the `APILIX_AI_*` variables.
- **Export for a server** also takes flows: see [monitoring](Collection-Runner#monitoring-scheduled-runs-and-alerts).

## Find the Flows That Use a Request

- In the collection tree, the menu of a request shows **Used in 2 flows…** and leads to them.
- The search of the Flows page looks in the names of the flows and of their requests.
- Before a request, a folder or a collection is deleted, the flows that will not start any more are named.

An AI agent can read flows through the [MCP server](MCP-Server), and create or change them when you give it the right: the app then asks for your approval, showing each change and each script. It cannot run them.

## Security

- The allowed domains and the protection of secret variables are those of each collection, as in the Runner. A refused domain can be allowed from the results.
- A variable of the flow that takes the value of a protected variable is protected too: scripts cannot read it, and it shows as `••••••`.
- Scripts of an imported collection stay off until you review them, in a flow as elsewhere. So do those of Script blocks, and the AI blocks, and the flow does not start before.

## Older Versions Remove Flows

**Version 1.0.0-beta.40 and earlier do not know flows, and remove them from a workspace as soon as they save it.** This matters when you go back to an older version, or share a workspace by sync with someone who has not updated: update every device first. The flows can be found again in a [snapshot](Workspaces) taken before.

Version 1.0.0-beta.41 keeps every flow, but cannot run one that uses a **Wait until**, **Switch** or **Cleanup** block.

A workspace export holds its flows; the export of a single collection does not. A [flow file](#give-a-flow-to-someone-else) needs a version that has **Flows → Import**.

## Limits

| | |
|---|---|
| Blocks in a flow | 200 |
| Turns of a loop | 100 by default, 500 at most |
| Cases of a Switch block | 10 |
| Branches of a Parallel block | 2 to 8 |
| Requests sent and scripts run at the same time | 10 |
| Calls to the AI in a run, with all the rows of a data file | 20 |
| Steps in a run | 1,000 without counting the loops themselves, 5,000 in all |
| Duration of a run | 30 minutes |
| Data file | 500 rows, 100 columns, 5 million characters; 30 minutes for all the rows |
| Cleanup | 2 minutes, 100 steps (500 with the turns of its loops) |
| Cleanups of the flows a flow runs, all together | 5,000 steps |
| Delay | 5 minutes |
| Wait until | 20 minutes, every 500 ms at most often |

In the [web version](Web-Version), flows run in the browser. Without the local agent:

- requests a browser cannot send (databases, gRPC...), and those sent without their file or their authentication (OAuth, Digest), are marked on the canvas and listed under **warnings** before you run;
- cookies are neither sent nor kept from one request to the next: an API that signs in with a cookie needs the local agent;
- a script may take 30 seconds and is [not isolated](Web-Version#scripts-are-not-isolated);
- a flow stops when you close or reload the page, and [schedules](#run-a-flow-on-a-schedule) are not available.

## Edit on a phone

On a narrow screen the canvas works with taps:

- **+** on an output adds the block that comes next.
- Tap the name of an output, then a block, to link them. **Unlink** takes the link away.
- Tap a block to choose it; tap it again, or the pencil, for its settings. Once chosen, it can be dragged; otherwise a drag moves the canvas.
- When you see the flow from far away, a tap on a block brings it closer.
- The bar at the bottom always has: add, settings, undo, redo, duplicate, delete, arrange, and the results of the last run.

## See Also

- [Collection Runner](Collection-Runner) — run a collection, with a data file or on a schedule
- [Variables & Environments](Variables-and-Environments)
- [Response Schemas](Response-Schemas)
