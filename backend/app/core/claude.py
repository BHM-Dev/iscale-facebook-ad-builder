"""The one place that says which Claude model the Ad Builder uses and how it calls it.

Before changing CLAUDE_MODEL, list the models the production key can see (GET /v1/models);
Sonnet 4.5 was shut down 2026-12 while four features still pinned it.

Sonnet 5.6 always thinks, so replies start with a (usually empty) thinking block: read text with
response_text(), never response.content[0].text. Thinking also counts against max_tokens, so caps
here are generous; only tokens actually produced are billed.
"""

CLAUDE_MODEL = "claude-sonnet-5-6"

# Server-side fallback: if a safety classifier declines a request, the API retries it on a model
# it picks for that refusal category instead of returning nothing.
_FALLBACK_BETA = "server-side-fallback-2026-07-01"


class ClaudeNoTextError(RuntimeError):
    """Claude returned no usable text (declined, or ran out of tokens before answering)."""


def claude_request(max_tokens: int, effort: str = "low") -> dict:
    """Keyword arguments for client.beta.messages.create(...). Effort: low for short single-shot
    tasks, medium (the model's default) where copy quality matters."""
    return {
        "model": CLAUDE_MODEL,
        "max_tokens": max_tokens,
        "output_config": {"effort": effort},
        "betas": [_FALLBACK_BETA],
        "fallbacks": "default",
    }


def response_text(response) -> str:
    """The reply's text, skipping thinking blocks. Raises ClaudeNoTextError when there is none."""
    stop_reason = getattr(response, "stop_reason", None)
    if stop_reason == "refusal":
        raise ClaudeNoTextError("Claude declined this request")
    if stop_reason in ("max_tokens", "model_context_window_exceeded"):
        # Partial text here would be cut-off ad copy or a half answer; treat it as a failure.
        raise ClaudeNoTextError(f"Claude reply was cut off (stop_reason={stop_reason})")
    parts = [
        block.text
        for block in (getattr(response, "content", None) or [])
        if getattr(block, "type", None) not in ("thinking", "redacted_thinking")
        and isinstance(getattr(block, "text", None), str)
    ]
    text = "".join(parts)
    if not text.strip():
        raise ClaudeNoTextError(f"Claude returned no text (stop_reason={stop_reason})")
    return text
