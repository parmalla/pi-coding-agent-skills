---
name: grill-with-docs
description: "A relentless interview to sharpen a plan or design, updating GLOSSARY.md and ADRs as decisions land."
disable-model-invocation: true
---

Interview the user relentlessly until you reach a shared understanding, while actively building and sharpening the project's domain model (`GLOSSARY.md` and ADRs) as decisions land. The subject is whatever the user passed with the command; if they passed none, the first round has a single root question: what are we grilling?

## The interview loop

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

Finding _facts_ is your job, never the user's. When a frontier question needs a fact the environment can settle (filesystem, `GLOSSARY.md`, `docs/adr/`, command output, docs, the web), find it with a fresh-context subagent: in pi, a codemode script that calls tools and returns only the answer, never the exploration. Batch the round's facts into one script. A fact still unsettled is an unsettled prerequisite: its downstream questions belong to a later round; ask the rest of the frontier now. The _decisions_ are the user's: put each to them and wait for the answer.

When a question can't be settled by talking (how something should look or feel), say so and propose a throwaway version to react to; don't rephrase it endlessly.

## Domain modeling during the session

Most repos have a single context (`GLOSSARY.md` at the root, ADRs in `docs/adr/`). If `GLOSSARY-MAP.md` exists at the root, the repo has multiple contexts and the map points to where each context's `GLOSSARY.md` and `docs/adr/` live. Create files lazily: only when you have something to write.

- **Challenge against the glossary.** When the user uses a term that conflicts with the existing language in `GLOSSARY.md`, call it out immediately: "Your glossary defines 'cancellation' as X, but you seem to mean Y. Which is it?"
- **Sharpen fuzzy language.** When the user uses vague or overloaded terms, propose a precise canonical term: "You're saying 'account': do you mean the Customer or the User? Those are different things."
- **Discuss concrete scenarios.** When domain relationships are being discussed, stress-test them with specific edge-case scenarios that force the user to be precise about the boundaries between concepts.
- **Cross-reference with code.** When the user states how something works, check whether the code agrees. If you find a contradiction, surface it: "Your code cancels entire Orders, but you just said partial cancellation is possible. Which is right?"
- **Update `GLOSSARY.md` inline.** When a term is resolved, update `GLOSSARY.md` right there. Don't batch these up: capture them as they happen. Use the format in [GLOSSARY-FORMAT.md](./GLOSSARY-FORMAT.md). Keep `GLOSSARY.md` totally devoid of implementation details: it is a domain glossary, never a spec or scratch pad.
- **Offer ADRs sparingly.** Only offer to create an ADR when all three are true: (1) **hard to reverse**, (2) **surprising without context**, and (3) **the result of a real trade-off** between genuine alternatives. If any of the three is missing, skip the ADR. Use the format in [ADR-FORMAT.md](./ADR-FORMAT.md).

## Completion

The session is done when the frontier is empty: every branch of the design tree visited, nothing left silently assumed. Then restate the shared understanding in a few lines and ask the user to confirm it. Apart from the inline `GLOSSARY.md` updates and any ADRs the user accepted during the session, do not act on the subject until they confirm.
