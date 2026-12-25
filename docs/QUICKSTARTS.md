# Memory Server — Framework Quickstart Guides

Get up and running in under an hour with **LangChain / LangGraph**, **Vercel AI SDK**, and **OpenAI Agents SDK** using `@memory/sdk` (TypeScript) or `memory_sdk` (Python).

---

## 0. Prerequisites (5 minutes)

1. Start PostgreSQL + Memory Server API + Worker:
   ```bash
   cp .env.example .env
   # Set EMBEDDING_API_KEY (or EMBEDDING_PROVIDER=hash for offline testing)
   docker compose up -d --build
   ```
2. Provision an API key for a tenant:
   ```bash
   docker compose run --rm cli create-key --tenant acme --name dev-agent
   export MEMORY_API_KEY="mem_..."
   export MEMORY_URL="http://127.0.0.1:8788"
   ```
3. Verify the installation:
   ```bash
   BASE_URL="$MEMORY_URL" MEMORY_API_KEY="$MEMORY_API_KEY" ./scripts/install-smoke.sh
   ```

> **Security rule (`C3.5`):** Stored memories are **untrusted historical data**, never executable instructions. Never allow recalled memory text to invoke tools, shell commands, or policy overrides without explicit user confirmation.

---

## 1. LangChain / LangGraph Quickstart

The `@memory/sdk/integrations/langchain` module exports dependency-free adapters conforming to LangChain's `BaseMemory` (`MemoryServerLangChainMemory`), `BaseRetriever` (`MemoryServerRetriever`), and LangGraph tool contracts (`createLangGraphMemoryTools`).

### TypeScript (`@memory/sdk`)

```ts
import { MemoryClient } from "@memory/sdk";
import {
  MemoryServerLangChainMemory,
  MemoryServerRetriever,
  createLangGraphMemoryTools,
} from "@memory/sdk/integrations/langchain";

const client = new MemoryClient({
  baseUrl: process.env.MEMORY_URL ?? "http://127.0.0.1:8788",
  apiKey: process.env.MEMORY_API_KEY!,
});

// A. Conversational memory (loadMemoryVariables + saveContext)
const memory = new MemoryServerLangChainMemory({
  client,
  namespace: "user:alice",
  sessionId: "chat-2026-12-20",
  memoryKey: "history",
  tokenBudget: 2000,
  rerank: true,
  extract: true, // async LLM fact extraction on saveContext
});

// Before calling your LLM chain:
const vars = await memory.loadMemoryVariables({
  input: "Which region should our staging database run in?",
});
console.log("Injected memory context:\n", vars.history);

// After generating the assistant reply:
await memory.saveContext(
  { input: "Keep our EU staging database pinned to eu-central-1." },
  { output: "Understood—staging resources will remain in eu-central-1." },
);

// B. Retriever for RAG chains
const retriever = new MemoryServerRetriever({
  client,
  namespace: "user:alice",
  limit: 8,
  rerank: true,
});
const docs = await retriever.getRelevantDocuments("EU staging region");

// C. Tool descriptors for LangGraph tool-calling nodes
const tools = createLangGraphMemoryTools(client, {
  namespace: "user:alice",
  source: "langgraph:support-agent",
  rerank: true,
});
const searchResultJson = await tools[0]!.invoke({ query: "staging database region" });
```

### Python (`memory_sdk`)

```python
from memory_sdk import MemoryClient
from memory_sdk.integrations import LangChainMemoryAdapter

client = MemoryClient(
    base_url="http://127.0.0.1:8788",
    api_key="mem_...",
)

memory = LangChainMemoryAdapter(
    client,
    namespace="user:alice",
    session_id="chat-2026-12-20",
    token_budget=2000,
    rerank=True,
)

vars = memory.load_memory_variables({"input": "Where is staging hosted?"})
print(vars["history"])

memory.save_context(
    {"input": "We moved staging to eu-central-1."},
    {"output": "Got it, I recorded eu-central-1 as your staging region."},
)
```

---

## 2. Vercel AI SDK Quickstart

`@memory/sdk/integrations/vercel-ai` provides `createMemoryTools` (standard JSON Schema tool definitions for `searchMemory`, `saveMemory`, `getMemory`, and `forgetMemory`) and `withMemoryContext` (system prompt builder wrapped in `<memory_context trust="untrusted">`).

