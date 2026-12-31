from __future__ import annotations

from typing import Any
from .transport import AccountTransport, _part
from .models import (
    ShadowCreator,
    ShadowSignInProvider,
    ShadowSignInMethods,
    ShadowSignInResult,
    ShadowAccountSession,
    ShadowAccountPermissions,
)


class IdentityMethods(AccountTransport):
    def sign_in_methods(self) -> ShadowSignInMethods:
        return self._platform("/api/auth/methods")

    def begin_sign_in(self, provider: ShadowSignInProvider, *, desktop: bool = True,
                      link: bool = False, return_to: str = "/community/portfolio") -> dict[str, str]:
        return self._platform("/api/auth/federation/start", "POST", {
            "provider": provider, "desktop": desktop, "link": link, "returnTo": return_to
        })

    def finish_sign_in(self, proof: str) -> ShadowSignInResult:
        return self._platform("/api/auth/federation/finish", "POST", {"proof": proof})

    def desktop_sign_in_code(self) -> dict[str, str]:
        return self._platform("/api/auth/federation/device")

    def start_password_reset(self, email: str, locale: str | None = None) -> dict[str, Any]:
        data = {"email": email}
        if locale is not None:
            data["locale"] = locale
        return self._platform("/api/auth/password-reset/start", "POST", data)

    def complete_password_reset(self, token: str, new_password: str, confirm_password: str) -> dict[str, Any]:
        return self._platform("/api/auth/password-reset/complete", "POST", {
            "token": token, "newPassword": new_password, "confirmPassword": confirm_password
        })

    def sign_up(self, name: str, email: str, password: str, *, remember_me: bool = True,
                username: str | None = None, invite_code: str | None = None) -> dict[str, Any]:
        data: dict[str, Any] = {"name": name, "email": email, "password": password, "rememberMe": remember_me}
        if username is not None:
            data["username"] = username
        if invite_code is not None:
            data["inviteCode"] = invite_code
        return self._platform("/api/auth/sign-up/email", "POST", data)

    def sign_in(self, email: str, password: str, *, remember_me: bool = True) -> dict[str, Any]:
        return self._platform("/api/auth/sign-in/email", "POST", {
            "email": email, "password": password, "rememberMe": remember_me
        })

    def sign_out(self) -> dict[str, bool]:
        result = self._platform("/api/auth/sign-out", "POST", {})
        self._http.cookies.clear()
        return result

    def session(self) -> ShadowAccountSession | None:
        return self._platform("/api/v1/session")

    def me(self) -> ShadowCreator:
        return self._platform("/api/v1/me")

    def update_profile(self, fields: dict[str, Any]) -> ShadowCreator:
        return self._platform("/api/v1/me", "PATCH", fields)

    def permissions(self) -> ShadowAccountPermissions:
        return self._platform("/api/v1/me/permissions")

    def creator(self, user_id: str) -> ShadowCreator:
        return self._platform("/api/v1/creators/" + _part(user_id))

    def creator_by_handle(self, handle: str) -> ShadowCreator:
        return self._platform("/api/v1/creators/by-handle/" + _part(handle))

    def devices(self) -> dict[str, list[dict[str, Any]]]:
        return self._platform("/api/v1/sessions")

    def revoke_device(self, session_id: str) -> None:
        self._platform("/api/v1/sessions/" + _part(session_id), "DELETE")
