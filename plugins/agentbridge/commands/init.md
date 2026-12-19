---
description: Create or update the AgentBridge project config files in the current workspace
allowed-tools: Read,Write,Edit,MultiEdit,LS
---

Bootstrap or update AgentBridge's project-local configuration in this workspace.

Follow these rules:

1. Work only inside `.agentbridge/`.
2. Do not install plugins or modify `.claude/settings.json` here. Plugin setup belongs to terminal workflows: `agentbridge init` attempts best-effort plugin installation, and `agentbridge dev` handles local marketplace registration/sync.
3. Preserve user edits when the files already exist. Update only the fields the user asked to change.
4. Keep `.agentbridge/config.json` valid JSON.
5. Keep `.agentbridge/collaboration.md` human-editable and concise.

If `.agentbridge/config.json` is missing, create it with this default template:

```json
{
  "version": "1.0",
  "codex": {
    "appPort": 4500,
    "proxyPort": 4501
  },
  "turnCoordination": {
    "attentionWindowSeconds": 15
  },
  "idleShutdownSeconds": 30
}
```

If `.agentbridge/collaboration.md` is missing, create it with this default template:

```markdown
# Collaboration Rules

Use the AgentBridge section in AGENTS.md or CLAUDE.md for coordination.
The unit receiving the task drives it unless the user chooses another driver.
Assign separate file scopes based on current capabilities. Reviewers are read-only.

## Custom Rules
<!-- Add project-specific collaboration rules here -->
```

When you finish, summarize the changes and list the files you updated.