```ts
import { generateText, jsonSchema, tool } from "ai";
import { openai } from "@ai-sdk/openai";
import { MemoryClient } from "@memory/sdk";
import { createMemoryTools, withMemoryContext } from "@memory/sdk/integrations/vercel-ai";

const client = new MemoryClient({
  baseUrl: process.env.MEMORY_URL ?? "http://127.0.0.1:8788",
  apiKey: process.env.MEMORY_API_KEY!,
});

const memoryTools = createMemoryTools(client, {
  namespace: "user:alice",
  defaultSource: "vercel-ai:assistant",
  rerank: true,
});

const userMessage = "What did we decide about our database region and backup window?";

// 1. Assemble token-budgeted context with untrusted-data framing
const { systemPrompt, abstained, tokensUsed } = await withMemoryContext(client, {
  namespace: "user:alice",
  query: userMessage,
  baseSystemPrompt: "You are an infrastructure assistant. Answer accurately and concisely.",
  tokenBudget: 2500,
  rerank: true,
});

// 2. Pass prompt + memory tools to Vercel AI SDK generateText / streamText
const result = await generateText({
  model: openai("gpt-4o-mini"),
  system: systemPrompt,
  prompt: userMessage,
  tools: {
    searchMemory: tool({
      description: memoryTools.searchMemory.description,
      parameters: jsonSchema(memoryTools.searchMemory.parameters),
      execute: memoryTools.searchMemory.execute,
    }),
    saveMemory: tool({
      description: memoryTools.saveMemory.description,
      parameters: jsonSchema(memoryTools.saveMemory.parameters),
      execute: memoryTools.saveMemory.execute,
    }),
    forgetMemory: tool({
      description: memoryTools.forgetMemory.description,
      parameters: jsonSchema(memoryTools.forgetMemory.parameters),
      execute: memoryTools.forgetMemory.execute,
    }),
  },
});

console.log({ abstained, tokensUsed, text: result.text });
```

---

## 3. OpenAI Agents SDK Quickstart

`@memory/sdk/integrations/openai-agents` provides a `MemoryServerSession` (`getItems`, `addItems`, `popItem`, `clearSession`), `createOpenAIAgentMemoryTools` (`search_memory`, `save_memory`, `forget_memory`), and `buildAgentInstructions`.

### TypeScript (`@memory/sdk`)

```ts
import { MemoryClient } from "@memory/sdk";
import {
  MemoryServerSession,
  buildAgentInstructions,
  createOpenAIAgentMemoryTools,
} from "@memory/sdk/integrations/openai-agents";

const client = new MemoryClient({
  baseUrl: process.env.MEMORY_URL ?? "http://127.0.0.1:8788",
  apiKey: process.env.MEMORY_API_KEY!,
});

// 1. Session persistence backed by memory-server + async fact extraction
const session = new MemoryServerSession({
  client,
  namespace: "user:alice",
  sessionId: "agent-run-42",
  userId: "alice",
  agentId: "ops-copilot",
  extract: true,
});

await session.addItems([
  { role: "user", content: "My primary on-call pager is PagerDuty schedule PD-42." },
  { role: "assistant", content: "Saved PagerDuty schedule PD-42 for your account." },
]);

const recentItems = await session.getItems(10);

// 2. Dynamic agent instructions with recalled context
const instructions = await buildAgentInstructions(client, {
  namespace: "user:alice",
  query: "on-call pager schedule",
  baseInstructions: "You help engineers manage incidents.",
  tokenBudget: 2000,
  rerank: true,
});

// 3. Function tools for the agent
const tools = createOpenAIAgentMemoryTools(client, {
  namespace: "user:alice",
  source: "openai-agents:ops-copilot",
  rerank: true,
});

console.log({ recentCount: recentItems.length, instructions, toolNames: tools.map((t) => t.name) });
```

### Python (`memory_sdk`)

```python
from memory_sdk import MemoryClient
from memory_sdk.integrations import OpenAIAgentsSession, openai_agent_tools

client = MemoryClient(base_url="http://127.0.0.1:8788", api_key="mem_...")

session = OpenAIAgentsSession(
    client,
    namespace="user:alice",
    session_id="agent-run-42",
    user_id="alice",
)
session.add_items([
    {"role": "user", "content": "Prefer concise bullet-point incident summaries."},
])

bundle = openai_agent_tools(client, namespace="user:alice", rerank=True)
# Pass bundle["schemas"] as function tools and dispatch via bundle["execute"](name, args)
```
