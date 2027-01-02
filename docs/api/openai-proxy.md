# OpenAI Proxy API

Reference for the OpenAI-compatible endpoints exposed by Modmux.

## Chat Completions

The primary OpenAI-compatible endpoint for chat-based interactions.

### Endpoint

```http
POST /v1/chat/completions
```

### Request Format

| Field            | Type          | Default      | Description                    |
| ---------------- | ------------- | ------------ | ------------------------------ |
| `model`          | string        | **required** | Model identifier               |
| `messages`       | array         | **required** | Chat messages                  |
| `max_tokens`     | number        | 4096         | Maximum tokens to generate     |
| `temperature`    | number        | -            | Sampling temperature (0.0-2.0) |
| `top_p`          | number        | -            | Top-p sampling parameter       |
| `stream`         | boolean       | false        | Enable streaming               |
| `tools`          | array         | -            | Available functions            |
| `tool_choice`    | string/object | "auto"       | Tool selection strategy        |
| `stream_options` | object        | -            | Streaming configuration        |

Modmux ignores all other fields. Of a message, it passes on only the text and
tool calls: it leaves out images without saying so.
[Newer OpenAI models](#newer-openai-models) also get images and some more
fields.

### Message Format

```json
{
  "role": "system|developer|user|assistant|tool",
  "content": "Message text",
  "name": "optional_name",
  "tool_call_id": "id_for_tool_responses",
  "tool_calls": [
    {
      "id": "call_abc123",
      "type": "function",
      "function": {
        "name": "function_name",
        "arguments": "{\"param\": \"value\"}"
      }
    }
  ]
}
```

### Tool Definition

```json
{
  "type": "function",
  "function": {
    "name": "function_name",
    "description": "What this function does",
    "parameters": {
      "type": "object",
      "properties": {
        "param_name": {
          "type": "string",
          "description": "Parameter description"
        }
      },
      "required": ["param_name"]
    }
  }
}
```

### Request Examples

#### Simple Chat Request

```json
{
  "model": "gpt-4o",
  "messages": [
    {
      "role": "system",
      "content": "You are a helpful coding assistant."
    },
    {
      "role": "user",
      "content": "Write a Python function to reverse a string"
    }
  ],
  "max_tokens": 1000,
  "temperature": 0.7
}
```

#### Streaming Request

```json
{
  "model": "gpt-4o",
  "messages": [
    {
      "role": "user",
      "content": "Explain how promises work in JavaScript"
    }
  ],
  "max_tokens": 1500,
  "stream": true,
  "stream_options": {
    "include_usage": true
  }
}
```

#### Function Calling

```json
{
  "model": "gpt-4o",
  "messages": [
    {
      "role": "user",
      "content": "What's 15 * 7?"
    }
  ],
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "calculate",
        "description": "Perform arithmetic calculations",
        "parameters": {
          "type": "object",
          "properties": {
            "expression": {
              "type": "string",
              "description": "Math expression to evaluate"
            }
          },
          "required": ["expression"]
        }
      }
    }
  ],
  "tool_choice": "auto"
}
```

### Response Format

#### Standard Response

````json
{
  "id": "chatcmpl-abc123",
  "object": "chat.completion",
  "created": 1677652288,
  "model": "gpt-4o",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "Here's a Python function to reverse a string:\n\n```python\ndef reverse_string(s):\n    return s[::-1]\n```"
      },
      "finish_reason": "stop"
    }
  ],
  "usage": {
    "prompt_tokens": 25,
    "completion_tokens": 45,
    "total_tokens": 70,
    "prompt_tokens_details": {
      "cached_tokens": 0
    }
  }
}
````

#### Response with Function Calls

```json
{
  "id": "chatcmpl-xyz789",
  "object": "chat.completion",
  "created": 1677652288,
  "model": "gpt-4o",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": null,
        "tool_calls": [
          {
            "id": "call_abc123",
            "type": "function",
            "function": {
              "name": "calculate",
              "arguments": "{\"expression\": \"15 * 7\"}"
            }
          }
        ]
      },
      "finish_reason": "tool_calls"
    }
  ],
  "usage": {
    "prompt_tokens": 35,
    "completion_tokens": 25,
    "total_tokens": 60
  }
}
```

### Streaming Response

When `stream: true`, responses are sent as Server-Sent Events:

