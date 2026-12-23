# Tools for ws agents

ws adds these rows to agent briefs. Role: all, manager, coder or reviewer.

| Tool | Role | When and how to use it |
|---|---|---|
| agent-browser | all | Browser QA for UI changes. Run `agent-browser skills get core` before first use. |
| agent-browser | manager | For any slice that changes UI, name the browser check in the slice. |
| agent-browser | coder | Allowed on UI slices, even if the slice does not list it. |
| agent-browser | reviewer | On UI changes, walk through the affected flow and report what you saw. |
