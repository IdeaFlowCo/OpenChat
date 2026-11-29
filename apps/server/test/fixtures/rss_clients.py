"""Read one feed URL with two independent RSS clients and print JSON.

Client 1: feedparser (the library behind many feed readers), when importable.
Client 2: the stdlib's strict XML parser, checking RSS 2.0 structure.

Usage: python -I rss_clients.py <url>
Output: {"status": <http status>, "feedparser": [...], "etree": [...]}
Each list holds {"title", "description", "guid", "categories"} per item.
"""

import json
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET


def fetch(url):
    request = urllib.request.Request(url, headers={"User-Agent": "openchat-rss-test"})
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status, response.headers.get("Content-Type", ""), response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.headers.get("Content-Type", ""), b""


def with_etree(body):
    root = ET.fromstring(body)
    assert root.tag == "rss" and root.get("version") == "2.0", "not RSS 2.0"
    channel = root.find("channel")
    assert channel is not None and channel.findtext("title"), "missing channel/title"
    return [
        {
            "title": item.findtext("title"),
            "description": item.findtext("description"),
            "guid": item.findtext("guid"),
            "categories": [c.text for c in item.findall("category")],
        }
        for item in channel.findall("item")
    ]


def with_feedparser(body):
    import feedparser

    parsed = feedparser.parse(body)
    assert not parsed.bozo, f"feedparser rejected the feed: {parsed.get('bozo_exception')}"
    assert parsed.version == "rss20", parsed.version
    return [
        {
            "title": entry.get("title"),
            "description": entry.get("summary"),
            "guid": entry.get("id"),
            "categories": [t.term for t in entry.get("tags", [])],
        }
        for entry in parsed.entries
    ]


def main():
    status, content_type, body = fetch(sys.argv[1])
    result = {"status": status, "contentType": content_type}
    if status == 200:
        result["etree"] = with_etree(body)
        try:
            result["feedparser"] = with_feedparser(body)
        except ImportError:
            result["feedparser"] = None
    print(json.dumps(result))


if __name__ == "__main__":
    main()
