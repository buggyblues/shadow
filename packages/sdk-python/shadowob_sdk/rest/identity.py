from __future__ import annotations

import json
from typing import Any
from .transport import RestTransport


class IdentityMethods(RestTransport):
    # ── Auth ─────────────────────────────────────────────────────────────

    def register(
        self,
        *,
        email: str,
        password: str,
        username: str | None = None,
        invite_code: str | None = None,
        display_name: str | None = None,
    ) -> list[dict[str, Any]]:
        payload: dict[str, Any] = {
            "email": email,
            "password": password,
        }
        if username:
            payload["username"] = username
        if invite_code:
            payload["inviteCode"] = invite_code
        if display_name:
            payload["displayName"] = display_name
        return self._post("/api/auth/register", json=payload)

    def login(self, *, email: str, password: str) -> dict[str, Any]:
        return self._post("/api/auth/login", json={"email": email, "password": password})

    def start_email_login(self, *, email: str, locale: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"email": email}
        if locale:
            payload["locale"] = locale
        return self._post("/api/auth/email/start", json=payload)

    def verify_email_login(
        self,
        *,
        email: str,
        code: str,
        display_name: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"email": email, "code": code}
        if display_name:
            payload["displayName"] = display_name
        return self._post("/api/auth/email/verify", json=payload)

    def start_password_reset(self, *, email: str, locale: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"email": email}
        if locale:
            payload["locale"] = locale
        return self._post("/api/auth/password-reset/start", json=payload)

    def complete_password_reset(
        self,
        *,
        token: str,
        new_password: str,
        confirm_password: str,
    ) -> dict[str, Any]:
        return self._post(
            "/api/auth/password-reset/complete",
            json={
                "token": token,
                "newPassword": new_password,
                "confirmPassword": confirm_password,
            },
        )

    def refresh_token(self, refresh_token: str) -> dict[str, Any]:
        return self._post("/api/auth/refresh", json={"refreshToken": refresh_token})

    def get_me(self) -> dict[str, Any]:
        return self._get("/api/auth/me")

    def get_user_menu_summary(self) -> dict[str, Any]:
        return self._get("/api/auth/menu-summary")

    def update_profile(
        self,
        *,
        display_name: str | None = None,
        avatar_url: str | None = None,
    ) -> dict[str, Any]:
        data: dict[str, Any] = {}
        if display_name is not None:
            data["displayName"] = display_name
        if avatar_url is not None:
            data["avatarUrl"] = avatar_url
        return self._patch("/api/auth/me", json=data)

    def get_membership(self) -> dict[str, Any]:
        return self._get("/api/membership/me")

    def redeem_invite_code(self, code: str) -> dict[str, Any]:
        return self._post("/api/membership/redeem-invite", json={"code": code})

    def list_official_model_proxy_models(self) -> dict[str, Any]:
        return self._get("/api/ai/v1/models")

    def get_official_model_proxy_billing(self) -> dict[str, Any]:
        return self._get("/api/ai/v1/billing")

    def create_official_chat_completion(self, **kwargs: Any) -> dict[str, Any]:
        return self._post("/api/ai/v1/chat/completions", json=kwargs)

    def create_official_chat_completion_stream(self, **kwargs: Any) -> Any:
        payload = {**kwargs, "stream": True}
        return self._http.stream(
            "POST",
            "/api/ai/v1/chat/completions",
            json=payload,
            headers={"Accept": "text/event-stream"},
        )

    def get_user_profile(self, user_id: str) -> dict[str, Any]:
        return self._get(f"/api/auth/users/{user_id}")

    def list_oauth_accounts(self) -> list[dict[str, Any]]:
        return self._get("/api/auth/oauth/accounts")

    def create_oauth_connect_url(
        self, provider: str, *, redirect: str | None = None
    ) -> dict[str, Any]:
        """Open the single-use launch URL in a browser while this session is active."""
        payload: dict[str, Any] = {}
        if redirect is not None:
            payload["redirect"] = redirect
        return self._post(f"/api/auth/oauth/{provider}/link", json=payload)

    def unlink_oauth_account(self, account_id: str) -> dict[str, Any]:
        return self._delete(f"/api/auth/oauth/accounts/{account_id}")

    def list_auth_sessions(self) -> list[dict[str, Any]]:
        return self._get("/api/auth/sessions")

    def revoke_auth_session(self, session_id: str) -> dict[str, Any]:
        return self._delete(f"/api/auth/sessions/{session_id}")

    # ── OAuth Apps ───────────────────────────────────────────────────────

    def create_oauth_app(
        self,
        *,
        name: str,
        redirect_uris: list[str],
        scopes: list[str] | None = None,
    ) -> dict[str, Any]:
        data: dict[str, Any] = {"name": name, "redirectUris": redirect_uris}
        if scopes:
            data["scopes"] = scopes
        return self._post("/api/oauth/apps", json=data)

    def list_oauth_apps(self) -> list[dict[str, Any]]:
        return self._get("/api/oauth/apps")

    def update_oauth_app(self, app_id: str, **kwargs: Any) -> dict[str, Any]:
        return self._patch(f"/api/oauth/apps/{app_id}", json=kwargs)

    def delete_oauth_app(self, app_id: str) -> dict[str, Any]:
        return self._delete(f"/api/oauth/apps/{app_id}")

    def reset_oauth_app_secret(self, app_id: str) -> dict[str, Any]:
        return self._post(f"/api/oauth/apps/{app_id}/reset-secret")

    def get_oauth_authorization(
        self,
        *,
        client_id: str,
        redirect_uri: str,
        scope: str = "user:read",
        state: str | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {
            "response_type": "code",
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "scope": scope,
        }
        if state:
            params["state"] = state
        return self._get("/api/oauth/authorize", params=params)

    def approve_oauth_authorization(
        self,
        *,
        client_id: str,
        redirect_uri: str,
        scope: str = "user:read",
        state: str | None = None,
    ) -> dict[str, Any]:
        data: dict[str, Any] = {
            "clientId": client_id,
            "redirectUri": redirect_uri,
            "scope": scope,
        }
        if state:
            data["state"] = state
        return self._post("/api/oauth/authorize", json=data)

    def approve_oauth_authorization_silently(
        self,
        *,
        client_id: str,
        redirect_uri: str,
        scope: str = "user:read",
        state: str | None = None,
    ) -> dict[str, Any]:
        data: dict[str, Any] = {
            "clientId": client_id,
            "redirectUri": redirect_uri,
            "scope": scope,
        }
        if state:
            data["state"] = state
        return self._post("/api/oauth/authorize/silent", json=data)

    def exchange_oauth_token(self, **kwargs: Any) -> dict[str, Any]:
        return self._post("/api/oauth/token", json=kwargs)

    def list_oauth_consents(self) -> list[dict[str, Any]]:
        return self._get("/api/oauth/consents")

    def revoke_oauth_consent(self, app_id: str) -> dict[str, Any]:
        return self._post("/api/oauth/revoke", json={"appId": app_id})

    def send_oauth_channel_message(
        self,
        channel_id: str,
        content: str,
        *,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        data: dict[str, Any] = {"content": content}
        if metadata is not None:
            data["metadata"] = metadata
        return self._post(f"/api/oauth/channels/{channel_id}/messages", json=data)

    def send_oauth_bot_message(
        self,
        bot_id: str,
        *,
        channel_id: str,
        content: str,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        data: dict[str, Any] = {"channelId": channel_id, "content": content}
        if metadata is not None:
            data["metadata"] = metadata
        return self._post(f"/api/oauth/bots/{bot_id}/messages", json=data)

    # ── API Tokens ───────────────────────────────────────────────────────

    def create_api_token(
        self, name: str, scope: str | None = None, expires_in_days: int | None = None
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"name": name}
        if scope:
            body["scope"] = scope
        if expires_in_days:
            body["expiresInDays"] = expires_in_days
        return self._post("/api/tokens", json=body)

    def list_api_tokens(self) -> list[dict[str, Any]]:
        return self._get("/api/tokens")

    def delete_api_token(self, token_id: str) -> dict[str, Any]:
        return self._delete(f"/api/tokens/{token_id}")

    # ── Auth (extended) ──────────────────────────────────────────────────

    def change_password(
        self,
        current_password: str,
        new_password: str,
        confirm_password: str | None = None,
    ) -> dict[str, Any]:
        return self._put(
            "/api/auth/password",
            json={
                "oldPassword": current_password,
                "newPassword": new_password,
                "confirmPassword": confirm_password or new_password,
            },
        )

    def get_dashboard(self) -> dict[str, Any]:
        return self._get("/api/auth/dashboard")

    def login_with_google_id_token(self, id_token: str) -> dict[str, Any]:
        return self._post("/api/auth/google/id-token", json={"credential": id_token})
