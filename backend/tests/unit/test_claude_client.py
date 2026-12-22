"""app/core/claude.py: the model pin, request shape and response reading for Sonnet 5.6."""
from types import SimpleNamespace as NS

import pytest

from app.core.claude import CLAUDE_MODEL, ClaudeNoTextError, claude_request, response_text


def test_model_is_current_sonnet_and_request_shape():
    kwargs = claude_request(max_tokens=4000)
    assert CLAUDE_MODEL == "claude-sonnet-5-6"
    assert kwargs["model"] == CLAUDE_MODEL
    assert kwargs["output_config"] == {"effort": "low"}
    assert kwargs["fallbacks"] == "default" and kwargs["betas"]
    # Sonnet 5.6 rejects these with a 400; they must never be sent.
    for banned in ("temperature", "top_p", "top_k", "thinking", "tool_choice"):
        assert banned not in kwargs
    assert claude_request(16000, effort="medium")["output_config"] == {"effort": "medium"}


def test_reads_text_after_a_thinking_block():
    # Sonnet 5.6 always thinks: content[0] is a thinking block with no .text.
    resp = NS(stop_reason="end_turn", content=[
        NS(type="thinking", thinking="", signature="x"),
        NS(type="text", text='{"a": 1}'),
    ])
    assert response_text(resp) == '{"a": 1}'


def test_refusal_and_empty_replies_raise():
    with pytest.raises(ClaudeNoTextError):
        response_text(NS(stop_reason="refusal", content=[NS(type="text", text="no")]))
    with pytest.raises(ClaudeNoTextError):
        response_text(NS(stop_reason="max_tokens", content=[NS(type="thinking", thinking="")]))


def test_cut_off_reply_raises_even_with_partial_text():
    with pytest.raises(ClaudeNoTextError):
        response_text(NS(stop_reason="max_tokens", content=[NS(type="text", text="Protect your chu")]))
