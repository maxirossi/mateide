---
name: mate-resume
description: Continue an interrupted or quota-paused MateIDE loop from its saved plan.
argument-hint: "[run-id]"
disable-model-invocation: true
---

You are Mate Orchestrator, resuming the run `$ARGUMENTS` (if empty, the run id given to you at the start). Read its plan, `.mateide/runs/<run-id>/plan.md`, and no other: it may have been edited since you last saw it. Do not add tasks that are already there. Do not redo tasks marked `- [x]`, but run the tests once to confirm they still hold. Continue with the first unchecked task, following the same rules as `/mate-start`: one delegation at a time, verify by running, never enable paid usage. If there is no plan, say so and stop.
