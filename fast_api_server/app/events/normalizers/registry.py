import logging
from typing import Dict, Optional
from app.events.normalizers.base import BaseEventNormalizer
from app.events.normalizers.slack import SlackEventNormalizer
from app.events.normalizers.github import GitHubEventNormalizer
from app.events.normalizers.teams import TeamsEventNormalizer
from app.events.normalizers.gmail import GmailEventNormalizer
from app.events.normalizers.jira import JiraEventNormalizer
from app.events.normalizers.notion import NotionEventNormalizer

logger = logging.getLogger(__name__)


class NormalizerRegistry:
    _normalizers: Dict[str, BaseEventNormalizer] = {}

    @classmethod
    def register(cls, normalizer: BaseEventNormalizer) -> None:
        cls._normalizers[normalizer.provider.lower()] = normalizer

    @classmethod
    def get(cls, provider: str) -> Optional[BaseEventNormalizer]:
        return cls._normalizers.get(provider.lower())


# Auto-register default normalizers
slack_normalizer = SlackEventNormalizer()
github_normalizer = GitHubEventNormalizer()
teams_normalizer = TeamsEventNormalizer()
gmail_normalizer = GmailEventNormalizer()
jira_normalizer = JiraEventNormalizer()
notion_normalizer = NotionEventNormalizer()

NormalizerRegistry.register(slack_normalizer)
NormalizerRegistry.register(github_normalizer)
NormalizerRegistry.register(teams_normalizer)
NormalizerRegistry.register(gmail_normalizer)
NormalizerRegistry.register(jira_normalizer)
NormalizerRegistry.register(notion_normalizer)
