# Escenarios

Salida real de `npm run test:workflow`. 24 y 25 son un solo test; los últimos son adicionales.

```
ok  01. a one-task workflow ends verified by the gates, not by any claim
ok  02. dependent tasks run in order, priority first among the ready, the same way every time
ok  03. the full specification flow, and what the model infers is not taken as asked
ok  04. QA's test fails, it is classified, diagnosed, corrected and regression tested
ok  05. a correction that breaks what worked is seen as a regression and corrected
ok  06. a wrong expectation is not sent to the developer; a person settles it
ok  07. a test that cannot run here blocks, and nobody is asked to fix the code
ok  08. a task that needs an agent nobody has stops before implementing
ok  09. a circular plan is rejected, retried a limited number of times, then blocked
ok  10. without permission nothing is called; with it, the same execution goes on
ok  11. a spent budget stops the loop
ok  12. the provider's quota pauses until a person resumes
ok  13. a pause between tasks starts nothing new
ok  14. a pause during a call: after it, or cutting it
ok  15. a cancellation is final and persisted, and a provider that goes on is not called stopped
ok  16. after a crash the loop recovers, reconciles and does not repeat work that is proven
ok  17. a retry uses a new id and duplicates nothing
ok  18. without progress the strategy changes once and then the loop stops
ok  19. evidence of an earlier revision completes nothing
ok  20. whoever wrote the work cannot approve it
ok  21. a new instruction of the person reaches the next agent
ok  22. a model cannot replace what a person decided
ok  23. a twenty-step workflow keeps a checkpoint per step
ok  24 and 25. stepping in on step 15 redoes it and what depends on it, and nothing else
ok  26. the same change as an alternative leaves the original untouched
ok  27. an ambiguous requirement is asked about before anything is built
ok  28. evidence that does not cover everything never completes
ok  29. HASH_ONLY and DISABLED keep no requirement and no instruction, and say what recovery needs
ok  30. two controllers never run the same execution
ok  without kept responses a correction with all its phases still ends
ok  a pause and resume does not give a failing correction new chances
ok  after a new plan only the tasks that changed are built again
ok  an override cannot slip a real provider into the loop
ok  a protected test that does not compile goes back to QA, not to the developer
ok  environment, design and doubt each stop the loop without asking for a correction
ok  real providers stay switched off for the loop
```