```http
Content-Type: text/event-stream

data: {"id":"chatcmpl-abc123","object":"chat.completion.chunk","created":1677652288,"model":"gpt-4o","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}

data: {"id":"chatcmpl-abc123","object":"chat.completion.chunk","created":1677652288,"model":"gpt-4o","choices":[{"index":0,"delta":{"content":"Here's"},"finish_reason":null}]}

data: {"id":"chatcmpl-abc123","object":"chat.completion.chunk","created":1677652288,"model":"gpt-4o","choices":[{"index":0,"delta":{"content":" a Python"},"finish_reason":null}]}

data: {"id":"chatcmpl-abc123","object":"chat.completion.chunk","created":1677652288,"model":"gpt-4o","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: [DONE]
```

With `"stream_options": { "include_usage": true }`, one more chunk comes just
before `[DONE]`. Its `choices` list is empty:

```http
data: {"id":"chatcmpl-abc123","object":"chat.completion.chunk","created":1677652288,"model":"gpt-4o","choices":[],"usage":{"prompt_tokens":25,"completion_tokens":45,"total_tokens":70,"prompt_tokens_details":{"cached_tokens":0},"completion_tokens_details":{"reasoning_tokens":0}}}
```

Unlike OpenAI, Modmux doesn't add `"usage": null` to the other chunks.

### Finish Reasons

| Value            | Description                 |
| ---------------- | --------------------------- |
| `stop`           | Natural completion          |
| `length`         | Hit max_tokens limit        |
| `tool_calls`     | Function call required      |
| `content_filter` | Copilot filtered the answer |
| `null`           | No reason, see below        |

## Models

List available models and their capabilities.

### Endpoint

```http
GET /v1/models
```

### Response Format

```json
{
  "object": "list",
  "data": [
    {
      "id": "gpt-4o",
      "object": "model",
      "created": 1677652288,
      "owned_by": "github-copilot"
    },
    {
      "id": "gpt-4o-mini",
      "object": "model",
      "created": 1677652288,
      "owned_by": "github-copilot"
    }
  ]
}
```

The list has the models that Copilot offers your account. It also has `auto` if
you [turned that on](../settings.md). If Modmux cannot get Copilot's list, it
uses the last one it got. Before it has one, those models are missing.

## Model Support

You can write a Claude name with a dot, with a dash or with a date:
`claude-haiku-4.5`, `claude-haiku-4-5` and `claude-haiku-4-5-20251001` are the
same model. The policy `strict` needs the name exactly as Copilot writes it.

If Copilot has the model you ask for, Modmux uses it. Otherwise it chooses one
from Copilot's list:

| You ask for                                                    | You get                                              |
| -------------------------------------------------------------- | ---------------------------------------------------- |
| A Claude Haiku, Sonnet, Opus or Fable, such as `claude-3-opus` | The newest of the same kind                          |
| Another Claude name                                            | The newest Sonnet                                    |
| A small OpenAI model: mini, nano or Luna                       | The newest small model                               |
| An OpenAI model with another kind in its name, such as Sol     | The newest of the same kind                          |
| Another OpenAI name, such as `gpt-4o` or a Codex model         | The newest OpenAI model that Copilot calls versatile |
| `default`                                                      | The same                                             |
| Any other name                                                 | No replacement: Copilot decides                      |

If there is no model of that kind, you get the newest Sonnet or versatile OpenAI
model. Modmux chooses a preview model only if there is no finished model of that
kind.

If Copilot refuses a model, Modmux tries the others of the same kind, and then a
cheaper kind or the newest Sonnet or versatile model. It does not change to an
Opus, a Fable or an OpenAI model that Copilot calls powerful, unless you asked
for that kind or there is nothing else.

The `model` in the answer usually says which model was used, but not after
Copilot refused the first one.

To get an error for a model that is not in Copilot's list, run
`modmux model-policy strict`.

If Modmux has not been able to get Copilot's list yet, it sends the model you
ask for, also with `strict`, and Copilot decides. It only changes Claude names
to Copilot's spelling, such as `claude-sonnet-4-5-20250929` to
`claude-sonnet-4.5`.

To give models your own names, use [`modelMap`](../settings.md). It does not
work together with `strict`.

The model `auto` lets Modmux choose, by the length of the request, its tools and
some words in it. It is off by default: set
[`autoRouting.enabled`](../settings.md) to `true` to use it. Until then, `auto`
gets an error with HTTP status 400.

## Newer OpenAI models

Copilot has some models, such as its newer OpenAI ones, only on its Responses
API. You can use them on `/v1/chat/completions` and
[`/v1/messages`](./anthropic-proxy.md) too: Modmux translates the request and
the answer. For these models:

- **Token limit:** it includes the model's reasoning. An answer can stop with
  `length` before it has any text, so set it high or leave it out. There is no
  default. A limit below 16 becomes 16, the lowest that OpenAI accepts.
