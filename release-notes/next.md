### Added
- Flow explorer findings (`zfl.explore.E*`) offer two quick fixes: Show counterexample as sequence (the trace as a sequence
  diagram, drawn by the preview page) and Replay counterexample on EventFlow (the full diagram with the step highlighted and the
  rest dimmed; Previous, Next and Close in a bar above the diagram, and Alt+], Alt+[ and Escape on the keyboard). They need a
  language server that has the flow explorer requests.
- Language model tools for agents in the editor: explore a flow, get its state graph, and explain a finding
  (`zenwave_exploreFlow`, `zenwave_flowStateGraph`, `zenwave_explainFlowFinding`). They are read-only, and are offered
  only when the language server has the requests.
- The ZDL Diagrams state machine diagram lists its problems under it (unreachable states, faulty transitions), from a language
  server that sends them.
- A flow's failing paths are marked: a variant whose lifecycle walk ends in an unexpected state, or runs a command in the wrong
  state, ends with a cross in the EventFlow variant dropdown and in the Sequence Diagrams selector, a line shows how many of its
  variants fail (`authorized (14, 3 ✗)`), and the tooltip lists the findings. Each `end` line with expected states shows an inlay
  hint per member (`Payment: VOIDED ✓`, `Payment: expected CAPTURED, reaches VOIDED ✗ (2 variants)`). They need a language server
  that has `zenwave/flowWalk`. The marks go with each new diagram and come back only from the walk of that diagram, a change in a ZDL a flow
  links refreshes them, and in a document with several flows every flow's `end` lines get hints.
- Command outcomes in ZDL: a method may list its errors after the return type (`voidPayment(id) Payment | VoidFailed`, `cancel(id) void | NotCancellable`),
  and `@success`, `@failure` and `@commitOn` say which state, return, error and events each outcome has. `void` is highlighted, and inside
  these annotations completion offers their keys and the method's states, errors and events; hover explains each one. The state
  machine diagram labels each transition with its outcome (`voidPayment ✓`, `voidPayment ✗ VoidFailed`), and the flow explorer takes
  the branch an outcome declares instead of guessing it. They need a language server with command outcomes.
