"""Looks up software in a made-up catalogue of approved software."""
import json
import os
import sys
import urllib.parse
import urllib.request

request = json.load(sys.stdin)
query = urllib.parse.urlencode({"name": request["software"]})
call = urllib.request.Request(
    f"https://catalogue.example.com/software?{query}",
    headers={"Authorization": f"Bearer {os.environ['CATALOGUE_TOKEN']}"},
)
with urllib.request.urlopen(call, timeout=20) as response:
    found = json.load(response)
json.dump({"status": "approved" if found.get("approved") else "unknown"}, sys.stdout)
