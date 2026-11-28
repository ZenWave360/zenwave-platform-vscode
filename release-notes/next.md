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
