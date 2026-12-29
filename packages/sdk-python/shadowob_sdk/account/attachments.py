"""Shared first-party message attachment transport."""
from __future__ import annotations

import json
from typing import Any, BinaryIO
from unicodedata import category

from .models import SHADOW_PROJECT_ATTACHMENT_MAX_BYTES


class AttachmentBody:
    def __init__(self, message: object, filename: str, file: bytes | BinaryIO, content_type: str) -> None:
        if isinstance(file, bytes) and not 1 <= len(file) <= SHADOW_PROJECT_ATTACHMENT_MAX_BYTES:
            raise ValueError("Message attachments must contain 1 byte to 16 MiB")
        if (filename.strip() in ("", ".", "..") or len(filename.encode("utf-8")) > 255
                or any(char in "/\\" or category(char) in ("Cc", "Cf") for char in filename)):
            raise ValueError("Invalid attachment filename")
        if any(char in "\r\n\0" for char in content_type):
            raise ValueError("Invalid content type")
        self.fields: dict[str, Any] = {
            "data": {"message": json.dumps(message, ensure_ascii=False)},
            "files": {"file": (filename, file, content_type)},
        }
