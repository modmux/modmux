# Usage Metrics API

Reference for the usage and responses endpoints exposed by Modmux.

## Usage Endpoint

Shows how many requests Modmux has answered, and how much of your GitHub Copilot
quota is used.

```http
GET /v1/usage
```

```bash
curl http://127.0.0.1:11435/v1/usage
```

### Response Format

```json
{
  "process": {
    "started_at": "2026-12-31T09:00:00.000Z",
    "updated_at": "2026-12-31T09:42:10.000Z"
  },
  "totals": {
    "requests": 12,
    "success": 11,
    "errors": 1
  },
  "endpoints": {
    "/v1/responses": {
      "calls": 12,
      "status": { "2xx": 11, "4xx": 0, "5xx": 1 },
      "latency_ms": { "count": 12, "min": 412.3, "max": 2210.8, "avg": 903.1 }
    }
  },
  "models": { "gpt-5.4": 12 },
  "agents": { "codex": 12 },
  "github_copilot": {
    "quota": {
      "entitlementRequests": 300,
      "usedRequests": 60,
      "remainingRequests": 240,
      "remainingPercentage": 80,
      "overage": 0,
      "resetDate": "2027-01-01"
    },
    "status": "authenticated",
    "lastUpdated": "2026-12-31T09:42:10.000Z"
  }
}
```

| Field            | Description                                                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `process`        | When Modmux started counting, and the time of the last request                                                                |
| `totals`         | All requests. One that the client ended early is neither a success nor an error                                               |
| `endpoints`      | Requests, HTTP status and time to answer in milliseconds, for each path                                                       |
| `models`         | Requests for each model, by the name that was asked for                                                                       |
| `agents`         | Requests from agents that Modmux recognizes by their User-Agent, such as `codex`. Claude Code is not recognized at the moment |
| `github_copilot` | Your Copilot quota, from GitHub. Modmux asks GitHub at most once a minute                                                     |

For a streamed answer, `latency_ms` is the time until the answer starts.

`github_copilot.status` is one of:

- `authenticated` — GitHub sent the quota
- `unauthenticated` — nobody is signed in, or GitHub refused the sign-in
- `error` — GitHub could not be reached or sent no quota

With the last two, the numbers in `quota` are 0. See
[`Usage: Not available`](../troubleshooting.md#usage-not-available).

The counts start again at 0 when Modmux restarts. To keep them, set
[`usageMetrics.persist`](../settings.md) to `true`.

## Responses Endpoint

OpenAI Responses API compatibility for Codex and similar agents.

Streaming responses retain one item ID per `output_index`, including the final
response snapshot. This corrects Copilot ID changes that can make Codex render
the final message twice. Text, tool call IDs, usage, and completion events are
preserved.

### Endpoint

```http
POST /v1/responses
```

### Request Format

Modmux sends the request on to Copilot's own Responses endpoint. It changes only
these things:

- a `model` that Copilot does not have becomes
  [a similar one](./openai-proxy.md#model-support)
- tools of the type `image_generation` are left out
- text parts without any text are left out

| Field               | Type            | Default      | Description                    |
| ------------------- | --------------- | ------------ | ------------------------------ |
| `model`             | string          | **required** | Model identifier               |
| `input`             | string or array | **required** | Input, with at least some text |
| `max_output_tokens` | number          | -            | Maximum tokens to generate     |
| `stream`            | boolean         | false        | Enable streaming               |

Copilot decides which other fields work.

### Input Formats

#### Simple Text Input

```json
{
  "model": "gpt-5.4",
  "input": "Write a function to sort an array",
  "max_output_tokens": 1000
}
```

#### Structured Message Input

```json
{
  "model": "gpt-5.4",
  "input": [
    {
      "role": "system",
      "content": "You are a helpful coding assistant"
    },
    {
      "role": "user",
      "content": [
        {
          "type": "input_text",
          "text": "Explain how quicksort works"
        }
      ]
    }
  ],
  "max_output_tokens": 1500
}
```

### Response Format

The answer comes from Copilot in OpenAI's Responses format:

```json
{
  "id": "resp_abc123",
  "object": "response",
  "created_at": 1677652288,
  "status": "completed",
  "model": "gpt-5.4",
  "output": [
    {
      "id": "msg_abc123",
      "type": "message",
      "role": "assistant",
      "content": [{ "type": "output_text", "text": "Here is a function..." }]
    }
  ],
  "usage": {
    "input_tokens": 12,
    "output_tokens": 45,
    "total_tokens": 57
  }
}
```

With `stream: true`, it is a stream of Server-Sent Events, such as
`response.created`, `response.output_text.delta` and `response.completed`.

### Errors

Errors from Copilot keep their HTTP status, except that "too many requests"
(429) becomes 503. Modmux's own errors look like this:

```json
{
  "error": {
    "message": "input is required and must contain text content",
    "type": "invalid_request_error",
    "code": "invalid_value"
  }
}
```

### Examples

```bash
curl -X POST http://127.0.0.1:11435/v1/responses \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-5.4",
    "input": "Write a Python function to calculate prime numbers",
    "max_output_tokens": 1000
  }'
```

With streaming:

```bash
curl -X POST http://127.0.0.1:11435/v1/responses \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-5.4",
    "input": "Explain how machine learning works",
    "max_output_tokens": 2000,
    "stream": true
  }' \
  --no-buffer
```

## Next Steps

- [Token Counting API](./token-counting.md) - Estimate token usage before
  requests
- [Anthropic Proxy API](./anthropic-proxy.md) - Anthropic-compatible endpoints
- [OpenAI Proxy API](./openai-proxy.md) - OpenAI-compatible endpoints
