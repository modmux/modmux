# Token Counting API

Reference for `POST /v1/messages/count_tokens`, which estimates how many tokens
a message has before you send it.

The number is an estimate: one token for every four characters of text. It does
not include the system prompt, tools, tool calls, tool results or images. So
leave some room when you compare it with a model's limit.

Modmux works it out by itself. It sends nothing to Copilot, and the request does
not use your quota.

## Request

```http
POST /v1/messages/count_tokens
```

| Field      | Type   | Description                                                                         |
| ---------- | ------ | ----------------------------------------------------------------------------------- |
| `model`    | string | **Required.** Does not change the estimate                                          |
| `messages` | array  | **Required.** Messages as for [`/v1/messages`](./anthropic-proxy.md#message-format) |

```bash
curl -X POST http://127.0.0.1:11435/v1/messages/count_tokens \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-4.5",
    "messages": [{"role": "user", "content": "Write a Python factorial function."}]
  }'
```

## Response

The estimate is in `usage.input_tokens`. The other fields have the shape of an
empty message:

```json
{
  "id": "msg_1798680217829_zgz9dpxo2",
  "type": "message",
  "role": "assistant",
  "content": [],
  "model": "claude-sonnet-4.5",
  "stop_reason": null,
  "stop_sequence": null,
  "usage": {
    "input_tokens": 10,
    "output_tokens": 0
  }
}
```

## Errors

With HTTP status 400, if `model` or `messages` is missing or the JSON is not
valid:

```json
{
  "type": "error",
  "error": {
    "type": "invalid_request_error",
    "message": "messages is required",
    "param": "messages"
  }
}
```

## Related docs

- [Anthropic Proxy API](./anthropic-proxy.md) - Send the request itself
- [Usage Metrics API](./usage-metrics.md) - Count the requests you have sent
