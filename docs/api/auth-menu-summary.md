# Auth Menu Summary

`GET /api/auth/menu-summary`

Returns the signed-in user's wallet balance and number of owned Bots in one request.

## Authentication

Requires a user bearer token.

## Response

```json
{
  "wallet": {
    "balance": 249872,
    "frozenAmount": 0
  },
  "bot": {
    "count": 5
  }
}
```

`bot.count` counts Bots owned by the current user.
