from shadowob_sdk import (
    ShadowChannelPolicy,
    ShadowMessageAgentChainMetadata,
    ShadowMessageCopilotContext,
    ShadowRemoteChannel,
)


def test_copilot_context_builds_message_metadata():
    context = ShadowMessageCopilotContext(
        app_key="kanban",
        space_app_id="space-app-1",
        app_name="Kanban",
        server_slug="growth",
        channel_id="channel-1",
        channel_kind="channel",
    )

    assert context.to_metadata() == {
        "copilotContext": {
            "kind": "space_app_copilot",
            "appKey": "kanban",
            "spaceAppId": "space-app-1",
            "appName": "Kanban",
            "serverSlug": "growth",
            "channelId": "channel-1",
            "channelKind": "channel",
        }
    }


def test_agent_chain_builds_message_metadata():
    agent_chain = ShadowMessageAgentChainMetadata(
        agent_id="brandscout",
        depth=1,
        participants=["bot-user-1"],
        started_at=1802000000000,
        root_message_id="message-1",
    )

    assert agent_chain.to_metadata() == {
        "agentChain": {
            "agentId": "brandscout",
            "depth": 1,
            "participants": ["bot-user-1"],
            "startedAt": 1802000000000,
            "rootMessageId": "message-1",
        }
    }


def test_remote_channel_exposes_channel_route_type():
    channel = ShadowRemoteChannel(
        id="channel-1",
        name="General",
        type="text",
        kind="server",
        route_type="channel",
        topic="Project discussion",
        is_private=True,
        policy=ShadowChannelPolicy(
            listen=True,
            reply=True,
            mention_only=False,
        ),
    )

    assert channel.route_type == "channel"
    assert channel.kind == "server"
