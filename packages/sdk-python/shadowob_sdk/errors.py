"""Keep httpx error handling compatible while exposing application error codes."""

import httpx


class ShadowRequestError(httpx.HTTPStatusError):
    def __init__(self, error: httpx.HTTPStatusError) -> None:
        super().__init__(str(error), request=error.request, response=error.response)
        self.status = error.response.status_code
        retry = error.response.headers.get("Retry-After", "")
        self.retry_after_seconds = (
            int(retry) if 1 <= len(retry) <= 9 and retry.isascii() and retry.isdecimal() else None
        )
        try:
            payload = error.response.json()
        except (ValueError, httpx.ResponseNotRead):
            payload = None
        code = None
        if isinstance(payload, dict):
            code = payload.get("code")
            if code is None:
                code = payload.get("error")
        self.code = code if isinstance(code, str) and code else "request_failed"


def require_success(response: httpx.Response) -> None:
    try:
        response.raise_for_status()
    except httpx.HTTPStatusError as error:
        raise ShadowRequestError(error) from error
