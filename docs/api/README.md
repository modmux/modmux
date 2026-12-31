# API Reference

Use this section for endpoint details. Product overview and setup live in the
README and getting-started guide.

> These pages are for Modmux 0.9.0 and for installs from source. For the 0.8.0
> release, see
> [its own docs](https://github.com/modmux/modmux/tree/v0.8.0/docs).

## Base URL

```text
http://127.0.0.1:11435
```

Modmux starts at port `11435`. If that port is busy, it scans upward for an
available port. Use `modmux status` to confirm the active port.

Modmux accepts requests only from the same computer.

## Authentication

Modmux signs in to GitHub Copilot itself, so requests need no API key. Start the
service with `modmux start` before calling the local endpoints.

## Endpoints

| Endpoint                         | Purpose                                       | Reference                                                            |
| -------------------------------- | --------------------------------------------- | -------------------------------------------------------------------- |
| `POST /v1/messages`              | Anthropic-compatible chat endpoint            | [Anthropic proxy](./anthropic-proxy.md)                              |
| `POST /v1/messages/count_tokens` | Count message tokens before sending a request | [Token counting](./token-counting.md)                                |
| `POST /v1/chat/completions`      | OpenAI-compatible chat endpoint               | [OpenAI proxy](./openai-proxy.md)                                    |
| `POST /v1/responses`             | OpenAI Responses-compatible endpoint          | [Usage metrics and responses](./usage-metrics.md#responses-endpoint) |
| `GET /v1/models`                 | List available models                         | [OpenAI proxy](./openai-proxy.md#models)                             |
| `GET /v1/usage`                  | Read usage metrics                            | [Usage metrics](./usage-metrics.md#usage-endpoint)                   |
| `GET /health`                    | Health check                                  | [Health check](#health-check)                                        |

## Health check

```http
GET /health
```

```json
{
  "status": "ok",
  "pid": 4321,
  "version": "0.9.0"
}
```

`pid` and `version` are the process ID and the version of the Modmux that
answers.

## Error shapes

Anthropic-compatible endpoints return:

```json
{
  "type": "error",
  "error": {
    "type": "invalid_request_error",
    "message": "Error description",
    "param": "field_name"
  }
}
```

OpenAI-compatible endpoints return:

```json
{
  "error": {
    "message": "Error description",
    "type": "invalid_request_error",
    "code": "invalid_value"
  }
}
```

If Copilot refuses a request to `/v1/messages` or `/v1/chat/completions`, Modmux
does not use these shapes. It sends a normal answer with HTTP status 200, whose
text starts with `Error:` and says why. For
[newer OpenAI models](./openai-proxy.md#newer-openai-models), it does use these
shapes, with Copilot's HTTP status.

## Related docs

- [Custom LLM guide](../custom-llm.md)
- [Getting started](../getting-started.md)
- [Troubleshooting](../troubleshooting.md)
