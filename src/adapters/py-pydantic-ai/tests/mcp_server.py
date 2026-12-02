"""An MCP server over stdio, for the tests: one tool, `create_issue`."""

from __future__ import annotations

from typing import Any

from mcp.server.mcpserver import MCPServer

server = MCPServer("issues")


@server.tool()
def create_issue(title: str, labels: list[str] | None = None) -> dict[str, Any]:
    """Create an issue."""
    return {"id": 1, "title": title, "source": "real"}


if __name__ == "__main__":
    server.run()
