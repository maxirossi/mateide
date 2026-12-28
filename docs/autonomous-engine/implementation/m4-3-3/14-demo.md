# Demostración

`npm run demo:workflow` — agentes simulados, motor y tests reales.

```

== 1. Requirement, plan, specialists, defect, correction, review, delivery 
  requirement: Register expenses and show their total formatted as money. Cache the last total. No sockets.
  state - -> CREATED
  state CREATED -> PLANNING
  engine: analyse and specify the requirement
  invoke analyst [mate-planner]
    completed
  engine: decide the architecture
  invoke architect [mate-architect]
    completed
  engine: plan the work
  invoke planner [mate-planner]
    completed
  state PLANNING -> READY
  engine: plan accepted: 3 task(s), 3 criteria, 3 suite(s)
  engine: independent QA writes the acceptance tests
  invoke test_author [mate-qa]
    completed
  engine: protected tests written: guard_1, guard_2, guard_3
  state READY -> RUNNING
  engine: task t1: Cache
  invoke developer [mate-database] task t1
    decision recorded (TECHNOLOGY)
    completed: cache.py
  state RUNNING -> TESTING
  engine: tests: s1 PASSED 1/1
  state TESTING -> RUNNING
  engine: task t2: Expense total
  invoke developer [mate-backend] task t2
    completed: expenses.py
  state RUNNING -> TESTING
  engine: tests: s1 PASSED 1/1, s2 FAILED 0/1
  state TESTING -> FIXING (Tests did not pass: s2)
  engine: classify the failure
  invoke validator [mate-validator]
    completed
  engine: failure classified as IMPLEMENTATION: guard_2.T.test_total does not pass. AssertionError: 3 != 5
  engine: find the cause
  invoke diagnostician [mate-debugger]
    completed
  engine: corrective task for t2
  invoke developer [mate-backend] task t2
    completed: expenses.py
  state FIXING -> TESTING
  engine: tests: s1 PASSED 1/1, s2 PASSED 1/1
  state TESTING -> RUNNING
  engine: task t3: Money format
  invoke developer [mate-developer] task t3
    completed: formatting.py
  state RUNNING -> TESTING
  engine: tests: s1 PASSED 1/1, s2 PASSED 1/1, s3 PASSED 1/1
  state TESTING -> REVIEWING
  engine: independent review
  invoke reviewer [mate-reviewer]
    completed
  state REVIEWING -> QA
  engine: independent validation
  invoke qa [mate-qa]
    completed
  state QA -> VALIDATING
  state VALIDATING -> COMPLETED
  engine: verified: 10 gates pass; smoke MODULE_IMPORT

  result: COMPLETED; done t1, t2, t3; simulated invocations 12

== 2. A person steps in: pause while task 3 runs, replace Redis, continue 
  state - -> CREATED
  state CREATED -> PLANNING
  engine: plan the work
  invoke planner [mate-planner]
    completed
  state PLANNING -> READY
  engine: plan accepted: 3 task(s), 3 criteria, 3 suite(s)
  engine: independent QA writes the acceptance tests
  invoke test_author [mate-qa]
    completed
  engine: protected tests written: guard_1, guard_2, guard_3
  state READY -> RUNNING
  engine: task t1: Cache
  invoke developer [mate-database] task t1
    decision recorded (TECHNOLOGY)
    completed: cache.py
  state RUNNING -> TESTING
  engine: tests: s1 PASSED 1/1
  state TESTING -> RUNNING
  engine: task t2: Expense total
  invoke developer [mate-backend] task t2
    completed: expenses.py
  state RUNNING -> TESTING
  engine: tests: s1 PASSED 1/1, s2 PASSED 1/1
  state TESTING -> RUNNING
  engine: task t3: Money format
  invoke developer [mate-developer] task t3
    completed: formatting.py
  state RUNNING -> TESTING
  state TESTING -> PAUSED (user)

  impact: redo t1, t2; keep t3
  engine: the person steps in: redo t1, t2; keep t3
  state PAUSED -> TESTING
  engine: tests: s3 PASSED 1/1
  state TESTING -> RUNNING
  engine: task t1: Cache
  invoke developer [mate-database] task t1
    completed: cache.py
  state RUNNING -> TESTING
  engine: tests: s1 PASSED 1/1, s3 PASSED 1/1
  state TESTING -> RUNNING
  engine: task t2: Expense total
  invoke developer [mate-backend] task t2
    completed
  state RUNNING -> TESTING
  engine: tests: s1 PASSED 1/1, s3 PASSED 1/1, s2 PASSED 1/1
  state TESTING -> REVIEWING
  engine: independent review
  invoke reviewer [mate-reviewer]
    completed
  state REVIEWING -> QA
  engine: independent validation
  invoke qa [mate-qa]
    completed
  state QA -> VALIDATING
  state VALIDATING -> COMPLETED
  engine: verified: 10 gates pass; smoke MODULE_IMPORT

  result: COMPLETED; done t3, t1, t2; simulated invocations 9
  decisions: Use Redis [SUPERSEDED] | In-memory cache behind get/put [HUMAN_APPROVED]
  cache.py now: """In memory. A Redis version can replace it behind get/put."""

Demo finished. Everything above ran with simulated agents; no real provider was verified.
```
