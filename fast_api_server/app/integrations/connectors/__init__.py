from app.integrations.registry import ConnectorRegistry
from app.integrations.connectors.slack import SlackConnector
from app.integrations.connectors.github import GitHubConnector
from app.integrations.connectors.teams import TeamsConnector
from app.integrations.connectors.gmail import GmailConnector
from app.integrations.connectors.jira import JiraConnector
from app.integrations.connectors.notion import NotionConnector

# Register active connectors
slack_connector = SlackConnector()
github_connector = GitHubConnector()
notion_connector = NotionConnector()
jira_connector = JiraConnector()
teams_connector = TeamsConnector()
gmail_connector = GmailConnector()

ConnectorRegistry.register(slack_connector)
ConnectorRegistry.register(github_connector)
ConnectorRegistry.register(notion_connector)
ConnectorRegistry.register(jira_connector)
ConnectorRegistry.register(teams_connector)
ConnectorRegistry.register(gmail_connector)

__all__ = [
    "slack_connector",
    "github_connector",
    "notion_connector",
    "jira_connector",
    "teams_connector",
    "gmail_connector",
]
