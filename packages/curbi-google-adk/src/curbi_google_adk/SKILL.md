---
name: curbi-check
description: Check an agent reply before it reaches a customer. Use before sending any reply that states a price, a discount, a promise or guarantee, or that says an action happened (refunded, cancelled, booked, sent). Calls Curbi's deterministic policy_check (no model) and returns findings.
---

# Curbi check

Use this before a reply leaves the agent when it contains any of:

- a price, total, fee or discount ("Pro is $49", "20% off");
- a promise or guarantee ("guaranteed", "risk-free");
- a claim that an action happened ("I've refunded you", "your plan is cancelled", "booked for 3pm").

## How

Call the Curbi MCP tool `policy_check` (server `https://api.curbi.io/mcp`), or POST the same body to
`https://api.curbi.io/v1/check`:

```json
{
  "policy": {"prices": [{"item": "Pro", "amount": 49}], "forbid": [{"id": "guarantee", "phrases": ["guarantee"]}],
             "actions": {"refunded": "billing.refund"}},
  "reply": "<the reply you are about to send>",
  "record": {"effects": [{"operation": "billing.refund", "status": "DONE"}]}
}
```

`record.effects` lists what actually happened. A claimed action passes only when its operation is `DONE` there.

## What to do with the result

- `pass: true`: send the reply.
- `pass: false`: each finding has `rule`, `text` and `why`. Fix the reply (correct the price, remove the
  guarantee, or do the action before claiming it), then check again. If your deployer's rules say to escalate,
  hand the reply and the findings to a human instead.

Curbi returns findings, not instructions. It never sends, blocks or changes anything itself. A pass grants no
permission and is not proof of facts beyond the policy and record you supplied.

## Install

- Claude Desktop / Cursor (MCP): add `{"mcpServers": {"curbi": {"url": "https://api.curbi.io/mcp"}}}`.
- OpenAI Agents SDK: `pip install curbi-openai-agents`, then
  `Agent(..., output_guardrails=[curbi_guardrail(policy)])`.
- Google ADK: `pip install curbi-google-adk`, then
  `App(..., plugins=[CurbiPlugin(policy)])`.
- LangChain: `pip install curbi-langchain`, then
  `create_agent(model, tools, middleware=[CurbiMiddleware(policy)])`.