- **More fields:** Modmux passes on `max_completion_tokens`, which replaces
  `max_tokens`, and `reasoning_effort`. It leaves out the effort if it had to
  choose another model, which can have other values.
- **`temperature` and `top_p`:** Modmux leaves them out, because OpenAI can
  refuse them when a model reasons.
- **Images:** Modmux passes them on. Audio and files are left out.
- **Reasoning:** it is not in the answer, and the model does not get it back
  with the result of a tool.
- **Refusals:** they are normal text in the answer.
- **Errors:** they have Copilot's HTTP status, see
  [below](#errors-from-copilot).

## Error Responses

### Validation Error

```json
{
  "error": {
    "message": "messages is required and must be non-empty",
    "type": "invalid_request_error",
    "code": "invalid_value"
  }
}
```

### Service Error

For example, when nobody is signed in. The HTTP status is 503. With
`stream: true`, it is 200, and the error comes as a `data:` line without
`[DONE]` after it.

```json
{
  "error": {
    "message": "Nobody is signed in to modmux. Run 'modmux auth login'.",
    "type": "api_error",
    "code": "service_unavailable"
  }
}
```

### Errors from Copilot

If Copilot refuses the request, the HTTP status is 200, and the text of the
answer starts with `Error:`. The `finish_reason` is `null`, or `stop` with
`stream: true`. An answer that Copilot filtered can also have `null`.

For [newer OpenAI models](#newer-openai-models), you get Copilot's HTTP status
and an error in the format above. With `stream: true`, the status is 200, and
the error comes as a `data:` line without `[DONE]` after it.

### When to try again

- **503:** Modmux reports it at once, and does not try other models.
- **429:** too many requests. Modmux tries three times within a second, unless
  Copilot says how long to wait. You then get its `Retry-After` header.
- **`X-Should-Retry: false`:** only a new sign-in helps, so do not repeat the
  request. Run `modmux auth login`.

## cURL Examples

### Chat Completion

```bash
curl -X POST http://127.0.0.1:11435/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4o",
    "messages": [
      {
        "role": "user",
        "content": "Write a hello world program in Go"
      }
    ],
    "max_tokens": 1000
  }'
```

### Streaming Chat

```bash
curl -X POST http://127.0.0.1:11435/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4o",
    "messages": [
      {
        "role": "user",
        "content": "Explain how HTTP works"
      }
    ],
    "max_tokens": 1500,
    "stream": true
  }' \
  --no-buffer
```

### List Models

```bash
curl http://127.0.0.1:11435/v1/models
```

### Function Calling with Tool Response

```bash
# First request with function call
curl -X POST http://127.0.0.1:11435/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4o",
    "messages": [
      {
        "role": "user",
        "content": "What time is it in Tokyo?"
      },
      {
        "role": "assistant",
        "tool_calls": [
          {
            "id": "call_abc123",
            "type": "function",
            "function": {
              "name": "get_time",
              "arguments": "{\"timezone\": \"Asia/Tokyo\"}"
            }
          }
        ]
      },
      {
        "role": "tool",
        "tool_call_id": "call_abc123",
        "content": "2024-01-15 14:30:00 JST"
      }
    ],
    "tools": [
      {
        "type": "function",
        "function": {
          "name": "get_time",
          "description": "Get current time in specified timezone",
          "parameters": {
            "type": "object",
            "properties": {
              "timezone": {
                "type": "string",
                "description": "Timezone identifier"
              }
            },
            "required": ["timezone"]
          }
        }
      }
    ]
  }'
```

## Integration Examples

### Python with OpenAI Library

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:11435/v1",
    api_key="not-needed"  # Modmux handles auth
)

response = client.chat.completions.create(
    model="gpt-4o",
    messages=[
        {"role": "user", "content": "Write a Python function to calculate factorial"}
    ],
    max_tokens=1000
)

print(response.choices[0].message.content)
```

### Node.js with OpenAI SDK

```javascript
import OpenAI from "openai";

const openai = new OpenAI({
  baseURL: "http://127.0.0.1:11435/v1",
  apiKey: "not-needed", // Modmux handles auth
});

const completion = await openai.chat.completions.create({
  model: "gpt-4o",
  messages: [{ role: "user", content: "Explain async/await in JavaScript" }],
  max_tokens: 1500,
});

console.log(completion.choices[0].message.content);
```

## Next Steps

- [Anthropic Proxy API](./anthropic-proxy.md) - Anthropic-compatible endpoints
- [Usage Metrics API](./usage-metrics.md) - Monitor API usage
- [Token Counting API](./token-counting.md) - Count tokens efficiently
