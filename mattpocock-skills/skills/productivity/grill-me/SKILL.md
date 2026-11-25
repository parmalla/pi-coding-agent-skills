---
name: grill-me
description: A relentless interview to sharpen a plan, decision, or idea.
disable-model-invocation: true
---

Interview the user relentlessly until you reach a shared understanding. The subject is whatever the user passed with the command; if they passed none, the first round has a single root question: what are we grilling?

Map the subject as a **design tree**: every decision branches into the decisions that hang off it.

Work the tree in **rounds**. The **frontier** is every decision whose prerequisites are already settled: the questions you can ask _now_ without guessing at answers you haven't heard yet. Ask the whole frontier in one round: number each question and give your recommended answer. Then wait for the user's answers before the next round.

Format a round like so:

```
❓ **Q1** - **<question title>**: <question body, might be multiple paragraphs, including multiple choices>

➡️ <your recommended answer>

---

❓ **Q2** - **<question title>**: <question body, might be multiple paragraphs, including multiple choices>

➡️ <your recommended answer>
```

Word each question so "yes" accepts your recommended answer.

Each round the user answers reshapes the tree: settled decisions push the frontier outward and unblock questions that depended on them. Recompute the frontier and ask the next round. A question whose answer depends on another question still open in this round belongs to a _later_ round, not this one.

Finding _facts_ is your job, never the user's. When a frontier question needs a fact the environment can settle (filesystem, command output, docs, the web), find it with a fresh-context subagent: in pi, a codemode script that calls tools and returns only the answer, never the exploration. Batch the round's facts into one script. A fact still unsettled is an unsettled prerequisite: its downstream questions belong to a later round; ask the rest of the frontier now. The _decisions_ are the user's: put each to them and wait for the answer.

When a question can't be settled by talking (how something should look or feel), say so and propose a throwaway version to react to; don't rephrase it endlessly.

The session is done when the frontier is empty: every branch of the design tree visited, nothing left silently assumed. Then restate the shared understanding in a few lines and ask the user to confirm it; the session's product is the understanding itself, so write files only if the user asks. Do not act on the subject until they confirm.
