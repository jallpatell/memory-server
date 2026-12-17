# memory-sdk (Python)

Zero-dependency synchronous and asynchronous Python client for `memory-server` with behavioral parity to `@memory/sdk`.

## Usage

```python
from memory_sdk import MemoryClient, AsyncMemoryClient

with MemoryClient("http://127.0.0.1:8788", "mk_...") as client:
    res = client.put("user-1", "Likes pour-over coffee", source="chat:1")
    hits = client.search("user-1", "coffee preference")
```
