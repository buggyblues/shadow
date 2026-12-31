from __future__ import annotations

from dataclasses import asdict, is_dataclass
from typing import Any
from ..types import ShadowBotUsageSnapshotInput

_USAGE_SNAPSHOT_FIELD_ALIASES = {
    "total_usd": "totalUsd",
    "input_tokens": "inputTokens",
    "output_tokens": "outputTokens",
    "cache_read_tokens": "cacheReadTokens",
    "cache_write_tokens": "cacheWriteTokens",
    "total_tokens": "totalTokens",
    "generated_at": "generatedAt",
}

_USAGE_PROVIDER_FIELD_ALIASES = {
    "amount_usd": "amountUsd",
    "usage_label": "usageLabel",
    "input_tokens": "inputTokens",
    "output_tokens": "outputTokens",
    "total_tokens": "totalTokens",
}

_DESKTOP_LAYOUT_FIELD_ALIASES = {
    "workspace_node_id": "workspaceNodeId",
    "builtin_key": "builtinKey",
    "app_key": "appKey",
    "app_id": "appId",
    "bot_id": "botId",
    "channel_id": "channelId",
    "icon_url": "iconUrl",
    "z_index": "zIndex",
    "width_cells": "widthCells",
    "height_cells": "heightCells",
    "default_bot_id": "defaultBotId",
    "completion_items": "completionItems",
    "pause_ms": "pauseMs",
    "font_family": "fontFamily",
    "font_size": "fontSize",
    "text_shadow": "textShadow",
    "text_stroke_width": "textStrokeWidth",
    "text_stroke_color": "textStrokeColor",
    "aspect_ratio": "aspectRatio",
    "cover_url": "coverUrl",
    "show_cover": "showCover",
    "speed_ms": "speedMs",
    "source_type": "sourceType",
    "source_id": "sourceId",
    "workspace_file_name": "workspaceFileName",
    "updated_at": "updatedAt",
}


def _as_plain_value(value: Any) -> Any:
    if is_dataclass(value) and not isinstance(value, type):
        return asdict(value)
    return value


def _compact_json(value: Any) -> Any:
    value = _as_plain_value(value)
    if isinstance(value, dict):
        return {
            key: _compact_json(nested)
            for key, nested in value.items()
            if nested is not None
        }
    if isinstance(value, list):
        return [_compact_json(item) for item in value]
    return value


def _usage_provider_to_json(provider: Any) -> Any:
    data = _as_plain_value(provider)
    if not isinstance(data, dict):
        return data
    return {
        _USAGE_PROVIDER_FIELD_ALIASES.get(key, key): _compact_json(value)
        for key, value in data.items()
        if value is not None
    }


def _usage_snapshot_to_json(
    snapshot: dict[str, Any] | ShadowBotUsageSnapshotInput,
) -> dict[str, Any]:
    data = _as_plain_value(snapshot)
    if not isinstance(data, dict):
        raise TypeError("snapshot must be a dict or ShadowBotUsageSnapshotInput")

    payload: dict[str, Any] = {}
    for key, value in data.items():
        if value is None:
            continue
        api_key = _USAGE_SNAPSHOT_FIELD_ALIASES.get(key, key)
        if api_key == "providers" and isinstance(value, list):
            payload[api_key] = [_usage_provider_to_json(provider) for provider in value]
        else:
            payload[api_key] = _compact_json(value)
    return payload


def _convert_desktop_layout_value(value: Any) -> Any:
    value = _as_plain_value(value)
    if isinstance(value, dict):
        return {
            _DESKTOP_LAYOUT_FIELD_ALIASES.get(key, key): _convert_desktop_layout_value(nested)
            for key, nested in value.items()
            if nested is not None
        }
    if isinstance(value, list):
        return [_convert_desktop_layout_value(item) for item in value]
    return value


def _desktop_layout_to_json(layout: Any) -> dict[str, Any]:
    data = _as_plain_value(layout)
    if not isinstance(data, dict):
        raise TypeError("layout must be a dict or desktop layout dataclass")
    return _convert_desktop_layout_value(data)
